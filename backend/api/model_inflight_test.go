package api_test

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/google/uuid"
)

// A second browser changes the selected billing source while the first
// browser is waiting. A local storage event cannot invalidate that tab.
type changedModelStore struct {
	api.RuntimeSecretStore
	changed atomic.Bool
}

func (s *changedModelStore) TouchUserActivity(context.Context, uuid.UUID) error { return nil }
func (s *changedModelStore) Get(_ context.Context, _, key string) ([]byte, bool, error) {
	if s.changed.Load() && strings.HasSuffix(key, ".key-openai") {
		return []byte(`{"Model":"gpt-4.1-mini","APIKey":"synthetic-placeholder","Revision":"changed"}`), true, nil
	}
	return nil, false, nil
}

func TestChangedModelDropsInflightReply(t *testing.T) {
	for _, tc := range []struct{ path, body, answer string }{
		{"/api/butler/parse", `{"direct":true,"utterance":"继续","allowExternalLLM":true,"expectedProvider":"openai","expectedModel":"gpt-4.1-mini","expectedPersonal":false}`, "OUTDATED"},
		{infer, `{"consent":true,"dialogue":true,"mode":"dot","prompt":"接着聊","provider":"openai","model":"gpt-4.1-mini","personal":false}`, `{"tool":"reply","text":"OUTDATED"}`},
	} {
		t.Run(tc.path, func(t *testing.T) {
			a := agentSetup(t, "latest")
			store := new(changedModelStore)
			a.withModel(t, func(string) string {
				store.changed.Store(true)
				return tc.answer
			})
			a.server.SetRuntimeSecrets(store)
			a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
			r := a.request("POST", tc.path, tc.body)
			if !store.changed.Load() || r.Code != 409 || strings.Contains(r.Body.String(), "OUTDATED") {
				t.Fatalf("provider completed=%t, status=%d, stale result=%t", store.changed.Load(), r.Code, strings.Contains(r.Body.String(), "OUTDATED"))
			}
		})
	}
}
