package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"

	"github.com/google/uuid"
)

// DefaultHouseholdID 是初始演示数据（zhang / li 与默认户型）所属的默认家庭 ID。
var DefaultHouseholdID = uuid.MustParse("00000000-0000-4000-8000-000000000001")

type householdCtxKey struct{}

// WithHousehold 把当前请求所属家庭 ID 写入 context。
func WithHousehold(ctx context.Context, householdID uuid.UUID) context.Context {
	return context.WithValue(ctx, householdCtxKey{}, householdID)
}

// HouseholdFrom 从 context 取出当前家庭 ID；若未设置（如单测或挂墙屏）回退到 DefaultHouseholdID。
func HouseholdFrom(ctx context.Context) uuid.UUID {
	if ctx != nil {
		if id, ok := ctx.Value(householdCtxKey{}).(uuid.UUID); ok && id != uuid.Nil {
			return id
		}
	}
	return DefaultHouseholdID
}

// GenerateInviteToken 生成易读且高熵的家庭绑定邀请码（形如 HOME-A1B2-C3D4-E5F6）。
func GenerateInviteToken() string {
	buf := make([]byte, 6)
	_, _ = rand.Read(buf)
	h := strings.ToUpper(hex.EncodeToString(buf))
	return "HOME-" + h[0:4] + "-" + h[4:8] + "-" + h[8:12]
}
