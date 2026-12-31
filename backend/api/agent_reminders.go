package api

import (
	"crypto/sha256"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// Only a count is needed outside the private panel. Never push a household
// member's notes, routines or device names into shared notifications.
func (a *agentRequest) tick() (any, error) {
	poll := a.tools.Enabled && a.tools.Reminders
	due := 0
	for _, e := range a.dotEntries() {
		if e.Due {
			due++
		}
	}
	if poll {
		rows, err := a.tx.Query(a.ctx, `SELECT m.item_id FROM agent_memo m
            JOIN item i ON i.id=m.item_id AND i.household_id=m.household_id
            WHERE m.owner_id=$1 AND m.household_id=$2
              AND $3::integer - m.remind_minute BETWEEN 0 AND 59
              AND m.done_date IS DISTINCT FROM $4::text::date
              AND (m.snooze_until IS NULL OR m.snooze_until <= $5)`,
			a.user, a.home, a.now.Hour()*60+a.now.Minute(), a.now.Format(time.DateOnly), a.now)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var id uuid.UUID
			if err := rows.Scan(&id); err != nil {
				return nil, err
			}
			if store.CanViewItem(a.ctx, id) {
				due++
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	if a.tools.Enabled && a.tools.Dot && a.tools.Inventory {
		value, err := a.dashboard()
		if err != nil {
			return nil, err
		}
		due += len(value.(agentDashboard).Notices)
		poll = true
	}
	summary := map[string]any{"poll": poll, "revision": a.revision, "due": due}
	// Preserve the existing notification shape unless this owner has jobs.
	if a.canManageRoutines() && len(a.routines) > 0 {
		summary["scheduled"] = true
	}
	return summary, nil
}

func (a *agentRequest) respond() (any, error) {
	i, err := a.pathItem()
	if err != nil {
		return nil, err
	}
	if !i.Due {
		return nil, agentStale()
	}
	var reply struct {
		Choice string `json:"choice"`
	}
	if err := a.decode(&reply); err != nil {
		return nil, err
	}
	var date *string
	var until *time.Time
	switch reply.Choice {
	case "done":
		today := a.now.Format(time.DateOnly)
		date = &today
	case "snooze":
		next := a.now.Add(10 * time.Minute)
		if next.Format(time.DateOnly) != a.now.Format(time.DateOnly) ||
			next.Hour()*60+next.Minute()-*i.Memo.Minute >= 60 {
			return nil, agentInvalid("本次提醒即将结束，不能延后十分钟。")
		}
		until = &next
	default:
		return nil, agentInvalid("请选择今天完成或十分钟后提醒。")
	}
	_, err = a.tx.Exec(a.ctx, `UPDATE agent_memo SET done_date=$4::text::date,snooze_until=$5
        WHERE owner_id=$1 AND household_id=$2 AND item_id=$3`, a.user, a.home, i.ID, date, until)
	if err != nil {
		return nil, err
	}
	return a.save()
}

type agentTicket struct {
	Token   uuid.UUID `json:"token"`
	Expires time.Time `json:"expires"`
}

// The database stores just one expiring ticket per actor and household.
// Its digest binds the current session, membership revision and the exact
// action shown to the user. A second preview invalidates the first.
func (a *agentRequest) approve(kind string, content any, token uuid.UUID) (agentTicket, error) {
	cookie, err := a.req.Cookie(SessionCookieName)
	if err != nil {
		return agentTicket{}, agentDenied()
	}
	raw, err := json.Marshal([]any{kind, a.home, a.user, a.account.Role, a.account.AccessRevision, a.account.TimeZone, cookie.Value, a.revision, content})
	if err != nil {
		return agentTicket{}, err
	}
	digest := sha256.Sum256(raw)
	if token == uuid.Nil {
		ticket := agentTicket{Token: uuid.New(), Expires: a.now.Add(60 * time.Second)}
		_, err = a.tx.Exec(a.ctx, `UPDATE agent_profile SET pending_id=$3,pending_until=$4,pending_digest=$5
            WHERE owner_id=$1 AND household_id=$2`, a.user, a.home, ticket.Token, ticket.Expires, digest[:])
		return ticket, err
	}
	tag, err := a.tx.Exec(a.ctx, `UPDATE agent_profile
        SET pending_id=NULL,pending_until=NULL,pending_digest=NULL
        WHERE owner_id=$1 AND household_id=$2 AND pending_id=$3 AND pending_digest=$4
          AND pending_until>clock_timestamp()`, a.user, a.home, token, digest[:])
	if err != nil {
		return agentTicket{}, err
	}
	if tag.RowsAffected() != 1 {
		return agentTicket{}, agentStale()
	}
	return agentTicket{Token: token}, nil
}

// Cancel only the preview actually shown. Closing an older tab must never
// invalidate a newer confirmation in a different tab.
func (a *agentRequest) cancelPreview() (any, error) {
	var body struct {
		Token uuid.UUID `json:"token"`
	}
	if err := a.decode(&body); err != nil {
		return nil, err
	}
	if body.Token == uuid.Nil {
		return nil, agentInvalid("需要有效的预览编号。")
	}
	_, err := a.tx.Exec(a.ctx, `UPDATE agent_profile
	    SET pending_id=NULL,pending_digest=NULL,pending_until=NULL
	    WHERE owner_id=$1 AND household_id=$2 AND pending_id=$3`, a.user, a.home, body.Token)
	return map[string]bool{"cancelled": true}, err
}

// The caller supplies neither an action nor a desired value. Both are
// reconstructed from a due, explicitly configured reminder on each request.
func (a *agentRequest) light(id uuid.UUID) (agentItem, error) {
	if !a.tools.Enabled || !a.tools.Lights {
		return agentItem{}, agentDenied()
	}
	item, err := a.item(id)
	if err != nil {
		return agentItem{}, err
	}
	if !item.Lamp || item.Memo.Target == nil || !store.CanControlItem(a.ctx, id, "on", *item.Memo.Target) {
		return agentItem{}, agentDenied()
	}
	if !item.Due || item.On == nil || item.Updated == nil || *item.On == *item.Memo.Target {
		return agentItem{}, agentStale()
	}
	return item, nil
}

func (a *agentRequest) previewLight() (any, error) {
	var body struct {
		ID uuid.UUID `json:"itemId"`
	}
	if err := a.decode(&body); err != nil {
		return nil, err
	}
	item, err := a.light(body.ID)
	if err != nil {
		return nil, err
	}
	ticket, err := a.approve("light", item, uuid.Nil)
	if err != nil {
		return nil, err
	}
	return struct {
		agentTicket
		Item agentItem `json:"item"`
	}{ticket, item}, nil
}

func (a *agentRequest) confirmLight() (any, error) {
	var body struct {
		ID    uuid.UUID `json:"itemId"`
		Token uuid.UUID `json:"token"`
	}
	if err := a.decode(&body); err != nil {
		return nil, err
	}
	if body.Token == uuid.Nil {
		return nil, agentStale()
	}
	item, err := a.light(body.ID)
	if err != nil {
		return nil, err
	}
	if _, err = a.approve("light", item, body.Token); err != nil {
		return nil, err
	}
	a.command = &control.Command{
		ExpectedUpdatedAt: item.Updated,
		SimulatorOnly:     true,
		RequestID:         body.Token, ItemID: item.ID, CapabilityKey: "on", Value: *item.Memo.Target,
		Source: "automation", CreatedBy: a.user,
	}
	return map[string]any{"requestId": body.Token, "status": "ok"}, nil
}
