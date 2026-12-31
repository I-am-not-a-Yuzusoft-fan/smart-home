package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestGrantHonorsHouseholdClockAndBoundaries(t *testing.T) {
	zone, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	g := Grant{ItemID: uuid.New(), RoomHash: "study", Control: true, Capabilities: []string{"brightness"}, Start: "22:30", End: "07:00"}
	for _, tc := range []struct {
		utc     string
		allowed bool
	}{
		{"2026-12-30T14:29:59Z", false}, {"2026-12-30T14:30:00Z", true},
		{"2026-12-30T16:00:00Z", true}, {"2026-12-30T22:59:59Z", true}, {"2026-12-30T23:00:00Z", false},
	} {
		at, err := time.Parse(time.RFC3339, tc.utc)
		if err != nil {
			t.Fatal(err)
		}
		local := at.In(zone)
		if g.Allows("brightness", local) != tc.allowed || g.Allows("on", local) {
			t.Errorf("overnight grant at %s", local)
		}
	}
	g.Start, g.End = "08:00", "16:30"
	for _, tc := range []struct {
		hour, minute int
		allowed      bool
	}{{7, 59, false}, {8, 0, true}, {16, 29, true}, {16, 30, false}} {
		at := time.Date(2026, 12, 30, tc.hour, tc.minute, 0, 0, zone)
		if g.Allows("brightness", at) != tc.allowed {
			t.Errorf("day grant at %s", at)
		}
	}
	g.Start, g.End = "", ""
	if !g.Allows("brightness", time.Now()) {
		t.Error("all-day grant rejected")
	}
	policy := AccessPolicy{Restricted: true, Grants: []Grant{g}}
	if CanControlItem(WithAccess(context.Background(), policy, nil), g.ItemID, "brightness", 15) {
		t.Error("no clock must fail closed")
	}
	g.RoomHash = ""
	if g.Allows("brightness", time.Now()) {
		t.Error("missing room cannot be controlled")
	}
}

func TestAccessExpiryAndInvalidWindows(t *testing.T) {
	expires := time.Date(2026, 12, 30, 14, 0, 0, 0, time.UTC)
	g := Grant{ItemID: uuid.New(), RoomHash: "study", Control: true}
	p := AccessPolicy{Restricted: true, ExpiresAt: &expires, Grants: []Grant{g}}
	before := expires.Add(-time.Nanosecond)
	if p.Expired(before) || !p.Expired(expires) || !p.Expired(expires.Add(time.Hour)) || p.Validate(before) != nil || p.Validate(expires) == nil {
		t.Fatal("guest access must end at the deadline")
	}
	for _, w := range [][2]string{{"08:00", "08:00"}, {"8:00", "12:30"}, {"07:00", "24:00"}, {"", "19:30"}, {"14:10", ""}, {"15:99", "17:00"}} {
		p.Grants[0].Start, p.Grants[0].End = w[0], w[1]
		if p.Validate(before) == nil {
			t.Errorf("accepted invalid window %q", w)
		}
	}
}
