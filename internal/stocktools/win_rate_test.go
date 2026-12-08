package stocktools

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kaecer68/atlas-go/internal/ledger"
	"github.com/kaecer68/atlas-go/internal/stockpicker"
)

// ─── win_rate handler tests (PR 3c, Part 1) ────────────────────────────────
//
// These exercise GET /api/stock/win_rate against a real in-memory
// stockpicker ledger (seeded via the package-level SaveWinRate /
// RecordOutcomes), covering the happy path, condition filtering, window
// selection, empty-data semantics (200 + found=false), and error paths
// (missing symbol, no provider).

// openWinRateTestDB opens an in-memory SQLite database with the ledger schema.
func openWinRateTestDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := ledger.OpenSQLiteDB(":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := ledger.InitSchema(db); err != nil {
		t.Fatalf("init schema: %v", err)
	}
	return db
}

// seedWinRate stores one (symbol, source, window) summary plus two signal
// outcomes for the date-range computation.
func seedWinRate(t *testing.T, db *sql.DB, summary stockpicker.StockWinRateSummary) {
	t.Helper()
	ctx := context.Background()
	if err := stockpicker.SaveWinRate(ctx, db, summary); err != nil {
		t.Fatalf("seed SaveWinRate: %v", err)
	}
	early, late := winRateFixtureDates()
	if err := stockpicker.RecordOutcomes(ctx, db, []stockpicker.SignalOutcome{
		{Symbol: summary.Symbol, TriggerDate: early, Source: summary.Source, ForwardReturn: 0.01, Hit: true},
		{Symbol: summary.Symbol, TriggerDate: late, Source: summary.Source, ForwardReturn: -0.02, Hit: false},
	}); err != nil {
		t.Fatalf("seed RecordOutcomes: %v", err)
	}
}

// winRateFixtureDates returns the two trigger dates the seeded outcomes use,
// expressed relative to the run date.
//
// Why relative: the aggregate only counts outcomes inside the request window,
// so the previous hard-coded 2026-06-01 / 2026-08-20 dates silently aged out of
// it (the test passed until 2026-09-29 and then reported observations=2,
// hits=0). Anchoring the fixture to "now" keeps the same intent — two outcomes
// per symbol, one hit and one miss — on every run date.
func winRateFixtureDates() (string, string) {
	now := time.Now()
	return now.AddDate(0, 0, -60).Format("2006-01-02"), now.AddDate(0, 0, -30).Format("2006-01-02")
}

func sampleWinRateSummary(symbol, source, window string) stockpicker.StockWinRateSummary {
	return stockpicker.StockWinRateSummary{
		Symbol:            symbol,
		Source:            source,
		Window:            window,
		Observations:      40,
		Hits:              24,
		WinRate:           0.6,
		WilsonLower:       0.44,
		WilsonUpper:       0.74,
		Confidence:        0.95,
		CalibrationStatus: stockpicker.CalibrationEligible,
		NetCostRate:       0.00585,
		AvgForwardReturn:  0.012,
		UpdatedAt:         "2026-08-27T12:00:00Z",
	}
}

func getWinRate(t *testing.T, deps Deps, path string) (*httptest.ResponseRecorder, WinRateResponse) {
	t.Helper()
	mux := http.NewServeMux()
	RegisterRoutes(mux, deps)
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	var out WinRateResponse
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("unmarshal response: %v (body=%s)", err, rec.Body.String())
		}
	}
	return rec, out
}

// TestHandleWinRate_HappyPath verifies the full read path: sources listing,
// summary load, and outcome date range all surface in the response.
func TestHandleWinRate_HappyPath(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-foreign-3d-net-buy", "120d"))

	rec, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate?symbol=2330")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if !out.Found {
		t.Fatalf("found = false, want true: %+v", out)
	}
	if out.Symbol != "2330" || out.RollingWindow != "120d" {
		t.Fatalf("unexpected header: %+v", out)
	}
	if len(out.Conditions) != 1 {
		t.Fatalf("expected 1 condition, got %d: %+v", len(out.Conditions), out.Conditions)
	}
	cond := out.Conditions[0]
	if cond.ConditionID != "foreign-3d-net-buy" {
		t.Errorf("condition_id = %q, want foreign-3d-net-buy", cond.ConditionID)
	}
	if cond.Observations != 40 || cond.Hits != 24 || cond.WinRate != 0.6 {
		t.Errorf("summary fields wrong: %+v", cond)
	}
	if cond.WilsonLower != 0.44 || cond.WilsonUpper != 0.74 || cond.Confidence != 0.95 {
		t.Errorf("wilson fields wrong: %+v", cond)
	}
	if cond.CalibrationStatus != "eligible" {
		t.Errorf("calibration_status = %q, want eligible", cond.CalibrationStatus)
	}
	if cond.AvgForwardReturn != 0.012 || cond.NetCostRate != 0.00585 {
		t.Errorf("return fields wrong: %+v", cond)
	}
	if cond.UpdatedAt != "2026-08-27T12:00:00Z" {
		t.Errorf("updated_at = %q", cond.UpdatedAt)
	}
	early, late := winRateFixtureDates()
	if cond.DataStart != early || cond.DataEnd != late {
		t.Errorf("data range = %s..%s, want %s..%s (seeded outcome range)", cond.DataStart, cond.DataEnd, early, late)
	}
}

// TestHandleWinRate_BreakEvenSurfaced: the break-even cost rate persisted
// since migration 000028 must reach GET /api/stock/win_rate so the frontend
// card can render it (2026-10-13 penetration).
func TestHandleWinRate_BreakEvenSurfaced(t *testing.T) {
	db := openWinRateTestDB(t)
	summary := sampleWinRateSummary("2330", "stockpicker-price-volume-bottom-divergence", "120d")
	summary.BreakEvenCostRate = 0.0115
	seedWinRate(t, db, summary)

	rec, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate?symbol=2330")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if len(out.Conditions) != 1 {
		t.Fatalf("expected 1 condition, got %d", len(out.Conditions))
	}
	if got := out.Conditions[0].BreakEvenCostRate; got != 0.0115 {
		t.Errorf("break_even_cost_rate = %v, want 0.0115", got)
	}
}

// TestHandleWinRate_LegacyRowZeroBreakEven: rows aggregated before migration
// 000028 carry 0; the API must surface it as 0 (the frontend renders "—").
// 0 must NOT be silently turned into a negative/derived value.
func TestHandleWinRate_LegacyRowZeroBreakEven(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-foreign-3d-net-buy", "120d"))

	_, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate?symbol=2330")
	if len(out.Conditions) != 1 {
		t.Fatalf("expected 1 condition, got %d", len(out.Conditions))
	}
	if got := out.Conditions[0].BreakEvenCostRate; got != 0 {
		t.Errorf("break_even_cost_rate = %v, want 0 for a pre-000028 row", got)
	}
}

// TestHandleWinRate_MultipleConditions verifies all persisted stockpicker
// sources for a symbol are returned, ordered by source.
func TestHandleWinRate_MultipleConditions(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-foreign-3d-net-buy", "120d"))
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-momentum-20d-positive", "120d"))

	_, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate?symbol=2330")
	if !out.Found || len(out.Conditions) != 2 {
		t.Fatalf("expected 2 conditions, found=%v conditions=%d", out.Found, len(out.Conditions))
	}
	if out.Conditions[0].ConditionID != "foreign-3d-net-buy" || out.Conditions[1].ConditionID != "momentum-20d-positive" {
		t.Errorf("conditions not ordered by source: %+v", out.Conditions)
	}
}

// TestHandleWinRate_ConditionFilter verifies ?condition_id= restricts the
// response to that condition; an unknown condition id yields found=false.
func TestHandleWinRate_ConditionFilter(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-foreign-3d-net-buy", "120d"))
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-momentum-20d-positive", "120d"))

	_, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)},
		"/api/stock/win_rate?symbol=2330&condition_id=momentum-20d-positive")
	if !out.Found || len(out.Conditions) != 1 {
		t.Fatalf("expected 1 filtered condition, got %+v", out)
	}
	if out.Conditions[0].ConditionID != "momentum-20d-positive" {
		t.Errorf("condition_id = %q, want momentum-20d-positive", out.Conditions[0].ConditionID)
	}

	rec, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)},
		"/api/stock/win_rate?symbol=2330&condition_id=no-such-condition")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 (found=false), got %d", rec.Code)
	}
	if out.Found || len(out.Conditions) != 0 {
		t.Fatalf("unknown condition: found=%v conditions=%d, want false/0", out.Found, len(out.Conditions))
	}
	if !strings.Contains(out.Message, "no stockpicker win-rate data") {
		t.Errorf("message = %q, want no-data message", out.Message)
	}
}

// TestHandleWinRate_RollingWindow verifies the rolling_window query param
// selects the stored window (default 120d).
func TestHandleWinRate_RollingWindow(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-foreign-3d-net-buy", "60d"))

	// Explicit window finds the row.
	_, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)},
		"/api/stock/win_rate?symbol=2330&rolling_window=60d")
	if !out.Found || out.RollingWindow != "60d" {
		t.Fatalf("60d window not found: %+v", out)
	}

	// Default window (120d) has no row → found=false.
	rec, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate?symbol=2330")
	if rec.Code != http.StatusOK || out.Found {
		t.Fatalf("default window: code=%d found=%v, want 200/false", rec.Code, out.Found)
	}
	if out.RollingWindow != "120d" {
		t.Errorf("rolling_window default = %q, want 120d", out.RollingWindow)
	}
}

// TestHandleWinRate_NoData verifies 200 + found=false + message when the
// symbol has no stored data at all.
func TestHandleWinRate_NoData(t *testing.T) {
	db := openWinRateTestDB(t)
	rec, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate?symbol=9999")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 (found=false), got %d: %s", rec.Code, rec.Body.String())
	}
	if out.Found {
		t.Fatal("found = true, want false")
	}
	if !strings.Contains(out.Message, "9999") {
		t.Errorf("message should mention symbol: %q", out.Message)
	}
}

// TestHandleWinRate_RejectsEmptySymbol verifies 400 on missing symbol.
func TestHandleWinRate_RejectsEmptySymbol(t *testing.T) {
	db := openWinRateTestDB(t)
	rec, _ := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
	}
}

// TestHandleWinRate_NoProviderReturns503 verifies the fail-soft path when
// the store is not configured.
func TestHandleWinRate_NoProviderReturns503(t *testing.T) {
	rec, _ := getWinRate(t, Deps{}, "/api/stock/win_rate?symbol=2330")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d: %s", rec.Code, rec.Body.String())
	}
}

// TestHandleWinRate_SymbolSuffixStripped verifies .TW/.TWO suffixes are
// normalized to the bare ledger code (mirroring monthly_revenue).
func TestHandleWinRate_SymbolSuffixStripped(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-foreign-3d-net-buy", "120d"))

	_, out := getWinRate(t, Deps{WinRate: NewWinRateDBProviderForHandle(db)}, "/api/stock/win_rate?symbol=2330.TW")
	if !out.Found || out.Symbol != "2330" {
		t.Fatalf(".TW suffix not normalized: %+v", out)
	}
}

// TestHandleWinRate_ProviderErrorSurface verifies provider errors surface
// as 503 (via a fake that fails on Sources).
type failingWinRateProvider struct{}

func (f *failingWinRateProvider) Sources(context.Context, string, string) ([]string, error) {
	return nil, errFakeWinRate
}

func (f *failingWinRateProvider) LoadWinRate(context.Context, string, string, string) (stockpicker.StockWinRateSummary, bool, error) {
	return stockpicker.StockWinRateSummary{}, false, nil
}

func (f *failingWinRateProvider) OutcomeDateRange(context.Context, string, string) (string, string, bool) {
	return "", "", false
}

var errFakeWinRate = &testWinRateError{}

type testWinRateError struct{}

func (e *testWinRateError) Error() string { return "fake win-rate provider error" }

func TestHandleWinRate_ProviderErrorReturns503(t *testing.T) {
	rec, _ := getWinRate(t, Deps{WinRate: &failingWinRateProvider{}}, "/api/stock/win_rate?symbol=2330")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "fake win-rate provider error") {
		t.Errorf("503 body should surface provider error, got: %s", rec.Body.String())
	}
}

// TestOpenWinRateDB_ReadOnly verifies OpenWinRateDB forces mode=ro at the
// driver level: after opening, any write (INSERT) must fail. This promotes
// the read-only guarantee from a DSN convention to a regression-tested
// assertion (k3 review M7) — a future refactor that drops `?mode=ro` from
// the DSN breaks this test instead of silently allowing writes.
func TestOpenWinRateDB_ReadOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ledger.db")

	// Build a real file-backed ledger with the schema + one row so the
	// read-only handle has something to read and something to refuse.
	w, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open writable ledger: %v", err)
	}
	if err := ledger.InitSchema(w); err != nil {
		t.Fatalf("init schema: %v", err)
	}
	ctx := context.Background()
	if err := stockpicker.SaveWinRate(ctx, w, sampleWinRateSummary("2330", "stockpicker-foreign-3d-net-buy", "120d")); err != nil {
		t.Fatalf("seed SaveWinRate: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close writable ledger: %v", err)
	}

	ro, err := OpenWinRateDB(path)
	if err != nil {
		t.Fatalf("OpenWinRateDB: %v", err)
	}
	defer func() { _ = ro.Close() }()

	// Reads still work on the read-only handle.
	summary, found, err := stockpicker.LoadWinRate(ctx, ro, "2330", "stockpicker-foreign-3d-net-buy", "120d")
	if err != nil || !found {
		t.Fatalf("read-only LoadWinRate: found=%v err=%v", found, err)
	}
	if summary.Observations != 40 {
		t.Errorf("read-only LoadWinRate observations = %d, want 40", summary.Observations)
	}

	// Writes must fail at the driver level (mode=ro).
	if err := stockpicker.SaveWinRate(ctx, ro, sampleWinRateSummary("2317", "stockpicker-foreign-3d-net-buy", "120d")); err == nil {
		t.Fatal("INSERT on read-only handle succeeded; mode=ro is not enforced")
	}
}

// ─── condition_winrate handler tests (issue #1865) ─────────────────────────

// TestHandleConditionWinRate_HappyPath verifies the cross-symbol aggregate:
// two symbols × two outcomes each for the same source must roll up into one
// condition-level summary (observations=4, symbols=2).
func TestHandleConditionWinRate_HappyPath(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-momentum-20d-positive", "120d"))
	seedWinRate(t, db, sampleWinRateSummary("2454", "stockpicker-momentum-20d-positive", "120d"))

	mux := http.NewServeMux()
	RegisterRoutes(mux, Deps{ConditionWinRate: NewWinRateDBProviderForHandle(db)})
	req := httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate?condition_id=momentum-20d-positive", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var out ConditionWinRateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !out.Found {
		t.Fatalf("found=false: %+v", out)
	}
	if out.Observations != 4 || out.Symbols != 2 {
		t.Errorf("observations=%d symbols=%d, want 4/2", out.Observations, out.Symbols)
	}
	// seedWinRate outcomes: +0.01 (hit vs 0.00585 cost) and -0.02 (miss) per
	// symbol → 2 hits / 4 obs = 50%.
	if out.Hits != 2 || out.WinRate != 0.5 {
		t.Errorf("hits=%d win_rate=%v, want 2/0.5", out.Hits, out.WinRate)
	}
	if out.Direction != "buy" {
		t.Errorf("direction=%q, want buy", out.Direction)
	}
	if out.ConditionID != "momentum-20d-positive" || out.Window != "120d" {
		t.Errorf("identity fields: %+v", out)
	}
	early, late := winRateFixtureDates()
	if out.DataStart != early || out.DataEnd != late {
		t.Errorf("date range %s~%s, want %s~%s (seeded outcome range)", out.DataStart, out.DataEnd, early, late)
	}
}

// TestHandleConditionWinRate_AvoidDirection verifies the top-divergence
// condition carries direction=avoid so consumers cannot misread a low win
// rate as a bad condition (k3 review F1 semantics carried to the aggregate).
func TestHandleConditionWinRate_AvoidDirection(t *testing.T) {
	db := openWinRateTestDB(t)
	seedWinRate(t, db, sampleWinRateSummary("2330", "stockpicker-price-volume-top-divergence", "120d"))

	mux := http.NewServeMux()
	RegisterRoutes(mux, Deps{ConditionWinRate: NewWinRateDBProviderForHandle(db)})
	req := httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate?condition_id=price-volume-top-divergence", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var out ConditionWinRateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !out.Found || out.Direction != "avoid" {
		t.Fatalf("want found+avoid, got %+v", out)
	}
}

func TestHandleConditionWinRate_NotFound(t *testing.T) {
	db := openWinRateTestDB(t)
	mux := http.NewServeMux()
	RegisterRoutes(mux, Deps{ConditionWinRate: NewWinRateDBProviderForHandle(db)})
	req := httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate?condition_id=nonexistent", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var out ConditionWinRateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if out.Found {
		t.Fatalf("found=true for unknown condition: %+v", out)
	}
	if out.Message == "" {
		t.Error("expected explanatory message for found=false")
	}
}

func TestHandleConditionWinRate_MissingConditionID(t *testing.T) {
	mux := http.NewServeMux()
	RegisterRoutes(mux, Deps{ConditionWinRate: NewWinRateDBProviderForHandle(openWinRateTestDB(t))})
	req := httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", rec.Code)
	}
}

func TestHandleConditionWinRate_NoProvider(t *testing.T) {
	mux := http.NewServeMux()
	RegisterRoutes(mux, Deps{})
	req := httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate?condition_id=momentum-20d-positive", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", rec.Code)
	}
}

// TestHandleConditionWinRate_RegimeFilter (issue #1863): outcomes tagged
// with different trigger-date regimes must aggregate separately; the
// regime query param restricts the aggregate.
func TestHandleConditionWinRate_RegimeFilter(t *testing.T) {
	db := openWinRateTestDB(t)
	ctx := context.Background()
	// Trigger dates are relative to the run date, like winRateFixtureDates():
	// the aggregate only counts outcomes inside the request window (default
	// 120d), so hard-coded dates aged out of it on 2026-12-08 (the same class
	// of bug the fixture helper documents).
	now := time.Now()
	d1 := now.AddDate(0, 0, -60).Format("2006-01-02")
	d2 := now.AddDate(0, 0, -59).Format("2006-01-02")
	d3 := now.AddDate(0, 0, -30).Format("2006-01-02")
	d4 := now.AddDate(0, 0, -29).Format("2006-01-02")
	// 4 outcomes for the same source: 2 RISK_ON (wins), 2 RISK_OFF (losses).
	if err := stockpicker.RecordOutcomes(ctx, db, []stockpicker.SignalOutcome{
		{Symbol: "2330", TriggerDate: d1, Source: "stockpicker-momentum-20d-positive", ForwardReturn: 0.05, CostRate: 0.00585, Regime: "RISK_ON"},
		{Symbol: "2454", TriggerDate: d2, Source: "stockpicker-momentum-20d-positive", ForwardReturn: 0.05, CostRate: 0.00585, Regime: "RISK_ON"},
		{Symbol: "2330", TriggerDate: d3, Source: "stockpicker-momentum-20d-positive", ForwardReturn: -0.05, CostRate: 0.00585, Regime: "RISK_OFF"},
		{Symbol: "2454", TriggerDate: d4, Source: "stockpicker-momentum-20d-positive", ForwardReturn: -0.05, CostRate: 0.00585, Regime: "RISK_OFF"},
	}); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	RegisterRoutes(mux, Deps{ConditionWinRate: NewWinRateDBProviderForHandle(db)})

	// Unfiltered: 4 obs, 50% win rate.
	req := httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate?condition_id=momentum-20d-positive", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var all ConditionWinRateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &all); err != nil {
		t.Fatal(err)
	}
	if all.Observations != 4 || all.WinRate != 0.5 {
		t.Fatalf("unfiltered: obs=%d wr=%v, want 4/0.5", all.Observations, all.WinRate)
	}
	if all.Regime != "" {
		t.Errorf("unfiltered regime echo = %q, want empty", all.Regime)
	}

	// RISK_ON only: 2 obs, 100% win rate, regime echoed.
	req = httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate?condition_id=momentum-20d-positive&regime=RISK_ON", nil)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var on ConditionWinRateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &on); err != nil {
		t.Fatal(err)
	}
	if on.Observations != 2 || on.WinRate != 1.0 {
		t.Errorf("RISK_ON: obs=%d wr=%v, want 2/1.0", on.Observations, on.WinRate)
	}
	if on.Regime != "RISK_ON" {
		t.Errorf("regime echo = %q, want RISK_ON", on.Regime)
	}

	// RISK_OFF only: 2 obs, 0% win rate.
	req = httptest.NewRequest(http.MethodGet, "/api/stock/condition_winrate?condition_id=momentum-20d-positive&regime=RISK_OFF", nil)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var off ConditionWinRateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &off); err != nil {
		t.Fatal(err)
	}
	if off.Observations != 2 || off.WinRate != 0.0 {
		t.Errorf("RISK_OFF: obs=%d wr=%v, want 2/0.0", off.Observations, off.WinRate)
	}
}
