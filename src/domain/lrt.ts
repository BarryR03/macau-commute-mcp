import type { LrtRouteSuggestion } from "../types.js";

export interface GeoPoint {
  lat: number;
  lng: number;
}

export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const x =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return Math.round(2 * R * Math.asin(Math.sqrt(x)));
}

export function estimateWalkMinutes(meters: number): number {
  // ~75 meters/minute comfortable walking pace including crossings/footbridges
  return Math.max(1, Math.round(meters / 75));
}

interface LrtStation {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

/**
 * Official Macau Light Rapid Transit (澳門輕軌) network:
 * - 氹仔線 (Taipa Line): 媽閣 ⇄ 海洋 ⇄ 馬會 ⇄ 運動場 ⇄ 排角 ⇄ 路氹西 ⇄ 蓮花 ⇄ 協和醫院 ⇄ 東亞運 ⇄ 路氹東 ⇄ 科大 ⇄ 機場 ⇄ 氹仔碼頭
 * - 石排灣線 (Seac Pai Van Line): 石排灣 ⇄ 協和醫院
 * - 橫琴線 (Hengqin Line): 蓮花 ⇄ 橫琴
 */
const LRT_STATIONS: LrtStation[] = [
  { id: "barra", name: "媽閣站", lat: 22.1859, lng: 113.5303 },
  { id: "ocean", name: "海洋站", lat: 22.1592, lng: 113.5419 },
  { id: "jockey_club", name: "馬會站", lat: 22.1578, lng: 113.5499 },
  { id: "stadium", name: "運動場站", lat: 22.1563, lng: 113.5553 },
  { id: "pai_kok", name: "排角站", lat: 22.1526, lng: 113.5559 },
  { id: "cotai_west", name: "路氹西站", lat: 22.1462, lng: 113.5566 },
  { id: "lotus", name: "蓮花站", lat: 22.1404, lng: 113.5579 },
  { id: "union_hospital", name: "協和醫院站", lat: 22.1380, lng: 113.5621 },
  { id: "east_asian_games", name: "東亞運站", lat: 22.1404, lng: 113.5666 },
  { id: "cotai_east", name: "路氹東站", lat: 22.1456, lng: 113.5718 },
  { id: "must", name: "科大站", lat: 22.1518, lng: 113.5707 },
  { id: "airport", name: "機場站", lat: 22.1567, lng: 113.5724 },
  { id: "taipa_ferry", name: "氹仔碼頭站", lat: 22.1623, lng: 113.5754 },
  { id: "seac_pai_van", name: "石排灣站", lat: 22.1297, lng: 113.5623 },
  { id: "hengqin", name: "橫琴站", lat: 22.1400, lng: 113.5446 },
];

const LRT_STATION_BY_ID = new Map(LRT_STATIONS.map((s) => [s.id, s]));

interface LrtEdge {
  to: string;
  line: string;
}

const LRT_LINES: Array<{ name: string; stations: string[] }> = [
  {
    name: "氹仔線",
    stations: [
      "barra",
      "ocean",
      "jockey_club",
      "stadium",
      "pai_kok",
      "cotai_west",
      "lotus",
      "union_hospital",
      "east_asian_games",
      "cotai_east",
      "must",
      "airport",
      "taipa_ferry",
    ],
  },
  {
    name: "石排灣線",
    stations: ["seac_pai_van", "union_hospital"],
  },
  {
    name: "橫琴線",
    stations: ["lotus", "hengqin"],
  },
];

const LRT_ADJ = new Map<string, LrtEdge[]>();
for (const line of LRT_LINES) {
  for (let i = 0; i < line.stations.length - 1; i++) {
    const u = line.stations[i]!;
    const v = line.stations[i + 1]!;
    const adjU = LRT_ADJ.get(u) ?? [];
    adjU.push({ to: v, line: line.name });
    LRT_ADJ.set(u, adjU);
    const adjV = LRT_ADJ.get(v) ?? [];
    adjV.push({ to: u, line: line.name });
    LRT_ADJ.set(v, adjV);
  }
}

function nearestLrtStation(points: GeoPoint[], maxWalkMeters: number): { station: LrtStation; walkM: number } | null {
  let best: { station: LrtStation; walkM: number } | null = null;
  for (const pt of points) {
    for (const st of LRT_STATIONS) {
      const m = haversineMeters(pt, st);
      if (m <= maxWalkMeters && (!best || m < best.walkM)) {
        best = { station: st, walkM: m };
      }
    }
  }
  return best;
}

/**
 * Automatically finds a Macau LRT option whenever BOTH origin and destination
 * have a nearby LRT station within `maxWalkMeters` (default 750m).
 */
export function findMacauLrtOption(
  originPoints: GeoPoint[],
  destPoints: GeoPoint[],
  maxWalkMeters = 750,
): LrtRouteSuggestion | undefined {
  if (originPoints.length === 0 || destPoints.length === 0) return undefined;
  const board = nearestLrtStation(originPoints, maxWalkMeters);
  const alight = nearestLrtStation(destPoints, maxWalkMeters);
  if (!board || !alight || board.station.id === alight.station.id) return undefined;

  // BFS shortest path across the 15-station LRT network
  const queue: Array<{ id: string; path: Array<{ id: string; viaLine?: string }> }> = [
    { id: board.station.id, path: [{ id: board.station.id }] },
  ];
  const visited = new Set<string>([board.station.id]);

  let foundPath: Array<{ id: string; viaLine?: string }> | null = null;
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr.id === alight.station.id) {
      foundPath = curr.path;
      break;
    }
    for (const edge of LRT_ADJ.get(curr.id) ?? []) {
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      queue.push({
        id: edge.to,
        path: [...curr.path, { id: edge.to, viaLine: edge.line }],
      });
    }
  }

  if (!foundPath || foundPath.length < 2) return undefined;

  const lines: string[] = [];
  const transfers: string[] = [];
  let prevLine: string | undefined;
  for (let i = 1; i < foundPath.length; i++) {
    const step = foundPath[i]!;
    if (step.viaLine && step.viaLine !== prevLine) {
      lines.push(step.viaLine);
      if (prevLine) {
        const transferNode = LRT_STATION_BY_ID.get(foundPath[i - 1]!.id);
        if (transferNode) transfers.push(transferNode.name);
      }
      prevLine = step.viaLine;
    }
  }

  const stopsCount = foundPath.length - 1;
  const boardWalkMin = estimateWalkMinutes(board.walkM);
  const alightWalkMin = estimateWalkMinutes(alight.walkM);
  const transferText =
    transfers.length > 0 ? `（於${transfers.join("、")}轉乘）` : "（直達免轉乘）";
  const summary = `澳門輕軌（${lines.join(" → ")}）：步行約 ${boardWalkMin} 分鐘（${board.walkM}m）至${board.station.name}上車，坐 ${stopsCount} 站${transferText}至${alight.station.name}，再步行約 ${alightWalkMin} 分鐘（${alight.walkM}m），不受路面塞車影響。`;

  return {
    board_station: board.station.name,
    board_walk_m: board.walkM,
    alight_station: alight.station.name,
    alight_walk_m: alight.walkM,
    lines,
    transfer_stations: transfers,
    stops_count: stopsCount,
    summary,
  };
}
