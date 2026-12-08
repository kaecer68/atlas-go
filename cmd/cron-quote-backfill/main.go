package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kaecer68/atlas-go/internal/config"
	"github.com/kaecer68/atlas-go/internal/domain"
	"github.com/kaecer68/atlas-go/internal/ledger"
	"github.com/kaecer68/atlas-go/internal/marketdata"
)

var (
	startDate   = flag.String("start", "", "backfill start date (YYYY-MM-DD); default = today - defaultLookbackDays")
	endDate     = flag.String("end", "", "backfill end date (YYYY-MM-DD); default = today")
	symbols     = flag.String("symbols", "", "comma-separated stock IDs; empty = all from fundamentals.json")
	workDir     = flag.String("workdir", ".", "atlas repo root")
	dryRun      = flag.Bool("dry-run", false, "print plan without writing")
	concurrency = flag.Int("concurrency", 1, "symbol workers (1-60; FinMind burst=60 is the upper bound; rate limit is the real bottleneck)")
)

const defaultLookbackDays = 30

func main() {
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	end := time.Now()
	if *endDate != "" {
		t, err := time.Parse("2006-01-02", *endDate)
		if err != nil {
			fmt.Fprintf(os.Stderr, "invalid -end: %v\n", err)
			os.Exit(1)
		}
		end = t
	}
	start := end.AddDate(0, 0, -defaultLookbackDays)
	if *startDate != "" {
		t, err := time.Parse("2006-01-02", *startDate)
		if err != nil {
			fmt.Fprintf(os.Stderr, "invalid -start: %v\n", err)
			os.Exit(1)
		}
		start = t
	}

	cfg := config.Load()
	finmindKey := cfg.FinMindAPIKey
	if finmindKey == "" {
		fmt.Fprintln(os.Stderr, "FINMIND_API_KEY not set; required for quote backfill")
		os.Exit(1)
	}

	syms := splitSymbols(*symbols)
	if len(syms) == 0 {
		syms = loadSymbolsFromFundamentals(filepath.Join(*workDir, "data", "fundamentals.json"))
	}
	if len(syms) == 0 {
		fmt.Fprintln(os.Stderr, "no symbols resolved; pass -symbols or seed data/fundamentals.json")
		os.Exit(1)
	}

	client := marketdata.GetSharedFinMindClient(finmindKey, *workDir)
	store := ledger.NewJSONLQuoteStore(filepath.Join(*workDir, "data", "state", "quotes"))

	conc := min(max(*concurrency, 1), 60)

	// One range call per symbol (see backfillSymbol): the old per-day path
	// needed symbols×days calls and ran at ~600/hr — the whole free-tier
	// hourly allowance (official FinMind llms.txt: 600 req/hour with a
	// registered token). The range path needs one call per symbol.
	calls := len(syms)
	estHours := float64(calls) * 6.0 / 3600.0
	fmt.Fprintf(os.Stderr, "Estimated runtime: %d symbols × 1 range call = %d FinMind calls × ~6s/call = ~%.1f hours (FinMind free tier 600/hr; the range query replaces the old symbols×days per-day path)\n",
		len(syms), calls, estHours)

	fmt.Printf("cron-quote-backfill: %d symbols, %s → %s (dry=%v, concurrency=%d)\n",
		len(syms), start.Format("2006-01-02"), end.Format("2006-01-02"), *dryRun, conc)

	jobs := make(chan string, len(syms))
	for _, sym := range syms {
		jobs <- sym
	}
	close(jobs)

	var wg sync.WaitGroup
	var total atomic.Int64
	for range conc {
		wg.Go(func() {
			for sym := range jobs {
				n, err := backfillSymbol(ctx, client, store, sym, start, end, *dryRun)
				if err != nil {
					fmt.Fprintf(os.Stderr, "  %s: %v\n", sym, err)
					continue
				}
				total.Add(int64(n))
			}
		})
	}
	wg.Wait()
	fmt.Printf("wrote %d bars across %d symbols\n", total.Load(), len(syms))
}

func backfillSymbol(ctx context.Context, c *marketdata.FinMindClient, s ledger.QuoteStore, sym string, start, end time.Time, dry bool) (int, error) {
	// ONE range call per symbol (TaiwanStockPrice?dataset=...&start_date&end_date)
	// instead of one call per (symbol, day).
	//
	// Why this matters (2026-12-08 production evidence): the per-day path
	// needed 1,070 symbols × ~22 trading days ≈ 23,500 upstream calls per
	// run, and at ~6s/call that is ~600 calls/hour — i.e. the ENTIRE free-tier
	// hourly allowance (official FinMind llms.txt: 600 requests/hour with a
	// registered token) spent by the backfill alone. The account's hourly
	// window was therefore blown every run, and FinMind answered every
	// dataset with 400 "Your level is register. Please update your user
	// level." — which the client then treated as an outage and opened the
	// breaker on (finmind / tdcc / us_cpi channels died for the rest of the
	// window).
	//
	// The range call is the same dataset, one request per symbol:
	// 1,070 calls ≈ 1.8 hours at 600/hr — and, more importantly, it leaves
	// the account's hourly budget mostly free for the live channels.
	// cmd/backfill-quotes-range already used this path for the same reason.
	bars, err := c.GetStockPriceRange(ctx, sym, start.Format("2006-01-02"), end.Format("2006-01-02"))
	if err != nil {
		return 0, fmt.Errorf("%s %s..%s: %w", sym, start.Format("2006-01-02"), end.Format("2006-01-02"), err)
	}
	out := make([]domain.DailyBar, 0, len(bars))
	for _, b := range bars {
		// Keep the trading-day guard: a non-trading date would be a copy of
		// the previous trading day and poisons ForwardReturn duplicate
		// detection downstream (2026-08-23 replay bug).
		if !marketdata.IsTaiwanTradingDay(b.Date) {
			continue
		}
		if b.Symbol == "" {
			continue
		}
		out = append(out, b)
	}
	if dry || len(out) == 0 {
		return len(out), nil
	}
	if err := s.RecordQuotes(out); err != nil {
		return 0, err
	}
	return len(out), nil
}

func splitSymbols(raw string) []string {
	if raw == "" {
		return nil
	}
	var out []string
	for _, s := range splitComma(raw) {
		if s = trimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func splitComma(s string) []string {
	out := []string{}
	start := 0
	for i, r := range s {
		if r == ',' {
			out = append(out, s[start:i])
			start = i + 1
		}
	}
	out = append(out, s[start:])
	return out
}

func trimSpace(s string) string {
	for len(s) > 0 && (s[0] == ' ' || s[0] == '\t') {
		s = s[1:]
	}
	for len(s) > 0 && (s[len(s)-1] == ' ' || s[len(s)-1] == '\t') {
		s = s[:len(s)-1]
	}
	return s
}

func loadSymbolsFromFundamentals(path string) []string {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var m map[string]any
	if err := jsonUnmarshal(data, &m); err != nil {
		return nil
	}
	var out []string
	for k := range m {
		k = trimSuffixTW(k)
		if k != "" {
			out = append(out, k)
		}
	}
	return out
}

// jsonUnmarshal wraps encoding/json Unmarshal to keep the file compact.
func jsonUnmarshal(data []byte, v any) error { return jsonImpl(data, v) }

func trimSuffixTW(s string) string {
	if len(s) > 3 && s[len(s)-3:] == ".TW" {
		return s[:len(s)-3]
	}
	return s
}
