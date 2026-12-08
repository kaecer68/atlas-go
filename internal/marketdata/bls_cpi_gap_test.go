package marketdata

import (
	"context"
	"net/http"
	"testing"
)

// TestBLSCPIProvider_FallsBackToNewestComparableMonth — 2026-12-08 生產事故。
//
// 實際 BLS 回應：2025-10 的 value 是 "-"（該月未收錄），所以最新月 2026-10
// 找不到同月去年值。修前 ⇒ 整個 us_cpi 通道 error（ChannelHealthStatusError
// 自 2026-11-22 起每 4h 送 Telegram）。修後 ⇒ 退回最新「有同月可比」的月份
// （2026-09 vs 2025-09），YoY 與 MoM 必須指向同一個月。
func TestBLSCPIProvider_FallsBackToNewestComparableMonth(t *testing.T) {
	entries := `[
		{"year":"2026","period":"M10","value":"340.0"},
		{"year":"2026","period":"M09","value":"330.0"},
		{"year":"2026","period":"M08","value":"320.0"},
		{"year":"2025","period":"M10","value":"-"},
		{"year":"2025","period":"M09","value":"300.0"},
		{"year":"2025","period":"M08","value":"310.0"}
	]`
	srv := blsStubServer(t, "REQUEST_SUCCEEDED", entries, http.StatusOK)
	defer srv.Close()

	snap, err := newStubCPIProvider(t, srv).FetchSnapshot(context.Background())
	if err != nil {
		t.Fatalf("gap month must not fail the channel: %v", err)
	}
	// YoY = 330/300 - 1 = +10%（2026-09 vs 2025-09，不是 2026-10）
	if got := snap.CPIYoY.Value; got < 9.99 || got > 10.01 {
		t.Errorf("YoY = %v, want 10 (reference month 2026-09)", got)
	}
	// MoM = 330/320 - 1 = +3.125%（與 YoY 同一個參考月）
	if got := snap.CPIYoY.ChangePct; got < 3.12 || got > 3.13 {
		t.Errorf("MoM = %v, want 3.125 (same reference month as YoY)", got)
	}
	if snap.CPIYoY.Symbol != "CUUR0000SA0" {
		t.Errorf("Symbol = %q", snap.CPIYoY.Symbol)
	}
}
