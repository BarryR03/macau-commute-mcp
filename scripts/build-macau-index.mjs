#!/usr/bin/env node
/**
 * Builds a compact, DSAT-verified all-Macau bus stop & route network index JSON
 * for upload to Cloudflare KV (`macau_network_index_v1`).
 *
 * Usage:
 *   node scripts/build-macau-index.mjs [output-path]
 *
 * Data sources (official DSAT public endpoints on port 443):
 *   - https://bis.dsat.gov.mo/macauweb/getRouteAndCompanyList.html
 *   - https://bis.dsat.gov.mo/macauweb/getRouteData.html?routeName=<r>&dir=<0|1>&lang=<zh-tw|zh-cn|en>
 */

import fs from "node:fs/promises";
import path from "node:path";

const ROUTE_LIST_URL = "https://bis.dsat.gov.mo/macauweb/getRouteAndCompanyList.html";
const ROUTE_DATA_URL = "https://bis.dsat.gov.mo/macauweb/getRouteData.html";
const STOP_COORDS_URL = "https://raw.githubusercontent.com/ChiHin-Lio/macau-gtfs-data/main/bus-stops.json";
const USER_AGENT = "macau-commute-mcp-index-builder/2.4";
const CONCURRENCY = 6;

const outPath = process.argv[2] || path.resolve(process.cwd(), "macau-network-index.json");

function baseStopCode(code) {
  return code.split("/")[0] || code;
}

function isCircular(stopCodes) {
  if (stopCodes.length <= 2) return false;
  return baseStopCode(stopCodes[0]) === baseStopCode(stopCodes[stopCodes.length - 1]);
}

async function fetchJson(url, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: "application/json, text/plain, */*",
          "User-Agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

async function fetchRouteStops(route, dir, lang) {
  const url = `${ROUTE_DATA_URL}?routeName=${encodeURIComponent(route)}&dir=${dir}&lang=${encodeURIComponent(lang)}`;
  const payload = await fetchJson(url);
  if (!payload || payload.header !== "000") return null;
  const routeInfo = payload?.data?.routeInfo;
  if (!Array.isArray(routeInfo) || routeInfo.length === 0) return null;

  const stops = [];
  for (const row of routeInfo) {
    const code = String(row?.staCode || "").trim().toUpperCase();
    if (!code) continue;
    const name = typeof row?.staName === "string" ? row.staName.trim() : "";
    const lane = typeof row?.laneName === "string" && row.laneName.trim() ? row.laneName.trim() : null;
    stops.push({ code, name, lane });
  }
  return stops.length > 0 ? stops : null;
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function main() {
  console.log("Fetching official DSAT route list...");
  const listPayload = await fetchJson(ROUTE_LIST_URL);
  const routeList = listPayload?.data?.routeList;
  if (!Array.isArray(routeList) || routeList.length === 0) {
    throw new Error("DSAT routeList was empty or unexpected shape");
  }

  // Extract unique route names (normalized uppercase)
  const routeNamesSet = new Set();
  for (const item of routeList) {
    const name = String(item?.routeName || "").trim().toUpperCase();
    if (name && /^[A-Z0-9]{1,8}$/.test(name)) {
      routeNamesSet.add(name);
    }
  }
  const routeNames = Array.from(routeNamesSet).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  console.log(`Found ${routeNames.length} unique DSAT routes.`);

  // Pass 1: Fetch zh-tw for both dir=0 and dir=1 of every route
  const tasks = [];
  for (const route of routeNames) {
    tasks.push({ route, dir: 0 });
    tasks.push({ route, dir: 1 });
  }

  const stopsMap = new Map(); // stopCode -> { tc, sc?, en?, lane? }
  const routeEntries = [];
  let failedRequests = 0;

  console.log(`Fetching zh-tw stop tables for ${tasks.length} route-directions...`);
  await mapPool(tasks, CONCURRENCY, async ({ route, dir }) => {
    try {
      const stops = await fetchRouteStops(route, dir, "zh-tw");
      if (!stops) return;

      const codes = stops.map((s) => s.code);
      const origin = stops[0]?.name || stops[0]?.code || "";
      const dest = stops[stops.length - 1]?.name || stops[stops.length - 1]?.code || "";

      for (const s of stops) {
        const existing = stopsMap.get(s.code);
        if (!existing) {
          stopsMap.set(s.code, {
            tc: s.name || s.code,
            ...(s.lane ? { lane: s.lane } : {}),
          });
        } else {
          if ((!existing.tc || existing.tc === s.code) && s.name) {
            existing.tc = s.name;
          }
          if (!existing.lane && s.lane) {
            existing.lane = s.lane;
          }
        }
      }

      routeEntries.push({
        route,
        dir,
        circular: isCircular(codes),
        origin,
        dest,
        stops: codes,
      });
    } catch {
      failedRequests++;
    }
  });

  routeEntries.sort((a, b) => {
    const cmp = a.route.localeCompare(b.route, undefined, { numeric: true });
    return cmp !== 0 ? cmp : a.dir - b.dir;
  });

  console.log(
    `Pass 1 complete: ${routeEntries.length} active route-directions, ${stopsMap.size} unique stops (non-existent/failed dir probes: ${failedRequests}).`,
  );

  // Pass 2: Greedy set cover to fetch zh-cn and en names for 100% of unique stops
  const uncovered = new Set(stopsMap.keys());
  const coverRoutes = [];
  const remainingRoutes = [...routeEntries];
  while (uncovered.size > 0 && remainingRoutes.length > 0) {
    let bestIdx = -1;
    let bestGain = 0;
    for (let i = 0; i < remainingRoutes.length; i++) {
      let gain = 0;
      for (const c of remainingRoutes[i].stops) {
        if (uncovered.has(c)) gain++;
      }
      if (gain > bestGain) {
        bestGain = gain;
        bestIdx = i;
      }
    }
    if (bestIdx === -1 || bestGain === 0) break;
    const picked = remainingRoutes.splice(bestIdx, 1)[0];
    coverRoutes.push(picked);
    for (const c of picked.stops) uncovered.delete(c);
  }

  console.log(
    `Greedy cover selected ${coverRoutes.length} route-directions to localize all ${stopsMap.size} stops (zh-cn & en)...`,
  );

  await mapPool(coverRoutes, CONCURRENCY, async (entry) => {
    const [scStops, enStops] = await Promise.all([
      fetchRouteStops(entry.route, entry.dir, "zh-cn").catch(() => null),
      fetchRouteStops(entry.route, entry.dir, "en").catch(() => null),
    ]);
    if (scStops) {
      for (const s of scStops) {
        const meta = stopsMap.get(s.code);
        if (meta && s.name && s.name !== meta.tc) {
          meta.sc = s.name;
        }
      }
    }
    if (enStops) {
      for (const s of enStops) {
        const meta = stopsMap.get(s.code);
        if (meta && s.name) {
          meta.en = s.name;
        }
      }
    }
  });

  // Pass 3: Merge WGS84 GPS coordinates (lat/lng) from public Macau DSAT stop-pole coordinate table
  let coordMatches = 0;
  try {
    console.log("Fetching Macau stop GPS coordinates...");
    const coordRows = await fetchJson(STOP_COORDS_URL);
    if (Array.isArray(coordRows)) {
      const exactCoord = new Map();
      const baseCoord = new Map();
      for (const row of coordRows) {
        const id = String(row?.id || "").trim().toUpperCase();
        const coords = row?.coordinates;
        if (!id || !Array.isArray(coords) || coords.length < 2) continue;
        const lng = Number(coords[0]);
        const lat = Number(coords[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        // Sanity check Macao bounding box
        if (lat < 22.05 || lat > 22.25 || lng < 113.48 || lng > 113.65) continue;
        const rounded = {
          lat: Math.round(lat * 1e5) / 1e5,
          lng: Math.round(lng * 1e5) / 1e5,
        };
        exactCoord.set(id, rounded);
        const base = baseStopCode(id);
        if (!baseCoord.has(base)) baseCoord.set(base, rounded);
      }

      for (const [code, meta] of stopsMap.entries()) {
        const c = exactCoord.get(code) ?? baseCoord.get(baseStopCode(code));
        if (c) {
          meta.lat = c.lat;
          meta.lng = c.lng;
          coordMatches++;
        }
      }
      console.log(`Merged GPS coordinates for ${coordMatches}/${stopsMap.size} DSAT stops.`);
    }
  } catch (err) {
    console.warn("Warning: Could not merge stop coordinates:", err?.message || err);
  }

  const sortedStopCodes = Array.from(stopsMap.keys()).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  const stopsObj = {};
  for (const code of sortedStopCodes) {
    stopsObj[code] = stopsMap.get(code);
  }

  const index = {
    version: 2,
    generated_at: new Date().toISOString(),
    source: "DSAT (bis.dsat.gov.mo) + Macau Bus Stop Coordinates",
    route_count: new Set(routeEntries.map((r) => r.route)).size,
    route_dir_count: routeEntries.length,
    stop_count: sortedStopCodes.length,
    coord_stop_count: coordMatches,
    stops: stopsObj,
    routes: routeEntries,
  };

  const json = JSON.stringify(index);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, json, "utf8");
  console.log(
    `Wrote ${outPath} (${(Buffer.byteLength(json, "utf8") / 1024).toFixed(1)} KiB): ${index.route_count} routes, ${index.route_dir_count} route-dirs, ${index.stop_count} stops.`,
  );
}

main().catch((err) => {
  console.error("Failed to build Macau network index:", err);
  process.exit(1);
});
