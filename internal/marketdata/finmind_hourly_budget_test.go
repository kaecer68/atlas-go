package marketdata

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

// TestFinMindLevelRestricted400IsThrottling — 2026-12-08 production incident.
//
// The upstream answered HTTP 400 with
//
//	{"msg":"Your level is register. Please update your user level.","status":400}
//
// for EVERY dataset for ~20 minutes and then answered 200 again, while
// GET /v2/user_info reported level=Free and user_count=95 of 600.
//
// Classifying that 400 as a generic failure did two harmful things:
//  1. it tripped the client breaker, so the finmind channel stayed
//     "circuit breaker open" long after the upstream recovered;
//  2. every probe kept retrying (the margin provider polls every 5 minutes).
//
// The verdict must therefore be a throttling/plan condition: no breaker
// failure, typed error, and no day latch.
func TestFinMindLevelRestricted400IsThrottling(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"msg":"Your level is register. Please update your user level.","status":400}`))
	}))
	defer srv.Close()

	c := NewFinMindClient("test-key")
	c.SetBaseURL(srv.URL)
	c.SetRateLimiter(rateInf())

	_, err := c.FetchDatasetRaw(context.Background(), "TaiwanStockPrice", "2330", "2026-12-01", "2026-12-01")
	if err == nil {
		t.Fatal("expected an error for the level-restricted response")
	}
	if !errors.Is(err, ErrLevelRestricted) {
		t.Errorf("expected ErrLevelRestricted, got: %v", err)
	}
	// Existing consumers keep working: a budget/plan condition is still a
	// "no fresh data" condition for cache fallback and warn mapping.
	if !errors.Is(err, ErrQuotaExhausted) {
		t.Errorf("ErrLevelRestricted must stay inside ErrQuotaExhausted, got: %v", err)
	}
	// The breaker must NOT open on a throttling verdict: that is what kept
	// the channel dead after the upstream recovered.
	if info := c.BreakerInfo(); info.State != "closed" {
		t.Errorf("breaker state = %q, want closed (throttling must not trip it)", info.State)
	}
}

// TestSharedHourlyQuotaBudgetIsAccountLevel — the hourly ceiling must be
// shared across processes, not per process.
//
// FinMind's free tier allows 600 requests per HOUR for the whole ACCOUNT
// (official llms.txt). The in-process rate.Limiter cannot see the other
// containers, so the account-level ceiling is enforced through the shared
// quota state file — two trackers over the same state dir must share one
// budget.
func TestSharedHourlyQuotaBudgetIsAccountLevel(t *testing.T) {
	dir := t.TempDir()
	// A real tracker writes its state file into dir.
	a := NewDailyQuotaTracker("finmind-hourly-test", filepath.Join(dir, "state"), 1000)
	a.SetHourlyLimit(3)
	b := NewDailyQuotaTracker("finmind-hourly-test", filepath.Join(dir, "state"), 1000)
	b.SetHourlyLimit(3)

	if !a.AllowCall() {
		t.Fatal("first call must be allowed")
	}
	if !a.AllowCall() {
		t.Fatal("second call must be allowed")
	}
	// A DIFFERENT tracker (i.e. another process) sees the shared budget.
	if !b.AllowCall() {
		t.Fatal("third call (other process) must be allowed")
	}
	if b.AllowCall() {
		t.Fatal("fourth call must be refused: the shared hourly ceiling is 3")
	}
	if got := b.HourlyRemaining(); got != 0 {
		t.Errorf("HourlyRemaining = %d, want 0 after the ceiling is spent", got)
	}
}
