package api

import (
	"context"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"
)

type memRuntimeSecretStore struct {
	mu      sync.Mutex
	epoch   string
	ttl     time.Duration
	entries map[string]memSecretEntry
}

type memSecretEntry struct {
	owner      *uuid.UUID
	epoch      string
	value      []byte
	lastActive time.Time
}

func (m *memRuntimeSecretStore) key(ns, k string) string { return ns + ":" + k }

func (m *memRuntimeSecretStore) Get(_ context.Context, ns, k string) ([]byte, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.entries[m.key(ns, k)]
	if !ok || e.epoch != m.epoch || time.Since(e.lastActive) > m.ttl {
		return nil, false, nil
	}
	return append([]byte(nil), e.value...), true, nil
}

func (m *memRuntimeSecretStore) Put(_ context.Context, ns, k string, owner *uuid.UUID, val []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.entries == nil {
		m.entries = make(map[string]memSecretEntry)
	}
	m.entries[m.key(ns, k)] = memSecretEntry{
		owner:      owner,
		epoch:      m.epoch,
		value:      append([]byte(nil), val...),
		lastActive: time.Now(),
	}
	return nil
}

func (m *memRuntimeSecretStore) Delete(_ context.Context, ns, k string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.entries, m.key(ns, k))
	return nil
}

func (m *memRuntimeSecretStore) TouchUserActivity(_ context.Context, userID uuid.UUID) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for k, e := range m.entries {
		if e.epoch == m.epoch && e.owner != nil && *e.owner == userID {
			e.lastActive = now
			m.entries[k] = e
		}
	}
	return nil
}

func TestButlerModelPersistsAcrossRestartAndExpiresOn7dOrRedeploy(t *testing.T) {
	store := &memRuntimeSecretStore{epoch: "rev-1", ttl: 7 * 24 * time.Hour}
	userID := uuid.New()
	acct := Account{ID: openapi_types.UUID(userID), Username: "zhang", Role: "admin"}

	srv1 := New(nil, nil, nil, nil, nil, NewSessionCodec("secret", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv1.SetRuntimeSecrets(store)

	// 保存个人 API 配置
	saveReq := httptest.NewRequest(http.MethodPut, "/api/butler/model", strings.NewReader(`{"model":"deepseek-flash","apiKey":"sk-persist-999"}`))
	saveReq = saveReq.WithContext(context.WithValue(saveReq.Context(), accountKey{}, acct))
	rec := httptest.NewRecorder()
	srv1.SaveButlerModel(rec, saveReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"personal":true`) {
		t.Fatalf("SaveButlerModel failed: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// 模拟同一部署版本冷启动后的全新 Server 实例（无本地 .cache 文件）
	srv2 := New(nil, nil, nil, nil, nil, NewSessionCodec("secret", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv2.SetRuntimeSecrets(store)
	getReq := httptest.NewRequest(http.MethodGet, "/api/butler/model", nil)
	getReq = getReq.WithContext(context.WithValue(getReq.Context(), accountKey{}, acct))
	client, personal, err := srv2.modelFor(getReq)
	if err != nil || !personal || !client.Configured() {
		t.Fatalf("expected persisted API config after cold start, got personal=%v configured=%v err=%v", personal, client.Configured(), err)
	}

	// 模拟 8 天未登录 -> 自动过期
	store.mu.Lock()
	for k, e := range store.entries {
		e.lastActive = time.Now().Add(-8 * 24 * time.Hour)
		store.entries[k] = e
	}
	store.mu.Unlock()
	_, personalExpired, err := srv2.modelFor(getReq)
	if err != nil || personalExpired {
		t.Fatalf("expected expired config after 8 days idle, got personal=%v err=%v", personalExpired, err)
	}

	// 恢复活跃时间，模拟服务器重新部署（epoch 变更 rev-1 -> rev-2）-> 自动失效
	store.mu.Lock()
	for k, e := range store.entries {
		e.lastActive = time.Now()
		store.entries[k] = e
	}
	store.epoch = "rev-2"
	store.mu.Unlock()
	_, personalRedeploy, err := srv2.modelFor(getReq)
	if err != nil || personalRedeploy {
		t.Fatalf("expected invalidated config after redeploy, got personal=%v err=%v", personalRedeploy, err)
	}
}
func TestProviderKeyNotReadableByBlueRevision(t *testing.T) {
	secrets := &memRuntimeSecretStore{epoch: "one", ttl: time.Hour}
	acct := Account{ID: uuid.New(), Role: "admin"}
	server := New(nil, nil, nil, nil, nil, NewSessionCodec("fixture", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	server.SetRuntimeSecrets(secrets)
	r := httptest.NewRequest("GET", "/api/butler/model", nil)
	r = r.WithContext(context.WithValue(r.Context(), accountKey{}, acct))
	for _, model := range []string{"deepseek-flash", "gpt-4.1-mini", "gemini-3.1-flash-lite", "deepseek-v4-pro"} {
		if err := server.savePersonalModel(r, personalModel{Model: model, APIKey: "fixture-" + model}); err != nil {
			t.Fatal(err)
		}
		legacy, err := server.readModelSlot(r, "")
		if err != nil || legacy == nil || !strings.HasPrefix(legacy.APIKey, "fixture-deepseek-") {
			t.Fatal("legacy secret mismatch", model)
		}
		current, err := server.readProvider(r, policy.ModelProvider(model))
		if err != nil || current == nil || current.Model != model || current.APIKey != "fixture-"+model {
			t.Fatal("provider lost", model)
		}
	}
	if err := server.clearPersonalModel(r); err != nil || len(secrets.entries) > 0 {
		t.Fatal("unexpected remaining credentials")
	}
}
