package api

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStaticSPAServingAndAPIAuthPreserved(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>spa-root</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "assets", "app.js"), []byte("console.log('ok')"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := New(nil, nil, nil, nil, nil, NewSessionCodec("test-secret", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv.SetStaticDir(dir)
	h := srv.Router()

	// SPA 首页无需登录 Cookie
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "spa-root") {
		t.Fatalf("GET / expected 200 spa-root, got %d %q", rec.Code, rec.Body.String())
	}

	// 客户端路由回退到 index.html
	req = httptest.NewRequest(http.MethodGet, "/butler/settings", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "spa-root") {
		t.Fatalf("GET /butler/settings expected 200 spa-root, got %d %q", rec.Code, rec.Body.String())
	}

	// 静态资源直出
	req = httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "console.log") {
		t.Fatalf("GET /assets/app.js expected 200 js, got %d %q", rec.Code, rec.Body.String())
	}

	// /api/* 依然受 requireSession 保护
	req = httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET /api/auth/me expected 401, got %d", rec.Code)
	}
}
