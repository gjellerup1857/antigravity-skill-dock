# Skill Dock

[![M8ven Score](https://m8ven.ai/badge/mcp/gjellerup1857-skill-dock-vtwg7w?v=e55fe595cbc73b54acb1f8bc8414135a)](https://m8ven.ai/mcp/gjellerup1857-skill-dock-vtwg7w?s=readme)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Platform: macOS | Windows | Linux](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-6e56cf.svg)](#installation)

> **Keep every Antigravity project cleanly under its 20,000-token customization budget and cut baseline prompt bloat by up to 70%** — move heavy global Skills & MCP servers into a local library, mount only what the active workspace needs in one click, and sync edits back with side-by-side diffs.
>
> **幫你的 Antigravity 專案把基礎提示膨脹降低最高 70%、穩穩守住 `20,000`-token 預算上限**——將膨脹的全域 Skills 與重型 MCP 統一收進本機總庫，依當前工作區按需一鍵掛載、即時開關，並以雙欄 Diff 回寫總庫。

---

## 解決什麼問題與產品價值 What Problem It Solves & Value Delivered

- **解決什麼問題（Problem Solved）**：解決本機累積數百至上千個 Skills、Rules 與重型全域 MCP 時，每個專案被迫全量載入撐爆 `20,000`-token 預算、觸發衝突頻發、海量技能難找難整理，以及跨專案微調後忘記回寫總庫造成版本漂移的痛點。
- **產生什麼價值（Value Delivered）**：以三軌本機總庫（Skills / MCP / Plugins）實現單專案按需掛載，最高減少 **70%** 基礎提示膨脹；提供 `<20ms` 中英雙語 BM25 搜尋、Union-Find 聚類去重（Skill Mixer）、靜態健檢、0-Token 開機差異提醒＋Diff 回寫，並具備全 27 工具沙盒測試與路徑／壞檔 `0600` 安全防護（25/25 測試通過）及 5 語系介面。

---

## Before vs. After Skill Dock

| Workflow | Before (Default Global Config) | After (With Skill Dock) |
| :--- | :--- | :--- |
| **Baseline Prompt Budget** | Every project and standalone chat loads the entire bloated global Skills & MCP pool, burning through the `20,000`-token budget and causing trigger collisions. | Global items are offloaded to a local library and mounted **per project on demand** — each workspace stays lean and fast. |
| **Finding & Loading Skills** | Manually hunting through folders and copying `SKILL.md` files by hand across projects. | Millisecond bilingual (EN / 繁中) **BM25 search** across 1,900+ skills with multi-select 1-click mount. |
| **Maintaining & Deduplicating** | Edits made inside a project drift from your master copy; duplicate skills silently accumulate. | Built-in **Diff & Sync** writes project improvements back cleanly, and **Skill Mixer** detects overlapping skills automatically. |
| **Heavy Global MCP Servers** | Heavy MCP servers stay loaded in every unrelated chat and risk leaking keys when edited via prompts. | One-click **Offload to Library** with strict secret redaction, re-mounted only in projects that need them. |

在未安裝 Skill Dock 前，所有專案與純對話都被迫載入同一包膨脹的全域設定；安裝後，每個專案皆擁有獨立精瘦的 Usage Breakdown（如下圖實測對比）：

![Before vs. After Skill Dock — Antigravity Customizations Token Usage Breakdown](./assets/screenshots/01-before-after-usage.png)

---

## 介面預覽 Screenshots

| 當前專案全景（Skills · Rules · Agents · 即時開關） | 專案與全域 MCP 管理（密鑰脫敏 · 一鍵移至總庫降載） |
| :---: | :---: |
| ![Current Project Overview](./assets/screenshots/02-project-overview.png) | ![MCP Management & Offload](./assets/screenshots/03-mcp-management.png) |

| 總庫三軌按需掛載（雙語 BM25 搜尋 · 批次啟用） | Skill Mixer（1,900+ 技能毫秒級去重與合併分析） |
| :---: | :---: |
| ![Master Library BM25 Search](./assets/screenshots/04-master-library.png) | ![Skill Mixer Deduplication](./assets/screenshots/05-skill-mixer.png) |

---

## 核心功能 Highlights

- **當前專案全景透視（Current Project）**：
  - 單一面板檢視該專案實際載入的所有 **Skills、Rules、Agents、MCP**，以來源分層篩選（`全部｜專案｜全域｜系統`）並即時顯示各項與總計預估 Token 消耗。
  - 原生開關即時啟用／停用：支援專案內項目、全域個人規則檔、**全域獨立 MCP（無損封存還原）** 以及透過 `agy plugin` 整包啟停外掛，停用項目安全封存於 `.skill-dock-disabled/` 並可隨時無損還原。
  - **全域 MCP 降載（Move to Library）**：所有介面嚴格脫敏（絕不顯示 `env`／`headers` 密鑰值），可一鍵將重型全域 MCP 安全移至總庫，改為單專案按需掛載。
  - **專案優化一鍵健檢**：靜態掃描過胖 `SKILL.md`、壞鏈結、專案與全域重複項（含同名重複 MCP 與重型全域常駐 MCP 工具數提醒）、觸發衝突風險，自動組裝精煉審計提示詞送至對話視窗。
- **本機總庫與三軌按需掛載（Master Library：Skills · MCP · 外掛套件）**：
  - 內建繁體中文／英文雙語 **BM25** 排序引擎與自動雙語分類標籤，上千個 Skills 也能毫秒級檢索，支援跨頁多選與一鍵批量「啟用至專案」。
  - **MCP 總庫（`~/.skill-dock/mcp-library/mcp_library.json`）**：支援直接貼上標準 `mcpServers` JSON 新增單筆或多筆 MCP，按需以官方合規專案級外掛包裝（`.agents/plugins/sd-mcp-<name>/`）嚴格僅掛載於單一專案，並自動動態綁定 `WORKSPACE_ROOT`。
  - 支援 **外掛套件總庫（`~/.skill-dock/plugin-library/`）**：將複合型外掛按需掛載到單一專案，不再拖慢全域環境。
- **Skill Mixer（總庫去重與合併分析器）**：
  - 透過高速倒排索引與 Union-Find 聚類，毫秒級找出總庫中名稱或語意高度重疊的 Skill 群組、多總庫重複副本與弱描述項目，支援針對「已勾選」或「總庫全部」產出精煉分析報告並一鍵傳送至左側對話視窗進行整併。
- **收尾／差異檢查與回寫總庫（Diff & Sync）**：
  - 透過 0 Model Token 開銷的 `SessionStart` 與 `PreInvocation` Hook 自動追蹤作用中專案，在專案結束前比對專案與總庫的逐檔差異，自由選擇回寫總庫或清理專案副本。
- **多語系介面與日／夜間模式設定選單**：
  - 標題列右側內建 **`···`** 功能選單，整合**日／夜間模式 Switch**、**5 語系即時切換**（預設 **English**，支援 **繁體中文、简体中文、日本語、한국어**，自動持久化偏好）與**贊助作者**彈窗。
- **100% 本機運行、零雲端傳輸**：
  - 預先打包為零執行期依賴的單檔 Node.js ESM（無需 `node_modules`），所有讀寫皆嚴格限定於本機目錄並內建路徑穿越防禦。

---

## 相容性與系統需求 Compatibility & Requirements

| Host / Platform | Support | Available Capabilities |
| :--- | :---: | :--- |
| **Antigravity Desktop App (2.0+)** | ✅ Full | Interactive Side Panel (`aux_pane`), Left Sidebar (`global`), `/skill-dock` skill & automatic workspace hooks |
| **Antigravity IDE** | ✅ Full | Interactive Side Panel (`aux_pane`), `/skill-dock` skill, project-scoped plugins & hooks |
| **Antigravity CLI (`agy`)** | ✅ Supported | `agy plugin install/enable/validate`, `/skill-dock` skill, MCP tools & workspace-tracking hooks (interactive UI panel requires Desktop/IDE) |
| **Operating Systems** | ✅ Cross-Platform | **macOS**, **Windows**, and **Linux** (requires **Node.js ≥ 18.0.0**, zero external runtime dependencies) |

---

## 安裝方式 Installation

### 方式一：透過 Antigravity CLI 直接從 GitHub 安裝（推薦）

本倉庫已內含預先打包的零依賴成品（`dist/` 與 `scripts/`），無須手動 `npm install`：

```bash
agy plugin install https://github.com/gjellerup1857/antigravity-skill-dock
```

### 方式二：下載 Release 壓縮包執行一鍵腳本（免 Git、免 npm）

前往 [Releases](https://github.com/gjellerup1857/antigravity-skill-dock/releases) 下載 `skill-dock-v1.1.0.zip` 解壓縮後執行：

**macOS / Linux：**
```bash
chmod +x ./install.sh
./install.sh
```

**Windows (PowerShell)：**
```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\install.ps1
```

> 安裝腳本會將外掛複製至 `~/.gemini/config/plugins/skill-dock/`（Windows 為 `%USERPROFILE%\.gemini\config\plugins\skill-dock\`），自動綁定偵測到的 `node` 路徑以避免 GUI 應用程式找不到 `nvm`／Homebrew PATH 的問題，並自動建立本機總庫目錄 `~/.skill-dock/library`、`~/.skill-dock/mcp-library` 與 `~/.skill-dock/plugin-library`。

### 方式三：從原始碼自行建置（開發者）

```bash
git clone https://github.com/gjellerup1857/antigravity-skill-dock.git
cd antigravity-skill-dock
npm ci
npm run build
npm test
```

安裝完成後重啟 Antigravity（或重新整理外掛），在右側面板點擊 **`+` → `Skill Dock`**，或直接在對話中輸入「打開 Skill Dock」即可使用。

---

## 本機總庫目錄結構 Master Library Layout

首次啟動 Skill Dock 會自動建立以下本機目錄（完全不影響既有檔案）：

```text
~/.skill-dock/
├── library/                # 你的 Skills 總庫（每個子資料夾內含 SKILL.md）
│   ├── my-react-skill/
│   │   ├── SKILL.md
│   │   └── references/
│   └── ...
├── mcp-library/            # 你的 MCP 伺服器總庫（透過面板貼上 JSON 或從全域 MCP 移入）
│   └── mcp_library.json
└── plugin-library/         # 選用：專案級外掛套件總庫（每個子資料夾內含 plugin.json）
    └── ...
```

- 只要將現有的 Skill 資料夾放入 `~/.skill-dock/library/`，再點擊面板內的「**重新整理**」，即可立即搜尋、預覽、貼標、按需複製至專案或用 **Skill Mixer** 分析整理。
- 如需掛載多個額外本機 Skill 總庫目錄，可於外掛資料目錄的 `settings.json`（`libraries` 陣列）中自由擴充。

---

## 開發與測試 Development

| 指令 | 說明 |
| --- | --- |
| `npm run build` | 使用 `esbuild` 打包零依賴的 `dist/app.html`、`dist/server.mjs`、`scripts/session-check.mjs`、`scripts/track-workspace.mjs` |
| `npm test` | 執行 Node.js 原生單元與安全回歸測試（`tests/core.test.mjs`） |
| `agy plugin validate .` | 使用官方 Antigravity CLI 驗證外掛清單、Skills、MCP Server 與 Hooks 規格 |

---

## Antigravity 外掛生態系 Antigravity Plugin Ecosystem

| Plugin | Focus | Install Command |
| :--- | :--- | :--- |
| **[Ora](https://github.com/gjellerup1857/antigravity-ora)** | Dual k-hop code/feature graphs, CaptureOnce secret firewall, bilingual BM25 traces & evidence-gated DAG autopilot | `agy plugin install https://github.com/gjellerup1857/antigravity-ora` |
| **[Context Dock](https://github.com/gjellerup1857/antigravity-context-dock)** | 5-dimension context health monitor, color-coded Turn Minimap, 0-token chat health bars & 1-click Smart Handoff | `agy plugin install https://github.com/gjellerup1857/antigravity-context-dock` |
| **[Skill Dock](https://github.com/gjellerup1857/antigravity-skill-dock)** | Per-project Skills, Rules, Agents & MCP library manager + Skill Mixer dedup & 2-way diff sync | `agy plugin install https://github.com/gjellerup1857/antigravity-skill-dock` |
| **[Agent Dock](https://github.com/gjellerup1857/antigravity-agent-dock)** | Inline `/new-agent` builder, live Subagent Radar (`/save-agent`), and `@rules:agent-` mention bridge | `agy plugin install https://github.com/gjellerup1857/antigravity-agent-dock` |
| **[MCP Dock](https://github.com/gjellerup1857/antigravity-mcp-dock)** | Inline `/new-mcp` builder & JSON importer, live SSRF-safe Stdio/HTTP probe, and 3-scope MCP manager | `agy plugin install https://github.com/gjellerup1857/antigravity-mcp-dock` |

---

## Support

如果 Skill Dock 有幫你節省時間，歡迎請作者喝一杯咖啡支持持續維護與開源更新！  
If Skill Dock saves you time, consider buying the author a coffee:

| Channel | Network / Type | Address / Account |
| --- | --- | --- |
| **PayPal** | Email | `rebeccajessica1989@gmail.com` |
| **USDT** | TRC20 | `TGmHUpqyizzhMwMpudJQct7hY89KA9uYqg` |
| **BNB** | BEP20 / BSC | `0x2e527bcd84549e3e1eecbfe612273f8fb1a2ef84` |
| **BTC** | Bitcoin | `1DXG7P7SEvHzK38Aa8E3mhjkkq7tDpPNyg` |
| **ETH** | ERC20 | `0x2e527bcd84549e3e1eecbfe612273f8fb1a2ef84` |

> 轉帳加密貨幣前請再次確認網路類型。Please double-check the transfer network before sending crypto.

---

## 作者與授權 Author & License

- **Author**: [gjellerup1857](https://github.com/gjellerup1857)
- **Email**: [gjellerup1857@gmail.com](mailto:gjellerup1857@gmail.com)
- **LinkedIn**: [linkedin.com/in/gjellerup1857](https://www.linkedin.com/in/gjellerup1857)
- **License**: Released under the [MIT License](./LICENSE).
