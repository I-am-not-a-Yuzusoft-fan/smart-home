package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const dotWakePath = "/api/internal/dot/wake"

// The optional cloud wake-up is a separate machine principal. It can only
// request the normal due-job scan. It accepts no action, time, item or owner.
// Every other path continues through the full browser authentication chain.
func (s *Server) dotWakeEndpoint(next http.Handler) http.Handler {
	key, err := hex.DecodeString(os.Getenv("DOT_WAKE_SECRET"))
	if err != nil || len(key) != 32 || s.options.Demo || s.options.Channel != "latest" || s.options.Group == "" {
		return next
	}
	type signedDelivery struct{ activation, minute int64 }
	run := s.guardDeployment(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		delivery := r.Context().Value(signedDelivery{}).(signedDelivery)
		current, _ := r.Context().Value(activationKey{}).(int64)
		if current != delivery.activation {
			w.WriteHeader(http.StatusConflict)
			return
		}
		// Keep this request open while a cold-start scan holds the same mutex.
		// Request-based CPU can be suspended immediately after the response.
		ctx, cancel := context.WithTimeout(r.Context(), 24*time.Second)
		defer cancel()
		s.dotRunMu.Lock()
		defer s.dotRunMu.Unlock()
		if s.wakeMinute == delivery.minute && s.wakeActivation == current {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if time.Now().Unix()/60 != delivery.minute || ctx.Err() != nil || !s.Active(ctx) || s.runDotSchedules(ctx) != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		s.wakeMinute, s.wakeActivation = delivery.minute, current
		w.WriteHeader(http.StatusNoContent)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != dotWakePath {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		fail := func() { w.WriteHeader(http.StatusForbidden) }
		if r.Method != "POST" || r.URL.RawQuery != "" || r.Header.Get("Origin") != "" || r.Header.Get("Cookie") != "" ||
			r.Header.Get(CSRFHeaderName) != CSRFHeaderValue || len(r.Header.Values("X-Dot-Wake")) != 1 {
			fail()
			return
		}
		stamp, sig, ok := strings.Cut(r.Header.Get("X-Dot-Wake"), ".")
		activation, parseErr := strconv.ParseInt(stamp, 10, 64)
		if !ok || parseErr != nil || activation <= 0 || len(sig) != sha256.Size*2 {
			fail()
			return
		}
		minute := time.Now().Unix() / 60
		mac := hmac.New(sha256.New, key)
		fmt.Fprintf(mac, "dot-wake-v1|%s|%d|%d", s.options.Group, activation, minute)
		got, err := hex.DecodeString(sig)
		if err != nil || !hmac.Equal(got, mac.Sum(nil)) {
			fail()
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16))
		if err != nil || strings.TrimSpace(string(body)) != "{}" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		ctx := context.WithValue(r.Context(), signedDelivery{}, signedDelivery{activation, minute})
		run.ServeHTTP(w, r.WithContext(ctx))
	})
}
