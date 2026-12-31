package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

type llmRoundTripFunc func(*http.Request) (*http.Response, error)

func (f llmRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestButlerContextHasNoCrossUserOrCrossConversationState(t *testing.T) {
	store := newButlerSessionStore()
	user, otherUser := uuid.New(), uuid.New()
	for i := range 8 {
		store.updateContext(user, "chat-a", policy.SessionContext{LastItemID: fmt.Sprint(i)})
	}
	if got := store.get(user, "chat-a"); got.LastItemID != "7" {
		t.Fatal("lost last item", got)
	}
	if got := store.get(user, "chat-b"); got != (policy.SessionContext{}) {
		t.Fatal("conversation leaked", got)
	}
	if got := store.get(otherUser, "chat-a"); got != (policy.SessionContext{}) {
		t.Fatal("user context leaked", got)
	}
	store.contextUpdated[butlerSessionKey(user, "chat-a")] = time.Now().Add(-butlerSessionTTL)
	if got := store.get(user, "chat-a"); got != (policy.SessionContext{}) {
		t.Fatal("expired context", got)
	}

	// Verify cross-user takeDeletion does NOT burn the owner's token.
	tok := store.stageDeletion(pendingDeletion{
		userID:  user,
		itemIDs: []uuid.UUID{uuid.New()},
		target:  "客厅灯",
		expires: time.Now().Add(time.Minute),
	})
	if _, ok := store.takeDeletion(tok, otherUser); ok {
		t.Fatal("otherUser must not consume owner's delete token")
	}
	if op, ok := store.takeDeletion(tok, user); !ok || op.target != "客厅灯" {
		t.Fatalf("owner's delete token must remain intact after rejected cross-user attempt, got ok=%v op=%+v", ok, op)
	}
}

type fakeButlerAccounts struct {
	acct Account
}

func (f *fakeButlerAccounts) AccountByUsername(_ context.Context, username Username) (Account, error) {
	if username == f.acct.Username {
		return f.acct, nil
	}
	return Account{}, ErrAccountNotFound
}

func (f *fakeButlerAccounts) AccountByID(_ context.Context, id openapi_types.UUID) (Account, error) {
	if id == f.acct.ID {
		return f.acct, nil
	}
	return Account{}, ErrAccountNotFound
}

type fakeButlerPlanStore struct {
	PlanStore
	rooms []RoomName
}

func (f *fakeButlerPlanStore) LoadRoomNames(_ context.Context) ([]RoomName, error) {
	return f.rooms, nil
}

type fakeButlerStore struct {
	logs      []itemstore.ButlerCommandRow
	dismissed map[string]bool
}

func (f *fakeButlerStore) ListRecentOkCommands(_ context.Context, _ int) ([]itemstore.ButlerCommandRow, error) {
	return f.logs, nil
}

func (f *fakeButlerStore) ListDismissedSuggestions(_ context.Context, _ uuid.UUID) (map[string]bool, error) {
	if f.dismissed == nil {
		return map[string]bool{}, nil
	}
	return f.dismissed, nil
}

func (f *fakeButlerStore) DismissSuggestion(_ context.Context, _ uuid.UUID, key string) error {
	if f.dismissed == nil {
		f.dismissed = make(map[string]bool)
	}
	f.dismissed[key] = true
	return nil
}

type fakeButlerCommandHandler struct {
	handled []control.Command
}

func (f *fakeButlerCommandHandler) Handle(_ context.Context, cmd control.Command) (control.CommandResult, error) {
	f.handled = append(f.handled, cmd)
	return control.CommandResult{
		RequestID: cmd.RequestID,
		Status:    "ok",
		Value:     cmd.Value,
	}, nil
}
func (f *fakeButlerCommandHandler) ListLogs(context.Context, int32) ([]storegen.ListCommandLogsRow, error) {
	return nil, nil
}
func (f *fakeButlerCommandHandler) ListStates(context.Context, uuid.UUID) ([]storegen.CapabilityState, error) {
	return nil, nil
}
func (f *fakeButlerCommandHandler) ListAllStates(context.Context) ([]storegen.CapabilityState, error) {
	return nil, nil
}
func (f *fakeButlerCommandHandler) ListHistory(context.Context, uuid.UUID, *string, int32) ([]storegen.StateHistory, error) {
	return nil, nil
}
func (f *fakeButlerCommandHandler) ListHistoryRange(context.Context, uuid.UUID, *string, *time.Time, *time.Time, int32) ([]storegen.StateHistory, error) {
	return nil, nil
}

type fakeButlerItemStore struct {
	items        []itemstore.Item
	failDeleteID uuid.UUID
}

func (f *fakeButlerItemStore) ListItems(_ context.Context, _ itemstore.ItemFilter) ([]itemstore.Item, error) {
	return f.items, nil
}
func (f *fakeButlerItemStore) GetItem(_ context.Context, id uuid.UUID) (itemstore.Item, error) {
	for _, it := range f.items {
		if it.ID == id {
			return it, nil
		}
	}
	return itemstore.Item{}, itemstore.ErrItemNotFound
}
func (f *fakeButlerItemStore) CreateItem(context.Context, itemstore.ItemCreate) (itemstore.Item, error) {
	return itemstore.Item{}, nil
}
func (f *fakeButlerItemStore) UpdateItem(context.Context, itemstore.ItemUpdate) (itemstore.Item, error) {
	return itemstore.Item{}, nil
}
func (f *fakeButlerItemStore) DeleteItem(_ context.Context, id uuid.UUID) (int64, error) {
	if id == f.failDeleteID {
		return 0, fmt.Errorf("injected delete failure")
	}
	for i, it := range f.items {
		if it.ID == id {
			f.items = append(f.items[:i], f.items[i+1:]...)
			return 1, nil
		}
	}
	return 0, nil
}

func (f *fakeButlerItemStore) DeleteItems(_ context.Context, ids []uuid.UUID) (int64, error) {
	for _, id := range ids {
		if id == f.failDeleteID {
			return 0, fmt.Errorf("injected delete failure")
		}
		found := false
		for _, item := range f.items {
			if item.ID == id {
				found = true
				break
			}
		}
		if !found {
			return 0, itemstore.ErrItemNotFound
		}
	}
	for _, id := range ids {
		if _, err := f.DeleteItem(context.Background(), id); err != nil {
			return 0, err
		}
	}
	return int64(len(ids)), nil
}

func TestButlerRoomDeleteDoesNotPartiallyDeleteOnFailure(t *testing.T) {
	srv, _, _, cookie, _ := newButlerTestServer(t)
	items := srv.items.(*fakeButlerItemStore)
	items.failDeleteID = items.items[1].ID
	initialCount := len(items.items)
	router := srv.Router()
	doReq := func(path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, &buf)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "fetch")
		req.AddCookie(cookie)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	preview := doReq("/api/butler/parse", map[string]any{
		"utterance": "清空客厅设备", "conversationId": "batch-delete",
	})
	var resolution policy.IntentResolution
	if err := json.Unmarshal(preview.Body.Bytes(), &resolution); err != nil || preview.Code != http.StatusOK || resolution.DangerousOperation == nil {
		t.Fatalf("expected room-deletion preview, status=%d body=%s err=%v", preview.Code, preview.Body.String(), err)
	}

	result := doReq("/api/butler/execute", map[string]any{
		"deleteToken": resolution.DangerousOperation.Token, "confirmedHighRisk": true,
	})
	if result.Code != http.StatusConflict {
		t.Fatalf("expected failed room deletion, got status=%d body=%s", result.Code, result.Body.String())
	}
	if len(items.items) != initialCount {
		t.Fatalf("failed batch delete partially changed inventory: before=%d after=%d", initialCount, len(items.items))
	}
}

func TestButlerOnlyCallsExternalLLMAfterExplicitConsent(t *testing.T) {
	srv, _, _, cookie, privateID := newButlerTestServer(t)
	calls := 0
	var sentMessages []struct {
		Content string `json:"content"`
	}
	llm := policy.NewLLMClientWithHTTPClient(
		policy.OfficialModel(policy.DefaultLLMModel, "test-key"),
		&http.Client{Transport: llmRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			var request struct {
				Messages []struct {
					Content string `json:"content"`
				} `json:"messages"`
			}
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				return nil, err
			}
			sentMessages = request.Messages
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"{\"room\":\"客厅\",\"device\":\"灯\",\"action\":\"turn_on\",\"params\":{},\"reply\":\"ok\"}"}}]}`)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		})},
	)
	srv.SetButler(nil, llm)
	router := srv.Router()
	parse := func(body string) policy.IntentResolution {
		req := httptest.NewRequest(http.MethodPost, "/api/butler/parse", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "fetch")
		req.AddCookie(cookie)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("parse status=%d body=%s", rec.Code, rec.Body.String())
		}
		var result policy.IntentResolution
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode parse response: %v", err)
		}
		return result
	}

	withoutConsent := parse(`{"utterance":"记住我喜欢暖色灯","conversationId":"consent-test"}`)
	if calls != 0 || withoutConsent.Source != "keyword-fallback" {
		t.Fatalf("external LLM called without consent: calls=%d source=%s", calls, withoutConsent.Source)
	}
	withConsent := parse(`{"utterance":"打开客厅主灯","conversationId":"consent-test","allowExternalLLM":true}`)
	if calls != 1 || withConsent.Source != "deepseek" {
		t.Fatalf("explicit consent did not enable external LLM: calls=%d source=%s", calls, withConsent.Source)
	}
	// Unconsented local turns must NEVER be retroactively sent to external LLM when consent is toggled on later.
	if len(sentMessages) != 2 || sentMessages[1].Content != "打开客厅主灯" {
		t.Fatalf("unconsented turn leaked into external LLM request: %#v", sentMessages)
	}
	parse(`{"utterance":"打开客厅主灯","allowExternalLLM":true,"clarifyItemId":"` + privateID.String() + `"}`)
	if calls != 1 {
		t.Fatalf("clarification re-sent private input to the model: calls=%d", calls)
	}
	secondConsent := parse(`{"utterance":"调暗一点","conversationId":"consent-test","allowExternalLLM":true}`)
	if calls != 2 || secondConsent.Source != "deepseek" {
		t.Fatalf("second consented call failed: calls=%d source=%s", calls, secondConsent.Source)
	}
	if len(sentMessages) != 2 || sentMessages[1].Content != "调暗一点" || strings.Contains(sentMessages[0].Content, privateID.String()) {
		t.Fatalf("external request exposed history or real device ID: %#v", sentMessages)
	}
}

type fakeButlerItemTypeStore struct {
	types []ItemType
}

func (f *fakeButlerItemTypeStore) ListItemTypes(context.Context) ([]ItemType, error) {
	return f.types, nil
}
func (f *fakeButlerItemTypeStore) GetItemType(_ context.Context, key string) (ItemType, error) {
	for _, t := range f.types {
		if t.Key == key {
			return t, nil
		}
	}
	return ItemType{}, ErrItemTypeNotFound
}
func (f *fakeButlerItemTypeStore) CreateItemType(context.Context, ItemType) (ItemType, error) {
	return ItemType{}, nil
}
func (f *fakeButlerItemTypeStore) UpdateItemType(context.Context, string, ItemTypePatch) (ItemType, error) {
	return ItemType{}, nil
}
func (f *fakeButlerItemTypeStore) DeleteItemType(context.Context, string) (int64, error) {
	return 0, nil
}
func (f *fakeButlerItemTypeStore) CountItemsByType(context.Context, string) (int64, error) {
	return 0, nil
}
func (f *fakeButlerItemTypeStore) CountStateRowsForKey(context.Context, string, string) (int64, error) {
	return 0, nil
}

func newButlerTestServer(t *testing.T) (*Server, *fakeButlerCommandHandler, *fakeButlerStore, *http.Cookie, uuid.UUID) {
	t.Helper()
	acID := uuid.New()
	light1ID := uuid.New()
	light2ID := uuid.New()
	minT, maxT := 16.0, 30.0
	unitC := "℃"
	lrHash := "room-lr"
	brHash := "room-br"

	types := &fakeButlerItemTypeStore{
		types: []ItemType{
			{
				Key:  "ac",
				Kind: "device",
				Name: "空调",
				Capabilities: []Capability{
					{Key: "on", Name: "开关", Type: "bool", Writable: true},
					{Key: "target_temp", Name: "目标温度", Type: "number", Unit: &unitC, Min: &minT, Max: &maxT, Writable: true},
				},
			},
			{
				Key:  "ceiling_light",
				Kind: "device",
				Name: "吸顶灯",
				Capabilities: []Capability{
					{Key: "on", Name: "开关", Type: "bool", Writable: true},
				},
			},
		},
	}
	items := &fakeButlerItemStore{
		items: []itemstore.Item{
			{ID: acID, TypeKey: "ac", Name: "客厅空调", RoomHash: &lrHash},
			{ID: light1ID, TypeKey: "ceiling_light", Name: "客厅主灯", RoomHash: &lrHash},
			{ID: light2ID, TypeKey: "ceiling_light", Name: "卧室主灯", RoomHash: &brHash},
		},
	}
	plan := &fakeButlerPlanStore{
		rooms: []RoomName{
			{Hash: lrHash, Name: "客厅", Kind: "living"},
			{Hash: brHash, Name: "卧室", Kind: "bedroom"},
		},
	}
	cmdHandler := &fakeButlerCommandHandler{}
	bStore := &fakeButlerStore{dismissed: map[string]bool{}}

	acct := Account{
		ID:          openapi_types.UUID(uuid.New()),
		Username:    "admin",
		DisplayName: "管理员",
		Role:        "admin",
	}
	accts := &fakeButlerAccounts{acct: acct}

	codec := NewSessionCodec("test-secret", time.Hour)
	srv := New(accts, plan, types, items, cmdHandler, codec, false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv.SetButler(bStore, policy.NewLLMClient(policy.LLMConfig{Model: "deepseek-chat"}))

	cookie := &http.Cookie{Name: SessionCookieName, Value: codec.Sign(acct.ID)}
	return srv, cmdHandler, bStore, cookie, acID
}

func TestButlerEndpointsEndToEnd(t *testing.T) {
	srv, cmdHandler, bStore, cookie, acID := newButlerTestServer(t)
	router := srv.Router()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "fetch")
		req.AddCookie(cookie)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// 1. Probe without API key -> 200 configured=false
	rec := doReq(http.MethodPost, "/api/butler/probe", map[string]any{})
	if rec.Code != http.StatusOK {
		t.Fatalf("probe status = %d, want 200", rec.Code)
	}
	var probeRes policy.ProbeResult
	_ = json.Unmarshal(rec.Body.Bytes(), &probeRes)
	if probeRes.Configured || probeRes.OK {
		t.Fatalf("expected unconfigured probe, got %+v", probeRes)
	}

	// 2. Parse with keyword fallback -> confirm 客厅空调 26℃
	rec = doReq(http.MethodPost, "/api/butler/parse", map[string]any{
		"utterance": "把客厅空调调到26度",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("parse status = %d, want 200", rec.Code)
	}
	var parseRes policy.IntentResolution
	_ = json.Unmarshal(rec.Body.Bytes(), &parseRes)
	if parseRes.Status != "confirm" || len(parseRes.Actions) != 1 || parseRes.Actions[0].ItemID != acID.String() {
		t.Fatalf("unexpected parse resolution: %+v", parseRes)
	}

	// 3. Execute confirmed action -> goes through CommandHandler.Handle & saves session context
	rec = doReq(http.MethodPost, "/api/butler/execute", map[string]any{
		"actions": []map[string]any{
			{"itemId": acID.String(), "capabilityKey": "target_temp", "value": 26},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("execute status = %d, want 200, body=%s", rec.Code, rec.Body.String())
	}
	if len(cmdHandler.handled) != 1 || cmdHandler.handled[0].ItemID != acID {
		t.Fatalf("expected CommandHandler.Handle to be called once for acID, got %+v", cmdHandler.handled)
	}

	// 4. Coreference turn: "把它关了" should resolve to 客厅空调
	rec = doReq(http.MethodPost, "/api/butler/parse", map[string]any{
		"utterance": "把它关了",
	})
	_ = json.Unmarshal(rec.Body.Bytes(), &parseRes)
	if parseRes.Status != "confirm" || len(parseRes.Actions) != 1 || parseRes.Actions[0].ItemID != acID.String() || parseRes.Actions[0].Value != false {
		t.Fatalf("coreference failed: %+v", parseRes)
	}

	// 5. Ambiguity: "打开灯" matches 客厅主灯 & 卧室主灯 -> clarify
	rec = doReq(http.MethodPost, "/api/butler/parse", map[string]any{
		"utterance": "打开灯",
	})
	_ = json.Unmarshal(rec.Body.Bytes(), &parseRes)
	if parseRes.Status != "clarify" || len(parseRes.ClarifyOptions) != 2 {
		t.Fatalf("expected clarify with 2 options, got %+v", parseRes)
	}

	// 6. High-risk batch execute (>=3 actions) without confirmedHighRisk -> 400
	rec = doReq(http.MethodPost, "/api/butler/execute", map[string]any{
		"actions": []map[string]any{
			{"itemId": acID.String(), "capabilityKey": "on", "value": false},
			{"itemId": acID.String(), "capabilityKey": "on", "value": false},
			{"itemId": acID.String(), "capabilityKey": "on", "value": false},
		},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unconfirmed high-risk batch, got %d", rec.Code)
	}

	// 7. Suggestions with < 20 logs -> insufficientData = true
	rec = doReq(http.MethodGet, "/api/butler/suggestions", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("suggestions status = %d, want 200", rec.Code)
	}
	var report policy.HabitReport
	_ = json.Unmarshal(rec.Body.Bytes(), &report)
	if !report.InsufficientData {
		t.Fatalf("expected insufficientData=true, got %+v", report)
	}

	// 8. Seed 20 logs -> suggestions generated, then dismiss removes it
	base := time.Date(2026, 11, 20, 22, 30, 0, 0, time.Local)
	for i := 0; i < 20; i++ {
		bStore.logs = append(bStore.logs, itemstore.ButlerCommandRow{
			ItemID:        acID,
			ItemName:      "客厅空调",
			RoomName:      "客厅",
			CapabilityKey: "target_temp",
			Target:        json.RawMessage("26"),
			CreatedAt:     base.Add(time.Duration(i) * time.Minute),
		})
	}
	rec = doReq(http.MethodGet, "/api/butler/suggestions", nil)
	_ = json.Unmarshal(rec.Body.Bytes(), &report)
	if report.InsufficientData || len(report.Suggestions) == 0 {
		t.Fatalf("expected suggestions, got %+v", report)
	}
	key := report.Suggestions[0].Key

	rec = doReq(http.MethodPost, "/api/butler/suggestions/dismiss", map[string]any{"key": key})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("dismiss status = %d, want 204, body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/butler/suggestions", nil)
	_ = json.Unmarshal(rec.Body.Bytes(), &report)
	if len(report.Suggestions) != 0 {
		t.Fatalf("expected 0 suggestions after dismiss, got %d", len(report.Suggestions))
	}

	// Non-admin delete must be rejected at parse time without staging a token.
	memberAcct := Account{
		ID:          openapi_types.UUID(uuid.New()),
		Username:    "member",
		DisplayName: "成员",
		Role:        "member",
	}
	memberSrv := New(&fakeButlerAccounts{acct: memberAcct}, &fakeButlerPlanStore{}, &fakeButlerItemTypeStore{}, &fakeButlerItemStore{}, &fakeButlerCommandHandler{}, NewSessionCodec("test-secret", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	memberRouter := memberSrv.Router()
	memberCookie := &http.Cookie{Name: SessionCookieName, Value: NewSessionCodec("test-secret", time.Hour).Sign(memberAcct.ID)}
	mReq := httptest.NewRequest(http.MethodPost, "/api/butler/parse", strings.NewReader(`{"utterance":"删除客厅空调","conversationId":"member-del"}`))
	mReq.Header.Set("Content-Type", "application/json")
	mReq.Header.Set("X-Requested-With", "fetch")
	mReq.AddCookie(memberCookie)
	mRec := httptest.NewRecorder()
	memberRouter.ServeHTTP(mRec, mReq)
	var memberRes policy.IntentResolution
	_ = json.Unmarshal(mRec.Body.Bytes(), &memberRes)
	if memberRes.Status != "rejected" || memberRes.DangerousOperation != nil {
		t.Fatalf("expected non-admin delete rejected without token, got %+v", memberRes)
	}

	// Room-scoped delete must NOT match a device in another room ("删除卧室空调" must not stage "客厅空调").
	wrongRoomRec := doReq(http.MethodPost, "/api/butler/parse", map[string]any{
		"utterance": "删除卧室空调", "conversationId": "delete-room-check",
	})
	var wrongRoomRes policy.IntentResolution
	_ = json.Unmarshal(wrongRoomRec.Body.Bytes(), &wrongRoomRes)
	if wrongRoomRes.DangerousOperation != nil {
		t.Fatalf("expected no deletion token for non-existent bedroom AC, got %+v", wrongRoomRes)
	}

	// Destructive natural-language commands require a bound token and a second confirmation.
	rec = doReq(http.MethodPost, "/api/butler/parse", map[string]any{
		"utterance": "删除客厅空调", "conversationId": "delete-flow",
	})
	var deletePreview policy.IntentResolution
	if err := json.Unmarshal(rec.Body.Bytes(), &deletePreview); err != nil || rec.Code != http.StatusOK || deletePreview.DangerousOperation == nil || deletePreview.DangerousOperation.Count != 1 {
		t.Fatalf("expected a single-device deletion preview, status=%d body=%s err=%v", rec.Code, rec.Body.String(), err)
	}
	rec = doReq(http.MethodPost, "/api/butler/execute", map[string]any{
		"deleteToken": deletePreview.DangerousOperation.Token, "confirmedHighRisk": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("confirmed deletion status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := srv.items.GetItem(context.Background(), acID); err == nil {
		t.Fatal("expected the confirmed deletion to remove the requested item")
	}
}
