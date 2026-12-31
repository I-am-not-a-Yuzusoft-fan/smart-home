package api

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPersonalButlerModel(t *testing.T) {
	dir := t.TempDir()
	srv, _, _, cookie, _ := newButlerTestServer(t)
	srv.models.dir = dir
	router := srv.Router()
	request := func(method, body string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, "/api/butler/model", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Requested-With", "fetch")
		r.AddCookie(cookie)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, r)
		if rec.Code != want || strings.Contains(rec.Body.String(), "test-secret-key") {
			t.Fatalf("%s: unexpected status %d or key leaked", method, rec.Code)
		}
		return rec.Body.String()
	}
	request("PUT", `{"model":"deepseek-flash"}`, 400)
	request("PUT", `{"model":"bad","apiKey":"test-secret-key"}`, 400)
	checkVision := func(want bool) {
		t.Helper()
		var got struct {
			Model     string
			Vision    bool
			Providers []struct {
				Provider     string
				Vision       bool
				VisionModels []string
			}
		}
		if json.Unmarshal([]byte(request("GET", "", 200)), &got) != nil || got.Vision != want {
			t.Fatal("wrong active model vision capability")
		}
		for _, p := range got.Providers {
			if p.Provider == "deepseek" && p.Vision == want && strings.Join(p.VisionModels, ",") == "deepseek-flash" {
				return
			}
		}
		t.Fatal("missing per-version vision metadata")
	}
	request("PUT", `{"model":"deepseek-flash","apiKey":"test-secret-key"}`, 200)
	checkVision(true)
	files, _ := os.ReadDir(dir)
	if len(files) != 1 {
		t.Fatal("expected one personal file")
	}
	path := filepath.Join(dir, files[0].Name())
	data, err := os.ReadFile(path)
	if err != nil || (runtime.GOOS == "windows" && strings.Contains(string(data), "test-secret-key")) {
		t.Fatal("credential storage failed")
	}
	originalRouter, originalCookie := router, cookie
	other, _, _, otherCookie, _ := newButlerTestServer(t)
	other.models.dir = dir
	router, cookie = other.Router(), otherCookie
	if !strings.Contains(request("GET", "", 200), `"personal":false`) {
		t.Fatal("another account saw personal settings")
	}
	request("PUT", `{"model":"deepseek-flash"}`, 400)
	request("DELETE", "", 200)
	router, cookie = originalRouter, originalCookie
	reopened := modelSettings{dir: dir}
	cfg, err := reopened.read(path)
	if err != nil || cfg.APIKey != "test-secret-key" || cfg.Model != "deepseek-flash" {
		t.Fatal("reload failed")
	}
	if !strings.Contains(request("GET", "", 200), `"personal":true`) {
		t.Fatal("missing model")
	}
	request("PUT", `{"model":"deepseek-v4-pro"}`, 200)
	checkVision(false)
	cfg, err = reopened.read(path)
	if err != nil || cfg.APIKey != "test-secret-key" || cfg.Model != "deepseek-v4-pro" {
		t.Fatal("update failed")
	}
	for i, model := range []string{"gpt-4.1-mini", "gemini-3.1-flash-lite", "deepseek-flash"} {
		provider := []string{"openai", "gemini", "deepseek"}[i]
		if i < 2 {
			request("PUT", `{"model":"`+model+`"}`, 400)
		} else {
			request("PUT", `{"model":"`+model+`"}`, 200)
		}
		got := request("PUT", `{"model":"`+model+`","apiKey":"test-secret-key-`+provider+`"}`, 200)
		if model != "deepseek-flash" {
			if prev, err := reopened.read(path); err != nil || prev == nil || prev.APIKey != "test-secret-key" {
				t.Fatal("a legacy revision could pick up another provider's credential")
			}
		}
		if !strings.Contains(got, `"model":"`+model+`"`) || !strings.Contains(got, `"provider":"`+provider+`"`) {
			t.Fatalf("missing shared provider or model for %s", model)
		}
	}
	var status struct {
		Providers []struct {
			Personal bool
			Provider string
		}
	}
	if json.Unmarshal([]byte(request("GET", "", 200)), &status) != nil || len(status.Providers) != 3 {
		t.Fatal("missing provider catalog")
	}
	for _, option := range status.Providers {
		if !option.Personal {
			t.Fatal("missing saved provider", option.Provider)
		}
	}
	for _, p := range []string{"bogus", "openai"} {
		r := httptest.NewRequest("DELETE", "/api/butler/model?provider="+p, nil)
		r.Header.Set("X-Requested-With", "fetch")
		r.AddCookie(cookie)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, r)
		if p == "bogus" && rec.Code != 400 || p == "openai" && rec.Code != 200 {
			t.Fatal("unexpected delete", rec.Code, rec.Body.String())
		}
	}
	if json.Unmarshal([]byte(request("GET", "", 200)), &status) != nil {
		t.Fatal("catalog invalid")
	}
	for _, option := range status.Providers {
		if option.Personal == (option.Provider == "openai") {
			t.Fatal("cross-provider delete")
		}
	}
	request("PUT", `{"model":"gpt-4.1"}`, 400)
	request("PUT", `{"model":"gemini-3.5-flash-lite"}`, 200)
	if !strings.Contains(request("DELETE", "", 200), `"personal":false`) {
		t.Fatal("failed to clear")
	}
	request("DELETE", "", 200)
	request("PUT", `{"model":"deepseek-flash"}`, 400)
}
