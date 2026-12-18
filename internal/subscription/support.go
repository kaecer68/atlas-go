package subscription

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/kaecer68/atlas-go/internal/config"
)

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
// HMAC-signed read-only support health endpoint.
func (h *Handler) RegisterSupportRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/support/context", h.handleSupportContext)
	mux.HandleFunc("GET /internal/support/v1/health", h.handleSupportHealth)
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
