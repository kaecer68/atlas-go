// Command backfill-quotes-range 以 FinMind TaiwanStockPrice 的**區間**查詢，
// 把股票日線（quotes）補進 backend-aware 的 store。
//
// 為什麼要有這一支（#2126 的後續）：生產 quotes 表在 2026-06-25 之前只有 114 檔
// （FinMind 全市場回填自該日起），任何 per-stock 研究在此之前都缺標籤地基。
// 既有唯一入口是 per-day 的 GetStockPrice(symbol, date)：對「2026-03-02→06-24
// （約 80 個交易日）× 約 1,600 檔」= 約 128k 次呼叫 ≈ 64 小時，不可行。
// 本 CLI 走 range 形式（internal/marketdata 的 GetStockPriceRange）：**每檔一次
// 呼叫覆蓋整段** ⇒ 約 1,600 次呼叫 ≈ 2.7 小時（免費 600/hr）；付費速率更快。
//
// 儲存後端**一律**由 -backend 或 ATLAS_STORE_BACKEND 決定（經
// ledger.ResolveStoreBackend）。刻意不提供「預設 sqlite、Postgres 需明示 flag」的
// 形狀 —— 那正是 #2107 的事故形狀：生產設了 postgres 卻靜默寫到本機 sqlite
// artifact，查詢層看到空表。決策規則與 cmd/backfill-futures-bars（#2118）、
// cmd/backfill-period-history-range 相同：
//
//  1. 解析後端（resolveBackend，單一決策路徑）
//  2. postgres 時取 DSN（-pg-dsn，預設 $DATABASE_URL）—— 沒有就**明確**報錯，
//     絕不退回 sqlite
//  3. atlasdb.Init（ping ＋ 套用 migrations）建立連線池
//  4. 注入 store factory（ledger.SetPostgresPool），**再**建 store
//
// 資料紀律（三條）：
//
//   - **每次寫入的窗口只包含缺少的交易日**。計畫階段先算「窗口內的交易日」，
//     再扣掉 store 已有的日期；沒有任何缺日就完全不呼叫上游。這讓重跑（例如
//     撞到配額中止後）自動續傳，也不會覆蓋既有列（既有列的 name 不會被空字串蓋掉）。
//     -force 才會重抓整個窗口並覆寫。
//   - 日期一律是 **UTC 午夜**。quotes 的三個 store 格式化日期的方式不一致
//     （sqlite/jsonl 用 Date.Format，postgres 用 Date.UTC().Format），只有 UTC
//     午夜能讓同一份資料在三個後端寫出同一天。同理，LoadQuotes 的區間界也用
//     UTC 午夜，否則 postgres 的文字日期比較會整整差一天。
//   - 只寫「台灣交易日」的列（marketdata.IsTaiwanTradingDay）。休市日的列會污染
//     下游 ForwardReturn 的重複偵測（2026-08-23 replay 事故），
//     cmd/backfill-quotes、cmd/daily-replay-sync、cmd/cron-quote-backfill 都已有
//     同一道守門，本 CLI 不新增例外。
//
// 節奏：由 FinMindClient 的**共用** rate limiter 決定（FINMIND_RATE_LIMIT_PER_HOUR，
// 未設 = 免費 600/hr ≈ 6s/req），本 CLI 不另外加 sleep（加了會變成兩層節流，
// 反而把 2.7 小時變成 5+ 小時）。每日上限見 marketdata.FinMindDailyLimit；
// 撞到配額／IP 封鎖／breaker open 時本 CLI **立即中止**（見 fatalUpstreamError），
// 剩餘檔數留給下次執行續傳。
//
// 配額狀態檔（finmind_daily_quota.json）落在 **<workdir>/data/state**（-state-dir
// 可覆寫）——見 stateDirFor：它是 runtime state，不可以落在 cwd。
//
// 用法：
//
//	backfill-quotes-range -start 2026-03-02 -end 2026-06-24              # 全 store 既有標的
//	backfill-quotes-range -start 2026-03-02 -end 2026-06-24 -symbols 2330,2317
//	backfill-quotes-range -start 2026-03-02 -end 2026-06-24 -dry-run    # 只抓與統計，不寫入
//	backfill-quotes-range -start 2026-03-02 -end 2026-06-24 -source fugle_quotes_range
//	backfill-quotes-range -start 2026-03-02 -end 2026-06-24 -pg-dsn "$DATABASE_URL" -workdir /path/to/atlas
//
// 來源（-source，預設 finmind_quotes_range）：可切到 fugle_quotes_range（Fugle
// historical candles）。加這個旗標的理由是**配額**——FinMind 每日上限耗盡時
// （fatalUpstreamError 立即中止），原本沒有替代來源，資料修復只能停擺。兩個值
// 都是 repo 內**已存在**的 provider 路徑，本 CLI 只做轉接。未知的值一律 fail
// loud（不靜默退回 FinMind）：靜默退回會讓「換來源」變成「以為換了、其實沒換」。
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/kaecer68/atlas-go/internal/config"
	atlasdb "github.com/kaecer68/atlas-go/internal/db"
	"github.com/kaecer68/atlas-go/internal/domain"
	"github.com/kaecer68/atlas-go/internal/ledger"
	"github.com/kaecer68/atlas-go/internal/marketdata"
)

const (
	// defaultWorkDir 是 atlas repo root 的預設值；postgres 後端讀
	// <workDir>/sql/migrations（與 cmd/backfill-futures-bars 同慣例）。
	defaultWorkDir = "."
	// migrationsRelDir 是相對 workDir 的 migration 目錄。
	migrationsRelDir = "sql/migrations"
	// defaultStateDirRel 是相對 workDir 的 FinMind 配額狀態目錄
	// （<workDir>/data/state —— 平台既有的權威位置，跨 process 的每日上限
	// 就是靠所有 process 共用這一個狀態檔才成立）。
	defaultStateDirRel = "data/state"
	// quotesRangeSource 是本 CLI 寫入 quotes 的**預設** producer 標籤
	// （-source 的預設值）。
	//
	// 比 marketdata 的 provider 身分（"finmind"）精確一級：事後稽核要能分辨
	// 某一列是 per-day 補的（"finmind_backfill"，internal/monitoring）還是
	// 本 CLI 的 range 補的。
	quotesRangeSource = "finmind_quotes_range"
	// fugleRangeSource 是 -source fugle_quotes_range 寫入的 producer 標籤。
	//
	// 與 fugle_client.go 內部的 "fugle_candles"（per-day on-demand 快取）分開：
	// 同一句「這一列是 Fugle 的區間回補寫的」要能被稽核查出來，而 per-day 快取
	// 與 range 回補的窗口語意不同。
	fugleRangeSource = "fugle_quotes_range"
	// allSymbolsKeyword 讓 -symbols all 與「省略 -symbols」同義
	// （shell wrapper 傳空字串時比較不容易出錯）。
	allSymbolsKeyword = "all"
	// defaultSuffix 用於**裸代碼**（2330）→ 生產 quotes 的鍵形式（2330.TW）。
	// 生產的 FinMind 路徑一律用 <code>.TW（internal/monitoring/quote_backfill_task.go
	// 的 qsSymbol），本 CLI 沿用，否則補出來的列會是另一個鍵、查詢層看不到。
	defaultSuffix = ".TW"
)

// quoteSourceNames 是 -source 的可選值，順序固定（供 -h 與錯誤訊息使用；
// 單一來源，不讓說明文字與驗證清單各自漂移）。
//
// 只列 repo 內**已存在**的 provider 路徑：finmind_quotes_range =
// marketdata.FinMindClient.GetStockPriceRange；fugle_quotes_range =
// marketdata.FugleClient.GetHistoricalCandles。
var quoteSourceNames = []string{quotesRangeSource, fugleRangeSource}

type cliConfig struct {
	start   time.Time // UTC 午夜（見檔頭「日期一律是 UTC 午夜」）
	end     time.Time // UTC 午夜
	symbols []string  // 空 = 由 store 既有鍵推導
	backend string
	// source 是 -source 的解析結果（producer 標籤）。空 = quotesRangeSource
	// （測試直接建 cfg 時；見 effectiveSource）。
	source string
	// resolvedBackend 是 resolveBackend 的結果（run() 填入；供摘要輸出）。
	// 空 = 只有 -backend（測試直接建 cfg 時）。
	resolvedBackend string
	workDir         string
	pgDSN           string
	force           bool
	dryRun          bool
	// reserve 是留給線上通道的每日呼叫餘裕（見 quotaProber）。
	reserve int
}

// stockPriceRangeFetcher 是 CLI 對 provider 的最小需求（測試可注入 fake）。
type stockPriceRangeFetcher interface {
	GetStockPriceRange(ctx context.Context, symbol, startDate, endDate string) ([]domain.DailyBar, error)
}

// quotaProber is implemented by the FinMind fetcher. It lets the loop stop
// BEFORE the account's daily allowance is gone, leaving a reserve for the
// live channels.
//
// Why (2026-12-08/09 production evidence): the Free plan allows 600
// requests per DAY (/v2/user_info: api_request_limit_day=600), shared by
// the app's own probes (~250-350/day) and any backfill. Without a reserve a
// backfill spends the whole day's budget and the live channels stop right
// after it — which is exactly what happened: the backfill ran to the wall at
// 654 calls and the upstream answered 402 for everything.
type quotaProber interface {
	QuotaRemaining() int
}

// runStats 是單次回補的摘要（同時作為本次回補的稽核紀錄）。
type runStats struct {
	symbols         int
	requests        int
	skippedComplete int
	rowsFetched     int
	rowsWritten     int
	rowsNotWanted   int
	noData          int
	failures        int
}

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		log.Fatalf("backfill-quotes-range: %v", err)
	}
}

// run 解析參數、決定後端與標的清單，然後執行回補。
//
// args 是**不含程式名**的參數（測試走真 flag parsing：宣告式行為也因此被驗證）。
func run(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("backfill-quotes-range", flag.ContinueOnError)
	fs.SetOutput(out)
	var (
		startFlag  = fs.String("start", "", "回補起日 YYYY-MM-DD（必填，含頭）")
		endFlag    = fs.String("end", "", "回補迄日 YYYY-MM-DD（預設：今天，以 Asia/Taipei 日曆日為準）")
		symbolsRaw = fs.String("symbols", "", "逗號分隔的標的（2330 → 2330.TW；也可寫 2330.TW）。空或 all = 用 store 內既有的標的鍵")
		source     = fs.String("source", quotesRangeSource, "資料來源（= 寫入列的 producer 標籤）："+strings.Join(quoteSourceNames, "|"))
		backend    = fs.String("backend", "", "儲存後端 jsonl|sqlite|postgres（預設：讀 ATLAS_STORE_BACKEND；不得硬編 sqlite）")
		workDir    = fs.String("workdir", defaultWorkDir, "atlas repo root；postgres 後端讀 <workdir>/sql/migrations，也是 FinMind 配額狀態目錄")
		pgDSN      = fs.String("pg-dsn", "", "PostgreSQL DSN（預設：$DATABASE_URL）；僅 postgres 後端需要")
		stateDir   = fs.String("state-dir", "", "FinMind 每日配額狀態目錄（預設：<workdir>/data/state；不放在 cwd，避免 runtime state 汙染呼叫者的工作目錄）")
		force      = fs.Bool("force", false, "重抓整個窗口並覆寫既有列（預設只補缺少的交易日，既有列不動）")
		dryRun     = fs.Bool("dry-run", false, "只抓取與統計，不寫入")
		reserve    = fs.Int("reserve", 250, "保留給線上通道的每日呼叫餘裕；剩餘低於此值就停止（明天續傳）")
	)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *startFlag == "" {
		return errors.New("-start is required (YYYY-MM-DD)")
	}

	start, err := parseExchangeDay(*startFlag)
	if err != nil {
		return fmt.Errorf("parse -start: %w", err)
	}
	end := start
	if *endFlag != "" {
		if end, err = parseExchangeDay(*endFlag); err != nil {
			return fmt.Errorf("parse -end: %w", err)
		}
	} else {
		end = exchangeToday()
	}
	if end.Before(start) {
		return fmt.Errorf("-end %s is before -start %s", end.Format("2006-01-02"), start.Format("2006-01-02"))
	}
	if len(tradingDaysBetween(start, end)) == 0 {
		return fmt.Errorf("window %s..%s contains no Taiwan trading day",
			start.Format("2006-01-02"), end.Format("2006-01-02"))
	}

	// 來源先驗證再碰 store／上游：未知值不得有任何副作用（不能先開池、更不能
	// 先發請求），否則「打錯字」會變成一次白跑的配額消耗。
	resolvedSource, err := resolveQuoteSource(*source)
	if err != nil {
		return err
	}

	appCfg := config.Load()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	store, closeStore, err := resolveStore(ctx, cliConfig{backend: *backend, workDir: *workDir, pgDSN: *pgDSN}, appCfg, defaultStoreDeps())
	if err != nil {
		return err
	}
	defer closeStore()

	symbols, err := resolveSymbols(ctx, store, *symbolsRaw)
	if err != nil {
		return err
	}

	resolved, err := resolveBackend(cliConfig{backend: *backend}, appCfg)
	if err != nil {
		return err
	}

	cfg := cliConfig{
		start: start, end: end, symbols: symbols,
		backend: *backend, resolvedBackend: resolved, workDir: *workDir, pgDSN: *pgDSN,
		source: resolvedSource, force: *force, dryRun: *dryRun, reserve: *reserve,
	}
	fetcher, err := buildRangeFetcher(resolvedSource, appCfg, stateDirFor(*workDir, *stateDir))
	if err != nil {
		return err
	}
	return runWith(ctx, cfg, fetcher, store, out)
}

// resolveQuoteSource 驗證 -source 並回傳正規化後的值。
//
// 未知值**必須**報錯（不靜默退回預設）：靜默退回會讓打錯字的呼叫者以為換了
// 來源，實際仍在打同一個（可能已耗盡配額的）上游。訊息列出全部可選值。
func resolveQuoteSource(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		// flag 有預設值，走到這裡代表呼叫端顯式給了空字串 —— 視為打錯字。
		return "", fmt.Errorf("empty -source: valid values are %s", strings.Join(quoteSourceNames, ", "))
	}
	for _, name := range quoteSourceNames {
		if s == name {
			return name, nil
		}
	}
	return "", fmt.Errorf("unknown -source %q: valid values are %s", raw, strings.Join(quoteSourceNames, ", "))
}

// buildRangeFetcher 依 -source 建出對應的 provider（**唯一**的分派點）。
//
// 每個分支都只走 repo 內已存在的路徑；沒有「猜一個 provider 名字」的空間。
func buildRangeFetcher(source string, appCfg config.Config, stateDir string) (stockPriceRangeFetcher, error) {
	switch source {
	case quotesRangeSource:
		return newFetcher(appCfg, stateDir)
	case fugleRangeSource:
		return newFugleFetcher(appCfg, stateDir)
	default:
		// resolveQuoteSource 已擋在前面；這裡是「新增可選值卻忘了接 provider」的
		// 守衛（兩個清單漂移時不會靜默走錯路）。
		return nil, fmt.Errorf("source %q has no fetcher wired: valid values are %s", source, strings.Join(quoteSourceNames, ", "))
	}
}

// newRangeFetcher 建出共用的 FinMind 客戶端（rate limiter ＋ 每日配額 tracker
// 都是該 client 的單一實例，與平台其他 FinMind 消費端同一組常數）。
//
// stateDir 是配額狀態檔的目錄（見 stateDirFor）：生產一律 <workdir>/data/state，
// 與其他 process 共用同一份檔案，跨 process 的每日上限才有效。
func newRangeFetcher(appCfg config.Config, stateDir string) (stockPriceRangeFetcher, error) {
	if strings.TrimSpace(appCfg.FinMindAPIKey) == "" {
		return nil, errors.New("FinMind API key missing: set FINMIND_API_KEY (the range fetch is authenticated)")
	}
	return marketdata.GetSharedFinMindClient(appCfg.FinMindAPIKey, stateDir), nil
}

// stateDirFor 決定 FinMind 每日配額狀態檔的目錄。
//
// 顯式 -state-dir 優先；否則 <workdir>/data/state。**刻意不用 cwd**：狀態檔是
// runtime state，落在 cwd 會污染呼叫者的工作目錄（2026-09-29 實測：狀態檔被寫進
// cmd/backfill-quotes-range/ 並誤入版控 —— 測試的 cwd 就是套件目錄）。生產的權威
// 位置是 <workdir>/data/state，平台其他 FinMind 消費端也讀同一份（跨 process flock）。
func stateDirFor(workDir, explicit string) string {
	if s := strings.TrimSpace(explicit); s != "" {
		return s
	}
	if strings.TrimSpace(workDir) == "" {
		workDir = defaultWorkDir
	}
	return filepath.Join(workDir, defaultStateDirRel)
}

// newFugleRangeFetcher 建出共用的 Fugle 客戶端（rate limiter ＋ 每日配額
// tracker ＋ breaker 都是該 client 的單一實例，與平台其他 Fugle 消費端同一組）。
//
// stateDir 與 FinMind 路徑同義：配額狀態檔落在 <workdir>/data/state，跨 process
// 的每日上限才有效（Fugle 的配額檔名是 fugle_daily_quota.json，與 FinMind 分開）。
func newFugleRangeFetcher(appCfg config.Config, stateDir string) (stockPriceRangeFetcher, error) {
	if strings.TrimSpace(appCfg.FugleAPIKey) == "" {
		// ST1005：訊息不得以大寫字母開頭（"Fugle" 是全小寫字尾的品牌名，
		// 與未被旗標的 "FinMind" 不同）⇒ 用 "missing ..." 起頭。
		return nil, errors.New("missing Fugle API key: set FUGLE_API_KEY (the range fetch is authenticated)")
	}
	return newFugleRangeFetcherWithClient(marketdata.GetSharedFugleClient(appCfg.FugleAPIKey, stateDir)), nil
}

// newFugleRangeFetcherWithClient 讓測試注入自帶 httptest transport 的客戶端
// （不必連網、不需要 key）。
func newFugleRangeFetcherWithClient(client *marketdata.FugleClient) *fugleRangeFetcher {
	return &fugleRangeFetcher{client: client}
}

// fugleRangeFetcher 把 FugleClient.GetHistoricalCandles 轉接成本 CLI 的 range
// 介面。
//
// 兩個 provider 的**鍵形式不同**：quotes 表（與本 CLI 全段）用 2330.TW／
// 6488.TWO，而 Fugle 的 marketdata API 用裸代碼 —— internal/monitoring/
// dashboard_api.go 的 warmup 已寫明同一件事（"DefaultSymbols uses \".TW\"
// suffix; Fugle API uses bare symbols"）。因此本轉接層：
//
//  1. 送出前去掉交易所後綴（見 bareSymbol）；
//  2. 收回後把 Symbol 蓋回 CLI 的鍵形式。第 2 點不是美觀問題：
//     GetHistoricalCandles 自己會 append ".TW"（fugle_client.go），若原樣寫入
//     store，列會落在 2330.TW.TW —— 查詢層（LoadQuotes("2330.TW")）看不到，
//     等於白跑一趟配額。
//
// 空結果轉成 marketdata.ErrNoDataForSymbol，與 FinMind 路徑同一語意：對一段
// 幾十天的窗口而言「一列都沒有」不是暫時性錯誤，CLI 應記 no_data 並繼續下一檔，
// 而不是把它算成失敗。
type fugleRangeFetcher struct {
	client *marketdata.FugleClient
}

func (f *fugleRangeFetcher) GetStockPriceRange(ctx context.Context, symbol, start, end string) ([]domain.DailyBar, error) {
	bars, err := f.client.GetHistoricalCandles(ctx, bareSymbol(symbol), start, end)
	if err != nil {
		return nil, err
	}
	if len(bars) == 0 {
		return nil, fmt.Errorf("fugle: no candles for %s in %s..%s: %w", symbol, start, end, marketdata.ErrNoDataForSymbol)
	}
	for i := range bars {
		bars[i].Symbol = symbol
	}
	return bars, nil
}

// bareSymbol 把 quotes 的鍵形式（2330.TW／6488.TWO）轉成 Fugle 要的裸代碼。
//
// 只去**已知的**交易所後綴；沒有後綴者原樣回傳（Fugle 端本來就吃裸代碼）。
func bareSymbol(symbol string) string {
	s := strings.ToUpper(strings.TrimSpace(symbol))
	for _, suffix := range []string{".TW", ".TWO"} {
		if strings.HasSuffix(s, suffix) {
			return strings.TrimSuffix(s, suffix)
		}
	}
	return s
}

// newFetcher 是 run() 建構 provider 的 seam（生產 = newRangeFetcher）。
// newFugleFetcher 是同一條 seam 的 Fugle 版本（生產 = newFugleRangeFetcher）。
//
// 單元測試換掉它，就能在**不連網、不需要 API key** 的前提下測試「真 flag 解析
// → 真 store 後端決策 → 真的寫入列」這條完整路徑；生產路徑不覆寫本變數。
var newFetcher = newRangeFetcher

// newFugleFetcher 是同一個 seam 的 Fugle 版本（見 newFetcher 的說明）。
var newFugleFetcher = newFugleRangeFetcher

// parseExchangeDay 把 YYYY-MM-DD 解析成**交易所日曆日、以 UTC 午夜表示**。
//
// 不用 time.ParseInLocation(..., TaiwanLocation())：那會得到台北午夜，而
// postgres store 用 Date.UTC().Format 寫入，會整整差一天（見檔頭）。
func parseExchangeDay(s string) (time.Time, error) {
	return time.Parse("2006-01-02", strings.TrimSpace(s))
}

// exchangeToday 回傳「今天」的交易所日曆日（Asia/Taipei），以 UTC 午夜表示。
//
// 直接用 UTC 的今天會在台北 00:00–08:00 之間少一天（容器 TZ-unset ＝ UTC）。
func exchangeToday() time.Time {
	now := time.Now().In(marketdata.TaiwanLocation())
	return time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
}

// tradingDaysBetween 列出 [start, end] 內的台灣交易日（遞增，UTC 午夜的日期）。
func tradingDaysBetween(start, end time.Time) []time.Time {
	days := make([]time.Time, 0, int(end.Sub(start).Hours()/24)+1)
	for d := start; !d.After(end); d = d.AddDate(0, 0, 1) {
		if !marketdata.IsTaiwanTradingDay(d) {
			continue
		}
		days = append(days, d)
	}
	return days
}

// resolveSymbols 決定本次要回補的標的清單。
//
// 空字串（或 all）＝ 用 store 內既有的標的鍵：**原樣沿用**，不猜測鍵的形式
// （生產是 2330.TW，但別名形式若存在也必須能延續，否則會補到另一個鍵上）。
// 顯式清單則把裸代碼正規化為 <code>.TW（生產 FinMind 路徑的形式）。
func resolveSymbols(ctx context.Context, store ledger.QuoteStore, raw string) ([]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.EqualFold(raw, allSymbolsKeyword) {
		lister, ok := store.(ledger.QuoteSymbolLister)
		if !ok {
			return nil, fmt.Errorf("store %T cannot list symbols: pass -symbols explicitly", store)
		}
		stored, err := lister.QuoteSymbols(ctx)
		if err != nil {
			return nil, fmt.Errorf("list symbols from store: %w", err)
		}
		if len(stored) == 0 {
			return nil, errors.New("store has no symbols; pass -symbols explicitly")
		}
		out := make([]string, 0, len(stored))
		for _, s := range stored {
			if s = strings.TrimSpace(s); s != "" {
				out = append(out, s)
			}
		}
		sort.Strings(out)
		return out, nil
	}

	seen := make(map[string]bool)
	out := make([]string, 0, 16)
	for _, part := range strings.Split(raw, ",") {
		sym := normalizeQuoteSymbol(part)
		if sym == "" || seen[sym] {
			continue
		}
		seen[sym] = true
		out = append(out, sym)
	}
	if len(out) == 0 {
		return nil, errors.New("-symbols listed no usable symbol")
	}
	sort.Strings(out)
	return out, nil
}

// normalizeQuoteSymbol 把使用者輸入正規化成 quotes 的鍵形式：裸代碼補 .TW，
// 已帶交易所後綴者原樣保留（只做大寫與去空白）。
func normalizeQuoteSymbol(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	if !strings.Contains(s, ".") {
		return s + defaultSuffix
	}
	return s
}

// runWith 是可測的核心：fetcher／store／輸出都可由呼叫端注入。
// effectiveSource 回傳本次寫入要用的 producer 標籤。
//
// 空值 = 預設（quotesRangeSource）。這是給**直接建 cliConfig 的呼叫端**（測試、
// 未來的內部呼叫者）用的，與同檔 backend/resolvedBackend 的 fallback 同形；
// run() 一律先經 resolveQuoteSource，所以 CLI 路徑不會走到這裡的空值分支。
func (c cliConfig) effectiveSource() string {
	if s := strings.TrimSpace(c.source); s != "" {
		return s
	}
	return quotesRangeSource
}

func runWith(ctx context.Context, cfg cliConfig, fetcher stockPriceRangeFetcher, store ledger.QuoteStore, out io.Writer) error {
	stats := &runStats{symbols: len(cfg.symbols)}
	source := cfg.effectiveSource()
	tradingDays := tradingDaysBetween(cfg.start, cfg.end)
	window := fmt.Sprintf("%s..%s", cfg.start.Format("2006-01-02"), cfg.end.Format("2006-01-02"))
	backend := cfg.resolvedBackend
	if backend == "" {
		backend = cfg.backend
	}

	_, _ = fmt.Fprintf(out, "backfill-quotes-range: plan symbols=%d trading_days=%d window=%s backend=%s source=%s dry_run=%v force=%v (range form: ≤%d upstream calls; per-day form would need ≤%d)\n",
		len(cfg.symbols), len(tradingDays), window, backend, source, cfg.dryRun, cfg.force,
		len(cfg.symbols), len(cfg.symbols)*len(tradingDays))

	for i, symbol := range cfg.symbols {
		if err := ctx.Err(); err != nil {
			printSummary(out, cfg, stats, window, backend)
			return fmt.Errorf("cancelled after %d/%d symbols: %w", i, len(cfg.symbols), err)
		}

		existing, err := store.LoadQuotes(symbol, cfg.start, cfg.end)
		if err != nil {
			stats.failures++
			_, _ = fmt.Fprintf(out, "[%d/%d] %s load existing failed: %v\n", i+1, len(cfg.symbols), symbol, err)
			continue
		}
		plan := planSymbol(existing, tradingDays, cfg.force)
		if plan.fetchStart == "" {
			stats.skippedComplete++
			_, _ = fmt.Fprintf(out, "[%d/%d] %s already complete for %s (no upstream call)\n", i+1, len(cfg.symbols), symbol, window)
			continue
		}

		if p, ok := fetcher.(quotaProber); ok && p.QuotaRemaining() <= cfg.reserve {
			printSummary(out, cfg, stats, window, backend)
			return fmt.Errorf("stopping at %d/%d symbols: daily budget reserve reached (remaining<=%d); resume tomorrow",
				i, len(cfg.symbols), cfg.reserve)
		}
		stats.requests++
		bars, err := fetcher.GetStockPriceRange(ctx, symbol, plan.fetchStart, plan.fetchEnd)
		if err != nil {
			if fatal := fatalUpstreamError(err); fatal != nil {
				// 配額／封鎖／breaker 是「今天不能再打」的條件：繼續跑只會把
				// 剩餘檔數變成同一個錯誤。立即中止，剩下的留給下次續傳。
				printSummary(out, cfg, stats, window, backend)
				return fmt.Errorf("aborting after %d/%d symbols: %w", i, len(cfg.symbols), fatal)
			}
			if errors.Is(err, marketdata.ErrNoDataForSymbol) {
				stats.noData++
				_, _ = fmt.Fprintf(out, "[%d/%d] %s no data in %s..%s (warning, continuing)\n",
					i+1, len(cfg.symbols), symbol, plan.fetchStart, plan.fetchEnd)
				continue
			}
			stats.failures++
			_, _ = fmt.Fprintf(out, "[%d/%d] %s fetch failed: %v\n", i+1, len(cfg.symbols), symbol, err)
			continue
		}
		stats.rowsFetched += len(bars)

		kept := make([]domain.DailyBar, 0, len(bars))
		for _, bar := range bars {
			if !plan.wanted[bar.Date.UTC().Format("2006-01-02")] {
				stats.rowsNotWanted++
				continue
			}
			bar.Source = source
			kept = append(kept, bar)
		}

		if cfg.dryRun {
			_, _ = fmt.Fprintf(out, "[%d/%d] %s fetch %s..%s fetched=%d would_write=%d\n",
				i+1, len(cfg.symbols), symbol, plan.fetchStart, plan.fetchEnd, len(bars), len(kept))
			continue
		}
		if len(kept) > 0 {
			if err := store.RecordQuotes(kept); err != nil {
				stats.failures++
				_, _ = fmt.Fprintf(out, "[%d/%d] %s record failed: %v\n", i+1, len(cfg.symbols), symbol, err)
				continue
			}
			stats.rowsWritten += len(kept)
		}
		_, _ = fmt.Fprintf(out, "[%d/%d] %s fetch %s..%s fetched=%d wrote=%d\n",
			i+1, len(cfg.symbols), symbol, plan.fetchStart, plan.fetchEnd, len(bars), len(kept))
	}

	printSummary(out, cfg, stats, window, backend)
	if stats.failures > 0 {
		return fmt.Errorf("completed with %d failed symbol(s)", stats.failures)
	}
	return nil
}

// symbolPlan 是單一標的本次的抓取計畫。
type symbolPlan struct {
	// fetchStart/fetchEnd 是送給上游的窗口（兩端都含）。空字串 = 不需要呼叫上游。
	fetchStart string
	fetchEnd   string
	// wanted 是本次允許寫入的交易日（YYYY-MM-DD）。窗口外的列一律不寫。
	wanted map[string]bool
}

// planSymbol 由「窗口內交易日」減去「store 已有的日期」得出這一檔要抓什麼。
//
// 純函式（不碰網路），因此「不覆寫既有列」「沒有缺日就不呼叫上游」這兩件事
// 可以直接被測試釘住。force=true 時 wanted 就是整個窗口的交易日（覆寫模式）。
func planSymbol(existing []domain.DailyBar, tradingDays []time.Time, force bool) symbolPlan {
	have := make(map[string]bool, len(existing))
	for _, bar := range existing {
		have[bar.Date.UTC().Format("2006-01-02")] = true
	}

	wanted := make(map[string]bool, len(tradingDays))
	for _, day := range tradingDays {
		ds := day.Format("2006-01-02")
		if !force && have[ds] {
			continue
		}
		wanted[ds] = true
	}
	if len(wanted) == 0 {
		return symbolPlan{wanted: wanted}
	}

	days := make([]string, 0, len(wanted))
	for ds := range wanted {
		days = append(days, ds)
	}
	sort.Strings(days)
	return symbolPlan{fetchStart: days[0], fetchEnd: days[len(days)-1], wanted: wanted}
}

// fatalUpstreamError 判斷錯誤是否屬於「今天不能再打上游」的類別。
//
// 回傳非 nil 時 CLI 立即中止：配額用完、IP 被封、breaker open 都會讓後續每一
// 檔得到同一個錯誤，繼續跑只是把 quota/時間燒在保證失敗的請求上
// （2026-09-26 的教訓：backfill 在 402 之後又燒掉幾百次呼叫）。
func fatalUpstreamError(err error) error {
	for _, sentinel := range []error{
		marketdata.ErrQuotaExhausted,
		marketdata.ErrIPBanned,
		marketdata.ErrFinMindBreakerOpen,
	} {
		if errors.Is(err, sentinel) {
			return err
		}
	}
	return nil
}

func printSummary(out io.Writer, cfg cliConfig, stats *runStats, window, backend string) {
	// 來源一律取 effectiveSource（與寫入列同一個值），摘要因此永遠說得出
	// 「這批列是誰寫的」。
	source := cfg.effectiveSource()
	_, _ = fmt.Fprintf(out,
		"backfill-quotes-range: symbols=%d requests=%d skipped_complete=%d rows_fetched=%d rows_written=%d skipped_not_wanted=%d no_data=%d failures=%d backend=%s source=%s window=%s dry_run=%v force=%v\n",
		stats.symbols, stats.requests, stats.skippedComplete, stats.rowsFetched, stats.rowsWritten,
		stats.rowsNotWanted, stats.noData, stats.failures, backend, source, window, cfg.dryRun, cfg.force)
}

// storeDeps 是 store wiring 的可注入依賴：生產走真 atlasdb.Init ＋
// ledger.SetPostgresPool，單元測試用 fake（不必真的連上 PostgreSQL 就能驗證
// 「開池 → 注入 → 建 store」的順序）。
type storeDeps struct {
	initPool   func(ctx context.Context, dsn, migrationsPath string) (*pgxpool.Pool, error)
	injectPool func(pool *pgxpool.Pool)
}

// defaultStoreDeps 是生產 wiring。
func defaultStoreDeps() storeDeps {
	return storeDeps{initPool: atlasdb.Init, injectPool: ledger.SetPostgresPool}
}

// resolveBackend 回傳本次執行實際使用的後端名。
//
// 後端解析**只有這一條路徑**（ledger.ResolveStoreBackend）：-backend 顯式覆寫，
// 否則沿用 ATLAS_STORE_BACKEND。未知值直接回錯誤（不靜默退回 jsonl）。
func resolveBackend(cfg cliConfig, appCfg config.Config) (string, error) {
	if cfg.backend != "" {
		return ledger.ResolveStoreBackend(cfg.backend)
	}
	return ledger.ResolveStoreBackend(appCfg.StoreBackend)
}

// storeForBackend 以**已正規化**的後端名建立 quotes store。
func storeForBackend(backend string, appCfg config.Config) (ledger.QuoteStore, error) {
	appCfg.StoreBackend = backend
	return ledger.NewQuoteStore(appCfg)
}

// resolveStore 依 flag/環境決定後端；**不降級**。
//
// 步驟與 cmd/backfill-futures-bars 相同（見該檔的 resolveStore 註解）：
// 解析後端 → 取 DSN（沒有就明確報錯）→ atlasdb.Init 開池 → 注入 factory → 建 store。
// 回傳的 closer 負責關閉本函式自己開的連線池；非 postgres 後端為 no-op。
func resolveStore(ctx context.Context, cfg cliConfig, appCfg config.Config, deps storeDeps) (ledger.QuoteStore, func(), error) {
	noop := func() {}

	backend, err := resolveBackend(cfg, appCfg)
	if err != nil {
		return nil, nil, fmt.Errorf("quote store: %w", err)
	}

	if backend != "postgres" {
		// jsonl/sqlite 行為不變：完全不碰 DSN。
		store, err := storeForBackend(backend, appCfg)
		if err != nil {
			return nil, nil, err
		}
		return store, noop, nil
	}

	dsn := cfg.pgDSN
	if dsn == "" {
		dsn = appCfg.DatabaseURL
	}
	if dsn == "" {
		// 明確可診斷：說清楚是哪個後端、要補哪個 flag/環境變數。
		return nil, nil, fmt.Errorf(
			"quote store: backend %q requires a PostgreSQL DSN: pass -pg-dsn or set DATABASE_URL (refusing to fall back to sqlite/jsonl)",
			backend)
	}

	workDir := cfg.workDir
	if workDir == "" {
		workDir = defaultWorkDir
	}
	pool, err := deps.initPool(ctx, dsn, filepath.Join(workDir, migrationsRelDir))
	if err != nil {
		return nil, nil, fmt.Errorf("connect postgres: %w", err)
	}

	deps.injectPool(pool)

	store, err := storeForBackend(backend, appCfg)
	if err != nil {
		pool.Close()
		return nil, nil, err
	}
	return store, pool.Close, nil
}
