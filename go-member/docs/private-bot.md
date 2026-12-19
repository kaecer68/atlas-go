# atlas 尊榮級「自架專屬機器人」整合指南

> **本文件對外公開**，給尊榮會員的工程師整合指南。
> 教你怎麼把 atlas-mcp 接到你自己的 bot / agent / 應用。
>
> 版本：v0.1（2026-08-18 初稿） · 技術文件：`https://github.com/kaecer68/atlas-go/blob/main/cmd/atlas-mcp/README.md`

---

## 1. 為什麼要自架？

### 1.1 一句話定義

**自架一個 bot，把 atlas-mcp 當資料源，整合進你自己的工具鏈。**

### 1.2 與「群內 / VIP 機器人」的差別

| 面向 | 群內 / VIP 機器人 | 自架 bot（尊榮） |
|------|-----------------|------------------|
| 誰擁有 | atlas | **你** |
| 部署位置 | atlas 雲端 | **你的環境**（你自己的 server / 本地） |
| 客製化 | persona 切換 | **完整可改 source code** |
| 費用 | 含在 tier | 含在 tier + 自備 LLM API key |
| 整合彈性 | 標準介面 | **無限制**（可串接任何東西） |
| 責任 | atlas 全權 | **你 + atlas 共同** |

### 1.3 適用場景

- 🛠️ **個人 / 團隊研究助手**：把 atlas 串進 Notion / Obsidian / 自家 dashboard
- 🏢 **小型投資俱樂部**：為 5-10 人架一個專屬 bot
- 🤖 **AI 工程師**：想研究 LLM + atlas 工具整合的可能性
- 📊 **量化研究者**：把 atlas 資料灌進自己的回測框架

### 1.4 不適合的場景

- ❌ 只想被 AI 服務（用金級 VIP 聊天室即可）
- ❌ 不熟 MCP / Docker / 命令列（建議先用銀 / 金級）
- ❌ 想繞過付費限制（自架仍需尊榮訂閱 + atlas-mcp API key）

---

## 2. 開通流程

### 2.1 從其他 tier 升到尊榮

1. 登入 → 帳號 → 升級尊榮（1,200/月）
2. 付款完成 → Email 通知
3. 進入帳號 → 自架整合 → 看到 **API key + 設定指南**

### 2.2 取得必要資料

升級後你會拿到：

| 項目 | 說明 | 用途 |
|------|------|------|
| **atlas-mcp API key** | `atlas_<tier>_<random>` 格式 | 認證你的 bot |
| **atlas-mcp server URL** | `https://mcp.atlas-go.example.com` (TBD) | MCP 通訊端點 |
| **MCP server 託管位址**（如選用）| atlas 提供的託管 instance URL | 不想自己 host 的選擇 |
| **PR review 額度** | 每月 2 次 | 整合過程卡關時可求救 |

### 2.3 API key 管理

- ⚠️ **API key 等同密碼**，不要外洩
- ✅ 存於環境變數或密碼管理工具
- ✅ 可隨時在後台重設（重設後舊 key 立即失效）
- ❌ 不要 commit 到 Git（即使 private repo）

---

## 3. atlas-mcp 是什麼？

### 3.1 一句話

**Model Context Protocol（MCP）是一個讓 AI agent 呼叫外部工具的標準。**

atlas 把 108+ 個功能包裝成 MCP tools，讓任何 AI agent 都能用。

### 3.2 108+ 個工具分類

| 類別 | 數量 | 範例 |
|------|------|------|
| **個股** | ~20 | `stock_get_quote`、`stock_get_chips`、`stock_get_fundamentals`、`stock_get_technical`、`stock_get_monthly_revenue` |
| **市場 / 巨觀** | ~15 | `macro_get_snapshot_latest`、`crossmarket_get_us_indices`、`macro_get_capital_flow_latest` |
| **策略** | ~15 | `strategy_list_active`、`strategy_get`、`strategy_ranker`、`backtest_signals` |
| **風險** | ~10 | `risk_get_metrics`、`risk_exposure`、`risk_get_drawdown`、`risk_get_calibration` |
| **組合 / 持倉** | ~8 | `portfolio_get_*`、`report_get_tax_snapshot` |
| **敘事 / 模板** | ~12 | `narrative_get_*`、`template_detector_status`、`event_flow_prediction` |
| **模擬 / 實驗** | ~10 | `universe_get_*`、`experiment_*`、`backtest_*` |
| **系統 / 維運** | ~15 | `system_get_health`、`llm_get_cost`、`data_get_quality` |
| **其他** | ~12 | `detector_*`、`explain_market_move`、`alert_*` |

> 完整 tool schema：見 `https://github.com/kaecer68/atlas-go/blob/main/docs/reference/tool-catalog.md`

---

## 4. 整合步驟（最短路徑）

### 4.1 你需要準備的

| 項目 | 需求 | 備註 |
|------|------|------|
| 一台主機 / 本地環境 | Linux / macOS | Docker 可用更佳 |
| LLM API key | OpenAI / Anthropic / 其他 | **自備**（atlas 不付 LLM 費用）|
| MCP 客户端 | 任何支援 MCP 的 agent | Hermes / OpenClaw / Claude Desktop / 自家程式 |
| atlas-mcp API key | 尊榮開通時取得 | 見 §2.2 |
| 網路 | 可訪問 atlas-mcp server URL | 出公司防火牆可能要調整 |

### 4.2 三步整合

#### 步驟 1：安裝 atlas-mcp（在你的環境）

```bash
# 一鍵安裝（推薦）
curl -fsSL https://raw.githubusercontent.com/kaecer68/atlas-go/main/scripts/install-atlas-mcp-from-release.sh | bash

# 或手動：
# 1. 從 GitHub release 下載對應平台 binary
# 2. 設環境變數 ATLAS_MCP_API_KEY=atlas_<你的_key>
# 3. 啟動：./atlas-mcp --server-url=https://mcp.atlas-go.example.com
```

#### 步驟 2：連接到你的 AI agent

**選項 A：用 Claude Desktop（最簡單）**

```json
// ~/Library/Application Support/Claude/claude_desktop_config.json (macOS)
{
  "mcpServers": {
    "atlas": {
      "command": "/usr/local/bin/atlas-mcp",
      "env": {
        "ATLAS_MCP_API_KEY": "atlas_<你的_key>",
        "ATLAS_MCP_SERVER_URL": "https://mcp.atlas-go.example.com"
      }
    }
  }
}
```

**選項 B：用 Hermes**

```bash
# 安裝 atlas-mcp skill
hermes skills add atlas-mcp

# 設定環境變數
export ATLAS_MCP_API_KEY=atlas_<你的_key>
export ATLAS_MCP_SERVER_URL=https://mcp.atlas-go.example.com
```

**選項 C：用 OpenClaw**

```yaml
# ~/.openclaw/agents/atlas-bot.yaml
name: atlas-bot
model: anthropic/claude-3-5-sonnet
mcp_servers:
  - name: atlas
    command: /usr/local/bin/atlas-mcp
    env:
      ATLAS_MCP_API_KEY: atlas_<你的_key>
      ATLAS_MCP_SERVER_URL: https://mcp.atlas-go.example.com
```

**選項 D：自寫程式（用 MCP SDK）**

```python
# Python 範例
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

server_params = StdioServerParameters(
    command="/usr/local/bin/atlas-mcp",
    env={
        "ATLAS_MCP_API_KEY": "atlas_<你的_key>",
        "ATLAS_MCP_SERVER_URL": "https://mcp.atlas-go.example.com"
    }
)

async with stdio_client(server_params) as (read, write):
    async with ClientSession(read, write) as session:
        await session.initialize()
        # 列出可用工具
        tools = await session.list_tools()
        # 呼叫工具
        result = await session.call_tool(
            "stock_get_quote",
            {"symbol": "2330"}
        )
        print(result)
```

#### 步驟 3：開始問問題

```
你：今天大盤怎麼樣？
Bot：（呼叫 macro_get_snapshot_latest + explain_market_move）
     今天加權指數收 17,250，漲 0.8%。
     主要原因是昨晚 NVDA 漲 2.3%、TSM ADR 跟漲 1.8%，
     外資現貨買超 120 億，投信買超 30 億，自營商賣超 15 億。
```

---

## 5. 自訂機器人 persona

### 5.1 什麼是 persona？

**你 bot 的「個性」與「行為風格」設定。**

透過 system prompt 控制：

```python
SYSTEM_PROMPT = """
你是 atlas-bot，一位給台灣散戶的白話台股助手。

# 你的個性
- 語氣：謹慎但友善
- 知識深度：進階（理解 VaR、壓力指數、達爾文權重）
- 回答格式：先結論，再白話因果，再附上來源工具

# 你的邊界（嚴格遵守）
- 不推薦具體個股買賣時機
- 不給出具體進出場價位
- 不保證獲利
- 所有預測附歷史命中率
- 用戶問「該不該買」一律改為「我無法給建議，但以下是相關數據」

# 你的工具
你有 atlas-mcp 的工具可以呼叫，包括：
- stock_get_quote / stock_get_chips / stock_get_fundamentals / stock_get_technical
- macro_get_snapshot_latest / explain_market_move
- ... 等 108+ 個工具

# 你的回答範例
問：今天 2330 怎樣？
答：2330 今天收 580，漲 1.2%。
    - 法人：外資買超 5 萬張（連 3 日），投信買超 1 萬張，自營商賣超 5 千張
    - 籌碼：融資增加 2 千張、融券減 3 千張
    - 技術：RSI14 = 68，位於 60 日均線之上
    - 訊號：外資連 3 日流入已觸發 trigger-foreign-3day-inflow
    
    提醒：以上為數據解讀，不構成投資建議。歷史勝率不代表未來表現。
"""
```

### 5.2 常見 persona 範本

atlas 官方提供 3 個範本：

| 範本 | 適合 |
|------|------|
| **入門散戶版** | 語氣簡單、白話為主、不講專有名詞 |
| **進階投資版**（預設） | 完整工具、可講專有名詞、附數據 |
| **量化研究版** | 偏重回測、統計、API 整合 |

### 5.3 自訂 persona

尊榮會員可完全自訂 prompt：
- 登入 → 帳號 → 自架整合 → 自訂 persona
- 或在 bot source code 改 SYSTEM_PROMPT

**注意**：prompt 修改後**你的 bot 行為完全是你責任**，atlas 不負責審查。

---

## 6. 串接自有資料源

### 6.1 為什麼要串？

把自己的持倉、券商帳號、研究筆記整合進 bot：

```
atlas-mcp (台股資料)
    +
你的 Notion / Obsidian 筆記
    +
你的券商 API（警示 / 持倉）
    +
你的回測結果
    =
你的專屬投資研究助手
```

### 6.2 怎麼串？

atlas-mcp 支援多 MCP server 並行：

```json
{
  "mcpServers": {
    "atlas": {
      "command": "/usr/local/bin/atlas-mcp",
      "env": {"ATLAS_MCP_API_KEY": "atlas_<your_key>"}
    },
    "my-notes": {
      "command": "/usr/local/bin/my-notes-mcp",
      "env": {"NOTION_API_KEY": "secret_xxx"}
    },
    "my-broker": {
      "command": "/usr/local/bin/my-broker-mcp",
      "env": {"BROKER_API_KEY": "xxx"}
    }
  }
}
```

Bot 可同時呼叫三個 MCP server 取得資料。

### 6.3 ⚠️ 重要：不要串券商下單 API

atlas 平台**禁止**透過 MCP 串接券商下單 API。
即使你自架 bot，仍受 atlas 條款約束：
- ❌ 不允許自動下單
- ❌ 不允許持倉同步（會誤導成實倉）
- ⚠️ 如需持倉整合，請用模擬倉

---

## 7. PR review 服務

### 7.1 什麼是 PR review？

整合過程中你寫了東西想請 atlas 工程師看一下 → 可以發 PR 到 atlas-go repo（限私人 fork），由 atlas 團隊協助 review。

### 7.2 額度

- 每月 **2 次**
- 每次 review 由 atlas 工程師於 5 個工作天內回覆
- 超出額度可額外付費（每次 NT$ 1,500）或排隊等下月

### 7.3 適用場景

- ✅ 寫了一個 MCP wrapper 想請 atlas 工程師看正確性
- ✅ 寫了一個 persona 想請 atlas 工程師建議調整
- ✅ 整合卡關不知怎麼接

### 7.4 不適用場景

- ❌ 商業產品開發（需另外簽商業合約）
- ❌ 大量程式碼審查（建議找商業 reviewer）
- ❌ 與 atlas 無關的開源專案

---

## 8. 費用與配額

### 8.1 你的費用結構

| 項目 | 誰付 | 大約費用 |
|------|------|---------|
| atlas 尊榮月費 | 你付給 atlas | NT$ 1,200/月 |
| LLM API 費用 | 你付給 LLM 廠商 | 視用量，Claude 3.5 約 NT$ 5-50/月（中等用量）|
| 主機費用 | 你付給主機商 | 自架 NT$ 0；雲端 NT$ 200-1,000/月 |
| atlas-mcp 託管（如選用）| 你付給 atlas | **含在尊榮費**（1 個 instance） |

### 8.2 atlas-mcp 配額

| 項目 | 配額 |
|------|------|
| 每日 MCP 工具呼叫 | **無限**（自備 LLM API key） |
| 同時連線 | 5 個裝置 / 帳號 |
| MCP server 託管 | 1 instance |
| 速率限制（Rate limit）| 每分鐘 600 次（每 IP） |

### 8.3 超量怎麼辦？

- atlas-mcp 無總量限制
- LLM API 費用由你自己承擔（建議設定 LLM 用量上限）
- 主機資源你自己擴容

---

## 9. 安全與合規

### 9.1 你的責任

- ✅ API key 不外洩
- ✅ 不串券商下單 API
- ✅ 不違反當地法規
- ✅ 不將 atlas 工具用於非法用途（內線、市場操縱）

### 9.2 atlas 的責任

- ✅ atlas-mcp server 維持可用率 99.9%
- ✅ 工具回傳資料正確
- ✅ 不會主動查看你的 prompt / 對話（除 §9.3 情況）

### 9.3 atlas 會查看的情況

- ❌ 你主動回報錯誤
- ❌ 執法單位依法要求
- ❌ 偵測到違規行為（如企圖攻擊 server）

### 9.4 帳號停權

違反 §9.1 任一條款 → 立即停權 + 不退款 + 永久不得復權。

---

## 10. 開放問題（待業主拍板）

| # | 問題 | 預設 |
|---|------|------|
| Q-new | atlas-mcp server URL？ | TBD |
| Q-new | MCP server 託管 SLA？ | 99.9%（與尊榮權益一致） |
| Q-new | PR review 額度是否擴大？ | 暫定 2 次/月 |
| Q-new | 是否提供商業 / 法人方案？ | 暫不提供 |
| Q-new | 自架 bot 失敗時的除錯支援？ | GitHub Issues + PR review |