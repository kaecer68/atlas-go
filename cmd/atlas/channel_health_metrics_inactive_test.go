package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kaecer68/atlas-go/internal/apigateway"
	"github.com/kaecer68/atlas-go/internal/monitoring"
)

// TestExportChannelHealthMetrics_InactiveChannelNoOverage — 2026-12-08.
// 刻意停用（inactive）的通道沒有陳舊語意 ⇒ overage 必須輸出 0，否則
// ChannelDataStale 永久 firing（生產：tej 自 #1758 起 inactive，卻每 4h 送達）。
// 對照組 fugle（ok 且同樣老）必須照舊 > 0，證明不是全體靜默。
func TestExportChannelHealthMetrics_InactiveChannelNoOverage(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "data", "state")
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 8, 6, 30, 0, 0, time.UTC)
	old := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC).Format(time.RFC3339)
	wrapper := struct {
		Channels map[string]*apigateway.ChannelHealthRecord `json:"channels"`
	}{
		Channels: map[string]*apigateway.ChannelHealthRecord{
			"tej":   {Status: apigateway.StatusInactive, LastDataAt: old, LastFetchAt: old},
			"fugle": {Status: apigateway.StatusOK, LastDataAt: old, LastFetchAt: old},
		},
	}
	data, err := json.MarshalIndent(wrapper, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "channel_health.json"), data, 0o644); err != nil {
		t.Fatal(err)
	}

	collector := monitoring.NewMetricsCollector()
	if err := exportChannelHealthMetrics(dir, collector, now, nil); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	monitoring.PrometheusHandler(collector).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := rec.Body.String()

	if !strings.Contains(body, `atlas_channel_staleness_overage_seconds{channel="tej"} 0`) {
		t.Errorf("tej overage must be 0 (inactive); metrics:\n%s", grepLines(body, "tej"))
	}
	if strings.Contains(body, `atlas_channel_staleness_overage_seconds{channel="fugle"} 0`) {
		t.Error("control channel fugle must keep overage > 0 (not blanket silencing)")
	}
	if !strings.Contains(body, `atlas_channel_health_status{channel="tej"} 3`) {
		t.Errorf("tej status gauge must stay 3 (dashboard badge); got:\n%s", grepLines(body, "tej"))
	}
}

func grepLines(body, substr string) string {
	var out []string
	for _, l := range strings.Split(body, "\n") {
		if strings.Contains(l, substr) {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}
