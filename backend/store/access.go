package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/google/uuid"
)

// Grant binds a decision to both the device and its room at the time of approval.
// A time window restricts control only. Viewing ends at the expiry of the policy.
type Grant struct {
	ItemID       uuid.UUID `json:"itemId"`
	RoomHash     string    `json:"roomHash,omitempty"`
	Control      bool      `json:"control"`
	Capabilities []string  `json:"capabilities,omitempty"`
	Start        string    `json:"start,omitempty"`
	End          string    `json:"end,omitempty"`
}

type AccessPolicy struct {
	Restricted bool       `json:"restricted"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	Grants     []Grant    `json:"grants"`
}

func (p AccessPolicy) Expired(at time.Time) bool {
	return p.ExpiresAt != nil && !at.Before(*p.ExpiresAt)
}

func (p AccessPolicy) Validate(now time.Time) error {
	if p.Expired(now) {
		return errors.New("授权截止时间必须在未来")
	}
	if !p.Restricted && (p.ExpiresAt != nil || len(p.Grants) > 0) {
		return errors.New("限时或按设备授权需要开启受限模式")
	}
	if len(p.Grants) > 200 {
		return errors.New("单次授权不能超过 200 件物品")
	}
	seen := map[uuid.UUID]bool{}
	for _, g := range p.Grants {
		if g.ItemID == uuid.Nil || seen[g.ItemID] {
			return errors.New("设备编号为空或重复")
		}
		seen[g.ItemID] = true
		if len(g.Capabilities) > 64 {
			return errors.New("授权能力过多")
		}
		for _, k := range g.Capabilities {
			if len(k) > 80 || strings.TrimSpace(k) == "" {
				return errors.New("设备能力不合法")
			}
		}
		if g.Start != "" || g.End != "" {
			if g.Start == g.End {
				return errors.New("授权起止时间不可相同")
			}
			for _, s := range []string{g.Start, g.End} {
				t, err := time.Parse("15:04", s)
				if err != nil || t.Format("15:04") != s {
					return fmt.Errorf("时段请填写 HH:mm 格式的开始和结束时间")
				}
			}
		}
	}
	return nil
}

type accessKey struct{}
type scope struct {
	policy AccessPolicy
	byItem map[uuid.UUID]Grant
	zone   *time.Location
}

// WithAccess receives only grants checked against the current household and room.
func WithAccess(ctx context.Context, p AccessPolicy, zone *time.Location) context.Context {
	a := scope{policy: p, zone: zone}
	if p.Restricted {
		a.byItem = make(map[uuid.UUID]Grant, len(p.Grants))
		for _, g := range p.Grants {
			a.byItem[g.ItemID] = g
		}
	}
	return context.WithValue(ctx, accessKey{}, a)
}

func Restricted(ctx context.Context) bool {
	a, _ := ctx.Value(accessKey{}).(scope)
	return a.policy.Restricted || a.policy.Expired(time.Now())
}

func CanViewItem(ctx context.Context, id uuid.UUID) bool {
	a, _ := ctx.Value(accessKey{}).(scope)
	if a.policy.Expired(time.Now()) {
		return false
	}
	if !a.policy.Restricted {
		return true
	}
	_, ok := a.byItem[id]
	return ok
}

func (g Grant) Allows(capability string, local time.Time) bool {
	if !g.Control || g.RoomHash == "" {
		return false
	}
	if g.Start != "" || g.End != "" {
		at := local.Format("15:04")
		if g.Start == g.End || g.Start == "" || g.End == "" {
			return false
		}
		if g.Start < g.End && (at < g.Start || at >= g.End) {
			return false
		}
		if g.Start > g.End && at < g.Start && at >= g.End {
			return false
		}
	}
	if len(g.Capabilities) == 0 {
		return true
	}
	for _, k := range g.Capabilities {
		if k == capability {
			return true
		}
	}
	return false
}

func CanControlItem(ctx context.Context, id uuid.UUID, capability string, _ any) bool {
	a, _ := ctx.Value(accessKey{}).(scope)
	now := time.Now()
	if a.policy.Expired(now) {
		return false
	}
	if !a.policy.Restricted {
		return true
	}
	g, ok := a.byItem[id]
	return ok && a.zone != nil && g.Allows(capability, now.In(a.zone))
}
