package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type fakeHouseholdAccounts struct {
	households map[uuid.UUID]*fakeHH
	byToken    map[string]uuid.UUID
	byUser     map[string]*Account
	byID       map[uuid.UUID]*Account
}

type fakeHH struct {
	id          uuid.UUID
	name        string
	inviteToken string
}

func newFakeHouseholdAccounts() *fakeHouseholdAccounts {
	return &fakeHouseholdAccounts{
		households: make(map[uuid.UUID]*fakeHH),
		byToken:    make(map[string]uuid.UUID),
		byUser:     make(map[string]*Account),
		byID:       make(map[uuid.UUID]*Account),
	}
}

func (f *fakeHouseholdAccounts) hydrate(a *Account) Account {
	out := *a
	if out.HouseholdID != nil {
		if hh, ok := f.households[*out.HouseholdID]; ok {
			out.HouseholdName = hh.name
			if out.Role == "admin" {
				out.InviteToken = hh.inviteToken
			}
		}
	}
	return out
}

func (f *fakeHouseholdAccounts) AccountByUsername(_ context.Context, username string) (Account, error) {
	a, ok := f.byUser[username]
	if !ok {
		return Account{}, ErrAccountNotFound
	}
	return f.hydrate(a), nil
}

func (f *fakeHouseholdAccounts) AccountByID(_ context.Context, id uuid.UUID) (Account, error) {
	a, ok := f.byID[id]
	if !ok {
		return Account{}, ErrAccountNotFound
	}
	return f.hydrate(a), nil
}

func (f *fakeHouseholdAccounts) RegisterUser(_ context.Context, username, displayName, passwordHash, role, householdName string) (Account, error) {
	if _, exists := f.byUser[username]; exists {
		return Account{}, ErrUsernameExists
	}
	id := uuid.New()
	acct := &Account{
		ID:           id,
		Username:     username,
		DisplayName:  displayName,
		Role:         role,
		PasswordHash: passwordHash,
	}
	if role == "admin" {
		hhID := uuid.New()
		tok := itemstore.GenerateInviteToken()
		name := strings.TrimSpace(householdName)
		if name == "" {
			name = displayName + "的家"
		}
		f.households[hhID] = &fakeHH{id: hhID, name: name, inviteToken: tok}
		f.byToken[tok] = hhID
		acct.HouseholdID = &hhID
	}
	f.byUser[username] = acct
	f.byID[id] = acct
	return f.hydrate(acct), nil
}

func (f *fakeHouseholdAccounts) BindMemberToHousehold(_ context.Context, userID uuid.UUID, inviteToken string) (Account, error) {
	a, ok := f.byID[userID]
	if !ok {
		return Account{}, ErrAccountNotFound
	}
	hhID, ok := f.byToken[strings.ToUpper(strings.TrimSpace(inviteToken))]
	if !ok {
		return Account{}, ErrInvalidInviteToken
	}
	a.HouseholdID = &hhID
	return f.hydrate(a), nil
}

func (f *fakeHouseholdAccounts) RotateInviteToken(_ context.Context, householdID uuid.UUID) (string, error) {
	hh, ok := f.households[householdID]
	if !ok {
		return "", errors.New("household not found")
	}
	delete(f.byToken, hh.inviteToken)
	tok := itemstore.GenerateInviteToken()
	hh.inviteToken = tok
	f.byToken[tok] = householdID
	return tok, nil
}

func (f *fakeHouseholdAccounts) ListHouseholdMembers(_ context.Context, householdID uuid.UUID) ([]HouseholdMember, error) {
	out := make([]HouseholdMember, 0)
	for _, a := range f.byID {
		if a.HouseholdID != nil && *a.HouseholdID == householdID {
			out = append(out, HouseholdMember{ID: a.ID.String(), Username: a.Username, DisplayName: a.DisplayName, Role: a.Role})
		}
	}
	return out, nil
}

type householdScopedItems struct {
	byHH map[uuid.UUID][]itemstore.Item
}

func (s *householdScopedItems) ListItems(ctx context.Context, _ itemstore.ItemFilter) ([]itemstore.Item, error) {
	hh := itemstore.HouseholdFrom(ctx)
	return append([]itemstore.Item(nil), s.byHH[hh]...), nil
}

func (s *householdScopedItems) GetItem(ctx context.Context, id uuid.UUID) (itemstore.Item, error) {
	hh := itemstore.HouseholdFrom(ctx)
	for _, it := range s.byHH[hh] {
		if it.ID == id {
			return it, nil
		}
	}
	return itemstore.Item{}, itemstore.ErrItemNotFound
}

func (s *householdScopedItems) CreateItem(context.Context, itemstore.ItemCreate) (itemstore.Item, error) {
	return itemstore.Item{}, errors.New("not implemented")
}

func (s *householdScopedItems) UpdateItem(context.Context, itemstore.ItemUpdate) (itemstore.Item, error) {
	return itemstore.Item{}, errors.New("not implemented")
}

func (s *householdScopedItems) DeleteItem(context.Context, uuid.UUID) (int64, error) {
	return 0, nil
}

func (s *householdScopedItems) DeleteItems(context.Context, []uuid.UUID) (int64, error) {
	return 0, nil
}

func TestHouseholdRegistrationBindingAndWhitelistIsolation(t *testing.T) {
	accounts := newFakeHouseholdAccounts()
	items := &householdScopedItems{byHH: make(map[uuid.UUID][]itemstore.Item)}
	types := &stubWhitelistTypes{
		types: []ItemType{{
			Key:  "light",
			Name: "米家台灯",
			Kind: "device",
			Capabilities: []Capability{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
			},
		}},
	}
	srv := New(
		accounts,
		&stubPlanStore{},
		types,
		items,
		&stubCommandHandler{},
		NewSessionCodec("test-household-secret-12345", time.Hour),
		false,
		"test",
		slog.New(slog.NewTextHandler(io.Discard, nil)),
	)
	router := srv.Router()

	doJSON := func(method, path string, body any, cookies []*http.Cookie) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "fetch")
		for _, c := range cookies {
			req.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// 1. Register Family A admin -> auto-creates household + inviteToken
	rec := doJSON("POST", "/api/auth/register", map[string]any{
		"username":      "admin_a",
		"password":      "password123",
		"displayName":   "张家庭管理员",
		"role":          "admin",
		"householdName": "张家",
	}, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("register admin_a expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var adminAResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &adminAResp)
	adminACookies := rec.Result().Cookies()
	hhA := uuid.MustParse(adminAResp["householdId"].(string))
	inviteA := adminAResp["inviteToken"].(string)
	if inviteA == "" {
		t.Fatalf("admin_a should receive auto-generated inviteToken")
	}

	// Seed a lamp strictly in Family A
	lampA := uuid.New()
	items.byHH[hhA] = []itemstore.Item{{ID: lampA, TypeKey: "light", Name: "张家书房台灯"}}

	// 2. Register member_a -> unbound (householdId == nil), blocked on /api/items with 403
	rec = doJSON("POST", "/api/auth/register", map[string]any{
		"username": "member_a",
		"password": "password123",
		"role":     "member",
	}, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("register member_a expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	memberACookies := rec.Result().Cookies()

	rec = doJSON("GET", "/api/items", nil, memberACookies)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("unbound member should be blocked with 403 on /api/items, got %d", rec.Code)
	}

	// 3. Member binds to Family A using inviteA -> unblocked and sees Family A's lamp
	rec = doJSON("POST", "/api/household/bind", map[string]any{"inviteToken": inviteA}, memberACookies)
	if rec.Code != http.StatusOK {
		t.Fatalf("bind member_a expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = doJSON("GET", "/api/items", nil, memberACookies)
	if rec.Code != http.StatusOK {
		t.Fatalf("bound member should access /api/items, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. Register Family B admin -> gets separate household with its own lamp
	rec = doJSON("POST", "/api/auth/register", map[string]any{
		"username":      "admin_b",
		"password":      "password123",
		"role":          "admin",
		"householdName": "王家",
	}, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("register admin_b expected 201, got %d", rec.Code)
	}
	var adminBResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &adminBResp)
	hhB := uuid.MustParse(adminBResp["householdId"].(string))
	if hhA == hhB {
		t.Fatalf("Family A and Family B must have distinct household IDs")
	}
	lampB := uuid.New()
	items.byHH[hhB] = []itemstore.Item{{ID: lampB, TypeKey: "light", Name: "王家客厅灯"}}

	// 5. Verify butlerWhitelistCache isolates Family A vs Family B completely
	wlA, err := srv.getButlerWhitelist(itemstore.WithHousehold(context.Background(), hhA))
	if err != nil {
		t.Fatalf("getButlerWhitelist A: %v", err)
	}
	wlB, err := srv.getButlerWhitelist(itemstore.WithHousehold(context.Background(), hhB))
	if err != nil {
		t.Fatalf("getButlerWhitelist B: %v", err)
	}
	if len(wlA) != 1 || wlA[0].ID != lampA.String() {
		t.Fatalf("Family A whitelist mismatch: %+v", wlA)
	}
	if len(wlB) != 1 || wlB[0].ID != lampB.String() {
		t.Fatalf("Family B whitelist mismatch: %+v", wlB)
	}

	// 6. Rotate invite token on Family A -> new token differs
	rec = doJSON("POST", "/api/household/invite-token/rotate", nil, adminACookies)
	if rec.Code != http.StatusOK {
		t.Fatalf("rotate invite token expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var rotResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &rotResp)
	newInviteA := rotResp["inviteToken"].(string)
	if newInviteA == "" || newInviteA == inviteA {
		t.Fatalf("expected rotated invite token to differ from old token")
	}
}
