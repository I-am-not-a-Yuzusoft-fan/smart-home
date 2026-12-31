package api

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type stubWhitelistItems struct {
	items []itemstore.Item
	calls int
}

func (s *stubWhitelistItems) ListItems(_ context.Context, _ itemstore.ItemFilter) ([]itemstore.Item, error) {
	s.calls++
	out := make([]itemstore.Item, len(s.items))
	copy(out, s.items)
	return out, nil
}
func (s *stubWhitelistItems) GetItem(_ context.Context, _ uuid.UUID) (itemstore.Item, error) {
	return itemstore.Item{}, itemstore.ErrItemNotFound
}
func (s *stubWhitelistItems) CreateItem(_ context.Context, _ itemstore.ItemCreate) (itemstore.Item, error) {
	return itemstore.Item{}, nil
}
func (s *stubWhitelistItems) UpdateItem(_ context.Context, _ itemstore.ItemUpdate) (itemstore.Item, error) {
	return itemstore.Item{}, nil
}
func (s *stubWhitelistItems) DeleteItem(_ context.Context, _ uuid.UUID) (int64, error) { return 0, nil }
func (s *stubWhitelistItems) DeleteItems(_ context.Context, _ []uuid.UUID) (int64, error) {
	return 0, nil
}

type stubWhitelistTypes struct {
	ItemTypeStore
	types []ItemType
}

func (s *stubWhitelistTypes) ListItemTypes(_ context.Context) ([]ItemType, error) {
	return s.types, nil
}
func (s *stubWhitelistTypes) GetItemType(_ context.Context, key string) (ItemType, error) {
	for _, t := range s.types {
		if t.Key == key {
			return t, nil
		}
	}
	return ItemType{}, ErrItemTypeNotFound
}

func TestButlerWhitelistAutoUpdatesOnInvalidation(t *testing.T) {
	itemID := uuid.New()
	itemsStub := &stubWhitelistItems{
		items: []itemstore.Item{
			{ID: itemID, Name: "旧台灯", TypeKey: "mijia_desk_lamp"},
		},
	}
	typesStub := &stubWhitelistTypes{
		types: []ItemType{
			{
				Key:  "mijia_desk_lamp",
				Kind: "device",
				Name: "米家智能台灯",
				Capabilities: []Capability{
					{Key: "on", Name: "开关", Type: "bool", Writable: true},
				},
			},
		},
	}

	srv := New(nil, nil, typesStub, itemsStub, nil, NewSessionCodec("secret", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))

	// 首次读取从存储构建并缓存
	snap1, err := srv.getButlerWhitelist(context.Background())
	if err != nil || len(snap1) != 1 || snap1[0].Name != "旧台灯" {
		t.Fatalf("unexpected initial whitelist: %+v, err=%v", snap1, err)
	}
	if itemsStub.calls != 1 {
		t.Fatalf("expected 1 store read, got %d", itemsStub.calls)
	}

	// 二次读取命中缓存
	if _, err := srv.getButlerWhitelist(context.Background()); err != nil {
		t.Fatal(err)
	}
	if itemsStub.calls != 1 {
		t.Fatalf("expected cached read (1 store call), got %d", itemsStub.calls)
	}

	// 模拟更新家具/设备名称后触发白名单自动失效与重建
	itemsStub.items[0].Name = "新书房米家台灯"
	srv.invalidateButlerWhitelist()

	snap2, err := srv.getButlerWhitelist(context.Background())
	if err != nil || len(snap2) != 1 || snap2[0].Name != "新书房米家台灯" {
		t.Fatalf("expected refreshed whitelist with new name, got %+v, err=%v", snap2, err)
	}
	if itemsStub.calls != 2 {
		t.Fatalf("expected 2 store calls after invalidation, got %d", itemsStub.calls)
	}
}
