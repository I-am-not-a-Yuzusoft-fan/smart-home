package api_test

import (
	"net/http"
	"strings"
	"testing"
)

// attrs 是自由 JSONB，但任何层都不允许把凭据写进库；创建与更新都在写库前拒绝。
func TestItemAttrsRejectCredentials(t *testing.T) {
	h := newTestServer(t)
	admin := loginAs(t, h, "zhang")

	createBody := `{
	  "typeKey":"sofa","name":"凭据测试沙发","x":10,"y":10,
	  "attrs":{"binding":{"token":"super-secret-token","ip":"192.168.1.9"}}
	}`
	created := do(t, h, http.MethodPost, "/api/items", createBody, admin)
	if created.Code != http.StatusBadRequest || errorCode(t, created) != "VALIDATION_FAILED" {
		t.Fatalf("带 token 的创建应 400 VALIDATION_FAILED，实际 %d：%s", created.Code, created.Body.String())
	}
	if strings.Contains(created.Body.String(), "super-secret-token") {
		t.Fatalf("错误响应不能回显凭据：%s", created.Body.String())
	}

	item := createItem(t, h, admin, `{"typeKey":"sofa","name":"凭据测试沙发2","x":20,"y":20}`)
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	updated := do(t, h, http.MethodPatch, "/api/items/"+item.ID,
		`{"attrs":{"notes":[{"accessToken":"super-secret-token"}]}}`, admin)
	if updated.Code != http.StatusBadRequest || errorCode(t, updated) != "VALIDATION_FAILED" {
		t.Fatalf("带 accessToken 的更新应 400 VALIDATION_FAILED，实际 %d：%s", updated.Code, updated.Body.String())
	}
	if strings.Contains(updated.Body.String(), "super-secret-token") {
		t.Fatalf("错误响应不能回显凭据：%s", updated.Body.String())
	}
}
