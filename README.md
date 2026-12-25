# 🇲🇴 Macau Commute MCP (`macau-commute-mcp`)

**English** | [繁體中文（港澳）](./README.zh-HK.md)

A **self-hosted Remote Model Context Protocol (MCP) server** for Macau public transit and personalized daily commuting, built with **TypeScript** on **Cloudflare Workers (Free Tier)**.

Connect it to **Claude**, **Cursor**, **ChatGPT**, **Meta Muse**, or any MCP-compatible AI client via **Streamable HTTP + OAuth 2.1 (PKCE S256 + Dynamic Client Registration)** or a static Bearer API key.

---

## ✨ Key Features

### 1. All-Macau GPS-Aware Transit Routing
- **600-Stop Trilingual Network Index (`zh-tw` / `zh-cn` / `en`) + GPS Coordinates**: Built from public DSAT endpoints via `scripts/build-macau-index.mjs` using a **Greedy Set Cover** algorithm to minimize upstream requests (~106 KiB compact JSON stored in Cloudflare KV with 1-hour isolate caching).
- **Multi-Exit Parallel Live Bus Scan (`by_stop`)**: Scans all walkable nearby stops within 350 m (and 750 m fallback for large complexes such as the airport) and queries up to **12 routes concurrently** in a single realtime-only wave (`Promise.allSettled`), grouping live approaching buses by nearby exit while filtering out opposite-direction loops.
- **1-Transfer Free-Transfer Routing & Detour Pruning**: Plans 1-transfer routes leveraging Macau Pass / MPay 45–60 min free transfers (same-hub bays and nearby stops ≤ 150 m), pruning severe V-shaped geographic backtracks via Haversine detour ratio and demoting inactive off-peak express or overnight routes.
- **Macau LRT Shortest-Path Graph**: Built-in BFS router across the **Taipa Line (氹仔線)**, **Seac Pai Van Line (石排灣線)**, and **Hengqin Line (橫琴線)** — automatically surfaces Macau LRT options whenever both origin and destination are within 750 m of LRT stations.
- **Route Validation & Landmark Aliases**: Validates route numbers against the 90-route DSAT roster with instant "Did you mean?" suggestions (e.g., `25A → 25AX`), supports common Macau landmark aliases (`大三巴`, `拱北`, `港澳碼頭`, `北安碼頭`), and strips trailing venue suffixes (`電影院`, `商場`, `酒店`).

### 2. Personalized Commute Briefings & Calibration
- **Cloud-Persisted Commute Profiles (KV)**: Save and update personal routes (such as `to_work`, `to_home`, or custom destinations) directly through conversation — no code edits needed when your commute changes.
- **Walk-Time Catchability Hints**: Automatically flags buses that are too close to catch given your walking time to the stop and highlights the next catchable bus.
- **Macau Weather & Period Rain Tiers**: Combines **SMG (澳門地球物理氣象局)** official XML feeds with **Open-Meteo** hourly Macao precipitation into morning / midday / off-work / evening rain levels and umbrella advice.
- **Stratified P80 Departure Calibration**: Logs real trip durations (90-day KV retention), separates dry vs. rainy days, excludes holidays and inactive routes, breaks down stats per route (`by_route`), and transitions from small-sample median to **80th-percentile (P80)** departure calibration once ≥ 8 normal workday samples are recorded.
- **Optional Routine Item & Weather Decision Prompts**: Includes an extensible state tracker (e.g., tracking whether you carried personal gear such as workout clothes) that surfaces explicit `needs_user_decision` prompts on ambiguous weather instead of guessing.

### 3. Security & Self-Hosted Privacy
- **OAuth 2.1 + PKCE S256 + RFC 7591 DCR + RFC 9728 PRM**: Complete remote OAuth flow with a passcode-protected consent UI, CSRF tokens, strict CSP, and per-IP rate limiting.
- **Read/Write Scope Separation & Revocation**: Enforces `mcp:read` vs. `mcp:write` scopes and supports instant global token revocation via KV.
- **Single-Tenant Self-Hosting**: Each user runs on their own Cloudflare account and KV namespace — no shared multi-tenant database and no mobile GPS tracking endpoints.

---

## 🏗️ Architecture

```mermaid
flowchart LR
    Client["MCP Client (Claude / Cursor / ChatGPT / Muse)"] -->|Streamable HTTP + OAuth 2.1 / Bearer| Worker["Cloudflare Worker (TypeScript)"]
    Worker --> Auth["OAuth 2.1 (PKCE S256 + HMAC-SHA256)"]
    Worker --> KV["Cloudflare KV (Profiles, Logs, 600-Stop GPS Index)"]
    Worker -->|Concurrent Realtime Probes| DSAT["DSAT Public Bus Endpoints"]
    Worker -->|Forecast & Rain Tiers| Weather["SMG XML + Open-Meteo"]
    Worker --> LRT["In-Memory Macau LRT BFS Graph"]
```

---

## 🧰 MCP Tools (17 Tools)

| Category | Tools | Scope |
| :--- | :--- | :--- |
| **All-Macau Routing & Discovery** | `find_direct_routes`, `quick_depart_from`, `search_macau_stops`, `find_stop_on_routes` | `mcp:read` |
| **Live Bus & Weather** | `get_bus_arrivals`, `compare_bus_arrivals`, `get_route_stops`, `get_macau_weather` | `mcp:read` |
| **Commute Briefings & Stats** | `commute_briefing`, `list_commute_profiles`, `get_commute_calibration_summary`, `get_gym_gear_state` | `mcp:read` |
| **Profile & Log Management** | `save_commute_profile`, `delete_commute_profile`, `log_commute_trip`, `delete_commute_trip`, `set_gym_gear_state` | `mcp:write` |

---

## 🚀 Quick Start (5-Minute Free Deployment on Cloudflare Workers)

### Prerequisites
- Node.js 20+
- A free [Cloudflare](https://dash.cloudflare.com/) account

### 1. Install dependencies
```bash
npm install
```

### 2. Create a Cloudflare KV namespace
```bash
npx wrangler login
npx wrangler kv namespace create COMMUTE_KV
```
Paste the returned `id` into `wrangler.jsonc` (replacing `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`).

### 3. Build and upload the all-Macau 600-stop GPS index
```bash
npm run build:index
npx wrangler kv key put macau_network_index_v1 \
  --path ./macau-network-index.json \
  --namespace-id <YOUR_KV_NAMESPACE_ID> \
  --remote
rm ./macau-network-index.json
```

### 4. Configure secrets and deploy
```bash
# Passcode for the OAuth 2.1 browser consent page
npx wrangler secret put OWNER_PASSCODE

# Random >=32-char signing key (e.g. `openssl rand -hex 32`)
npx wrangler secret put TOKEN_SECRET

# (Optional) Static Bearer API key for Cursor / Claude Code / curl
npx wrangler secret put PERSONAL_API_KEY

# Deploy to Cloudflare Workers
npm run deploy
```

### 5. Connect an MCP Client
- **MCP Endpoint**: `https://<your-worker-name>.<your-subdomain>.workers.dev/mcp`
- **Health Check**: `https://<your-worker-name>.<your-subdomain>.workers.dev/healthz`
- Add the `/mcp` URL to your MCP client and authorize with your `OWNER_PASSCODE` (or static Bearer key).
- Once connected, ask your AI to search stops near your home/office and save your profiles via `save_commute_profile`.

---

## 🧪 Development & Testing

```bash
# TypeScript typecheck
npm run typecheck

# Run automated Vitest test suite (43 tests)
npm test

# Local development (copy .dev.vars.example to .dev.vars first)
npm run dev
```

---

## ⚠️ Disclaimer

This is an independent, unofficial open-source project for personal self-hosting and educational purposes. Live transit and weather data are fetched politely with caching from public endpoints of the **Macao Transport Bureau (DSAT)**, **Macao Meteorological and Geophysical Bureau (SMG)**, and **Open-Meteo**. Please respect upstream rate limits and avoid exposing a single instance as a high-traffic public proxy.

---

## 📄 License

Copyright (c) 2026 **BarryR03**.

Licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**.
If you modify this project and deploy it as a network service (including commercial or hosted MCP servers), you must preserve the original copyright/attribution notices and make your complete corresponding source code publicly available under AGPL-3.0.
