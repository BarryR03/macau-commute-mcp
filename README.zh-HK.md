# 🇲🇴 澳門公共交通與通勤助手 MCP（`macau-commute-mcp`）

[English](./README.md) | **繁體中文（港澳）**

一套**可自託管的遠端 Model Context Protocol（MCP）伺服器**，專為澳門巴士實時查詢、輕軌聯動與個人日常通勤規劃而設，採用 **TypeScript + Cloudflare Workers（免費方案）** 建構。

支援透過 **Remote Streamable HTTP + OAuth 2.1（PKCE S256 ＋ 動態客戶端註冊 DCR）** 或靜態 Bearer API Key，連接 **Claude**、**Cursor**、**ChatGPT**、**Meta Muse** 或任何支援 MCP 協議的 AI 客戶端。

---

## ✨ 主要特色

### 1. 全澳門 GPS 感知出行路由
- **全澳 600 站三語路網索引（繁體／簡體／英文）＋ 真實經緯度**：透過 `scripts/build-macau-index.mjs` 從澳門交通事務局（DSAT）公開端點建置，並以 **貪婪集合覆蓋（Greedy Set Cover）** 演算法大幅減少多語請求次數，壓縮後約 **106 KiB** 存於 Cloudflare KV，並於 Worker 記憶體快取 1 小時。
- **多出口並行實時查車（`by_stop`）**：自動掃描起點方圓 350 米內所有步行可達巴士站（目的地無門前直達時自動擴展至 750 米並標示步行距離與分鐘數），單次並發查詢最多 **12 條** 純即時 DSAT 路線，將即將進站班次按鄰近出口分組呈現，同時過濾對向馬路繞遠路的循環線。
- **澳門通／聚易用（MPay）免費轉乘 ＋ 繞路剪枝**：內建 1 次轉乘規劃（涵蓋同樞紐換車道及 150 米內跨街轉乘），透過 Haversine 球面距離繞路比自動排除大 V 字折返路線，並於非繁忙時段將收車中的快線與通宵線排後。
- **澳門輕軌（LRT）最短路徑對照**：內建**氹仔線、石排灣線、橫琴線**站點圖，以 BFS 演算法自動計算輕軌站數與轉乘站（協和醫院站／蓮花站），起終點鄰近輕軌站時自動並列提供免塞車方案。
- **官方路線防呆與澳門地標對應**：自動核對全澳 90 條官方路線，遇到誤寫車號即時提示相近路線（如 `25A → 25AX`），支援常見澳門地標別名（如「大三巴」「拱北」「港澳碼頭」「北安碼頭」）與自動剝離場館後綴（如「電影院」「商場」「酒店」）。

### 2. 個人化通勤簡報與時間校準
- **雲端 KV 儲存常用路線**：可直接在對話中建立或更新 `to_work`、`to_home` 等個人通勤設定，搬家或更改路線時無需改動程式碼。
- **步行可趕上提示**：依據你步行到站所需時間，自動標示「太近恐趕不及」與「下一班可穩趕」的車輛。
- **澳門分時段雨勢與帶傘建議**：結合**澳門地球物理氣象局（SMG）**官方實況及七日預報 XML，加上 **Open-Meteo** 澳門每小時降雨預報，拆分為早／午／下班／晚間雨勢等級。
- **分層 P80 出門時間校準**：記錄實際搭車與到達時間（KV 保留 90 日），區分晴天／雨天並自動排除假期與已停用舊路線，提供**分路線統計（`by_route`）**；同類平日樣本累積滿 8 筆後自動切換至 **第 80 百分位（P80）** 動態建議出門時間。
- **可擴展隨身物品狀態與天氣確認提示**：內建可選的隨身物品位置追蹤範例（例如外出運動裝備），遇模糊天氣時主動提示 AI 詢問使用者確認，而非擅自決定。

### 3. 安全與私隱設計
- **完整 OAuth 2.1 認證**：支援 PKCE S256、RFC 7591 動態客戶端註冊（DCR）及 RFC 9728 受保護資源中繼資料；授權頁具備通行密碼驗證、CSRF 防護、嚴格 CSP 及單 IP 限流。
- **讀寫權限分離與緊急吊銷**：區分唯讀（`mcp:read`）與讀寫（`mcp:write`）權限，並可透過 KV 一鍵吊銷所有已簽發 Token。
- **獨立自託管**：每位使用者部署於自己的 Cloudflare 帳號與獨立 KV 空間，無共用多租戶資料庫，亦不收集手機即時定位。

---

## 🏗️ 系統架構

```mermaid
flowchart LR
    Client["MCP 客戶端（Claude / Cursor / ChatGPT / Muse）"] -->|Streamable HTTP + OAuth 2.1 / Bearer| Worker["Cloudflare Worker（TypeScript）"]
    Worker --> Auth["OAuth 2.1（PKCE S256 + HMAC-SHA256）"]
    Worker --> KV["Cloudflare KV（常用路線、紀錄、600 站 GPS 索引）"]
    Worker -->|並發純即時查詢| DSAT["DSAT 巴士報站公開端點"]
    Worker -->|預報與分時段降雨| Weather["澳門氣象局 XML + Open-Meteo"]
    Worker --> LRT["記憶體內澳門輕軌 BFS 路網"]
```

---

## 🧰 MCP 工具清單（共 17 個）

| 類別 | 工具名稱 | 權限 |
| :--- | :--- | :--- |
| **全澳路由與查站** | `find_direct_routes`、`quick_depart_from`、`search_macau_stops`、`find_stop_on_routes` | `mcp:read` |
| **即時巴士與天氣** | `get_bus_arrivals`、`compare_bus_arrivals`、`get_route_stops`、`get_macau_weather` | `mcp:read` |
| **通勤簡報與統計** | `commute_briefing`、`list_commute_profiles`、`get_commute_calibration_summary`、`get_gym_gear_state` | `mcp:read` |
| **設定與紀錄管理** | `save_commute_profile`、`delete_commute_profile`、`log_commute_trip`、`delete_commute_trip`、`set_gym_gear_state` | `mcp:write` |

---

## 🚀 5 分鐘免費自託管部署教學（Cloudflare Workers）

### 環境需求
- Node.js 20+
- 免費 [Cloudflare](https://dash.cloudflare.com/) 帳號

### 1. 安裝依賴
```bash
npm install
```

### 2. 建立 Cloudflare KV 命名空間
```bash
npx wrangler login
npx wrangler kv namespace create COMMUTE_KV
```
把終端機回傳的 `id` 填入 `wrangler.jsonc`，取代 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`。

### 3. 建置並上傳全澳 600 站 GPS 路網索引
```bash
npm run build:index
npx wrangler kv key put macau_network_index_v1 \
  --path ./macau-network-index.json \
  --namespace-id <你的_KV_NAMESPACE_ID> \
  --remote
rm ./macau-network-index.json
```

### 4. 設定密鑰並部署
```bash
# OAuth 瀏覽器授權頁面使用的通行密碼
npx wrangler secret put OWNER_PASSCODE

# Token 簽章密鑰（建議至少 32 位隨機字串，可用 `openssl rand -hex 32` 產生）
npx wrangler secret put TOKEN_SECRET

# （選填）靜態 Bearer API Key，供 Cursor / Claude Code / curl 直接連線
npx wrangler secret put PERSONAL_API_KEY

# 部署至 Cloudflare Workers
npm run deploy
```

### 5. 連接 MCP 客戶端
- **MCP 端點網址**：`https://<你的Worker名稱>.<你的子網域>.workers.dev/mcp`
- **健康檢查網址**：`https://<你的Worker名稱>.<你的子網域>.workers.dev/healthz`
- 在支援遠端 MCP 的 AI 客戶端貼上 `/mcp` 網址，輸入 `OWNER_PASSCODE` 完成授權即可使用。
- 連通後可直接請 AI 搜尋你常搭的站點，並呼叫 `save_commute_profile` 儲存專屬通勤設定。

---

## 🧪 本機開發與測試

```bash
# TypeScript 型別檢查
npm run typecheck

# 執行自動化 Vitest 測試套件（43 個測試）
npm test

# 本機啟動開發伺服器（請先複製 .dev.vars.example 為 .dev.vars）
npm run dev
```

---

## ⚠️ 免責聲明

本專案為獨立非官方開源專案，僅供個人自託管與學習交流使用。即時巴士與天氣數據均附帶快取禮貌讀取自**澳門交通事務局（DSAT）**、**澳門地球物理氣象局（SMG）**及 **Open-Meteo** 公開端點；請尊重上游速率限制，切勿將單一實例作為高併發公開代理使用。

---

## 📄 開源授權條款

Copyright (c) 2026 **BarryR03**。

本專案採用 **[GNU Affero General Public License v3.0（AGPL-3.0）](./LICENSE)** 授權。
若你修改本專案並將其部署對外提供網路服務（包括任何商業或託管 MCP 服務），依法必須保留原作者版權與出處標示，並將對應完整原始碼同樣以 AGPL-3.0 公開。
