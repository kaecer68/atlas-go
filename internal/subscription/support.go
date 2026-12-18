package subscription

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/kaecer68/atlas-go/internal/config"
)

var supportUUIDRe = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func b64urlJSON(v any) string {
	b, _ := json.Marshal(v)
	return base64.RawURLEncoding.EncodeToString(b)
}

func signSupportJWT(payload map[string]any, secret string) string {
	head := b64urlJSON(map[string]string{"alg": "HS256", "typ": "JWT"})
	body := b64urlJSON(payload)
	input := head + "." + body
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(input))
	return input + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// RegisterSupportRoutes registers the same-origin context endpoint and the
// HMAC-signed read-only support tools (health and member status).
func (h *Handler) RegisterSupportRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/support/context", h.handleSupportContext)
	mux.HandleFunc("GET /internal/support/v1/health", h.handleSupportHealth)
	mux.HandleFunc("GET /internal/support/v1/users/{userId}/status", h.handleSupportUserStatus)
}

func (h *Handler) handleSupportContext(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store, private")
	token := ExtractToken(r)
	if token == "" {
		writeJSON(w, http.StatusOK, map[string]any{"token": nil})
		return
	}
	claims, err := h.jwt.Verify(token)
	if err != nil || claims == nil {
		writeJSON(w, http.StatusOK, map[string]any{"token": nil})
		return
	}
	sub := claims.Sub
	if sub == "" && claims.UserID != 0 {
		sub = strconv.FormatInt(claims.UserID, 10)
	}
	if sub == "" {
		writeJSON(w, http.StatusOK, map[string]any{"token": nil})
		return
	}
	secret := config.GetSecret("SUPPORT_JWT_SECRET")
	if secret == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "support_context_not_configured"})
		return
	}
	now := time.Now().Unix()
	jwt := signSupportJWT(map[string]any{
		"iss":    "https://atlas.goluck.uk",
		"aud":    "support-hub",
		"app_id": "atlas",
		"sub":    sub,
		"email":  claims.Email,
		"plan":   claims.Tier,
		"iat":    now,
		"exp":    now + 300,
	}, secret)
	writeJSON(w, http.StatusOK, map[string]any{"token": jwt})
}

func verifySupportHMAC(secret, method, pathWithQuery string, headers http.Header) bool {
	ts := headers.Get("X-Support-Timestamp")
	rid := headers.Get("X-Support-Request-Id")
	sig := headers.Get("X-Support-Signature")
	if ts == "" || rid == "" || !strings.HasPrefix(sig, "v1=") {
		return false
	}
	tsNum, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || tsNum < 1e8 || tsNum > 1e13 {
		return false
	}
	if d := time.Now().Unix() - tsNum; d > 300 || d < -300 {
		return false
	}
	if len(rid) != 36 || strings.Count(rid, "-") != 4 {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(ts + "." + method + "." + pathWithQuery + "."))
	expected := hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(strings.ToLower(strings.TrimPrefix(sig, "v1="))), []byte(expected))
}

func (h *Handler) handleSupportHealth(w http.ResponseWriter, r *http.Request) {
	secret := config.GetSecret("SUPPORT_HMAC_SECRET")
	if secret == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "not_configured"})
		return
	}
	if !verifySupportHMAC(secret, r.Method, r.URL.RequestURI(), r.Header) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "data": map[string]any{"status": "ok", "app": "atlas"}})
}

func (h *Handler) handleSupportUserStatus(w http.ResponseWriter, r *http.Request) {
	secret := config.GetSecret("SUPPORT_HMAC_SECRET")
	if secret == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "not_configured"})
		return
	}
	if !verifySupportHMAC(secret, r.Method, r.URL.RequestURI(), r.Header) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}
	base := strings.TrimRight(h.goMemberAPIBaseURL, "/")
	internalKey := config.GetSecret("GO_MEMBER_INTERNAL_KEY")
	if base == "" || internalKey == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "not_configured"})
		return
	}
	userID := r.PathValue("userId")
	if !supportUUIDRe.MatchString(userID) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid_user_id"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	upstreamURL := fmt.Sprintf("%s/api/v1/internal/support/users/%s/status", base, url.PathEscape(userID))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, upstreamURL, nil) // #nosec G704 -- base URL is operator-configured; userID is UUID-validated and path-escaped
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": "upstream_request_failed"})
		return
	}
	req.Header.Set("X-Internal-Key", internalKey)
	req.Header.Set("Accept", "application/json")
	resp, err := (&http.Client{Timeout: 2 * time.Second}).Do(req) // #nosec G704 -- base URL is operator-configured; userID is UUID-validated and path-escaped
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": "upstream_unreachable"})
		return
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNotFound {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not_found"})
		return
	}
	if resp.StatusCode != http.StatusOK {
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": fmt.Sprintf("upstream_http_%d", resp.StatusCode)})
		return
	}
	var body struct {
		OK    bool           `json:"ok"`
		Data  map[string]any `json:"data"`
		Error string         `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || !body.OK {
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": "invalid_upstream_response"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "data": body.Data})
}
