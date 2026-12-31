package api

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
)

// A confirmation covers the exact, ordered user-visible proposal and the
// device snapshot. Only a digest is stored, never the model prompt or answer.
type previewState struct {
	Action                                        butlerExecuteAction
	Room, Name, RoomName, TypeKey, Binding, Value string
	Version                                       int
	UpdatedAt                                     time.Time
}

var errPreview = errors.New("计划失效，请重新核对设备、权限和当前状态")

func (s *Server) previewState(ctx context.Context, a Account, actions []butlerExecuteAction, conversation string) ([]byte, []previewState, error) {
	if a.HouseholdID == nil || len(actions) == 0 || len(actions) > 12 {
		return nil, nil, errPreview
	}
	rows := make([]previewState, len(actions))
	for i, act := range actions {
		id, e := uuid.Parse(act.ItemID)
		if e != nil || act.Value == nil || s.Authorize(ctx, uuid.UUID(a.ID), id, act.CapabilityKey, act.Value) != nil {
			return nil, nil, errPreview
		}
		row := &rows[i]
		row.Action = act
		e = s.db().QueryRow(ctx, `SELECT COALESCE(i.room_hash,''),i.name,COALESCE(r.name,''),i.type_key,COALESCE((i.attrs->'binding')::text,''),t.capabilities_version,cs.value::text,cs.updated_at
    FROM item i JOIN item_type t ON t.key=i.type_key
    LEFT JOIN room_name r ON r.household_id=i.household_id AND r.polygon_hash=i.room_hash
    JOIN capability_state cs ON cs.item_id=i.id AND cs.capability_key=$3
    WHERE i.id=$1 AND i.household_id=$2 AND i.type_key NOT IN ('smart_lock','smart_plug')
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.capabilities) c WHERE c->>'key'=$3 AND c->>'writable'='true')`, id, *a.HouseholdID, act.CapabilityKey).
			Scan(&row.Room, &row.Name, &row.RoomName, &row.TypeKey, &row.Binding, &row.Version, &row.Value, &row.UpdatedAt)
		if e != nil || row.RoomName == "" {
			return nil, nil, errPreview
		}
		row.UpdatedAt = row.UpdatedAt.UTC()
	}
	data, err := json.Marshal([]any{conversation, s.options.Channel, s.buildID(), ctx.Value(activationKey{}), rows})
	if err != nil {
		return nil, nil, err
	}
	digest := sha256.Sum256(data)
	return digest[:], rows, nil
}

func (s *Server) stageActions(ctx context.Context, a Account, actions []policy.PlannedAction, conversation string) (string, error) {
	proposed := make([]butlerExecuteAction, len(actions))
	for i, p := range actions {
		proposed[i] = butlerExecuteAction{ItemID: p.ItemID, CapabilityKey: p.CapabilityKey, Value: p.Value}
	}
	digest, states, err := s.previewState(ctx, a, proposed, conversation)
	if err != nil {
		return "", err
	}
	for i, st := range states {
		if st.Name != actions[i].ItemName || st.RoomName != actions[i].RoomName {
			return "", errPreview
		}
	}
	token := uuid.NewString()
	hash := sha256.Sum256([]byte(token))
	sid, _ := ctx.Value(sessionKey{}).(string)
	tag, err := s.db().Exec(ctx, `WITH expired AS (DELETE FROM action_preview WHERE expires_at<=now())
 INSERT INTO action_preview(token_hash,session_id,household_id,revision,digest)
 SELECT $1,$2,$3,$4::text::bigint,$5 WHERE (SELECT count(*) FROM action_preview WHERE session_id=$2 AND expires_at>now())<40`,
		hash[:], sid, *a.HouseholdID, a.AccessRevision, digest)
	if err != nil || tag.RowsAffected() != 1 {
		return "", errPreview
	}
	return token, nil
}

func (s *Server) consumeActions(ctx context.Context, a Account, req butlerExecuteRequest, conversation string) ([]previewState, error) {
	if _, err := uuid.Parse(req.ConfirmationToken); err != nil {
		return nil, errPreview
	}
	digest, states, err := s.previewState(ctx, a, req.Actions, conversation)
	if err != nil {
		return nil, err
	}
	sid, _ := ctx.Value(sessionKey{}).(string)
	hash := sha256.Sum256([]byte(req.ConfirmationToken))
	tag, err := s.db().Exec(ctx, `DELETE FROM action_preview
   WHERE token_hash=$1 AND session_id=$2 AND household_id=$3 AND revision::text=$4 AND digest=$5 AND expires_at>now()`,
		hash[:], sid, *a.HouseholdID, a.AccessRevision, digest)
	if err != nil || tag.RowsAffected() != 1 {
		return nil, errPreview
	}
	return states, nil
}

func scopedConversation(ctx context.Context, a Account, id string) string {
	sid, _ := ctx.Value(sessionKey{}).(string)
	return store.HouseholdFrom(ctx).String() + "/" + a.AccessRevision + "/" + sid + "/" + id
}

func noActions(status, reply string) policy.IntentResolution {
	return policy.IntentResolution{Actions: []policy.PlannedAction{}, Source: "keyword-fallback", Status: status, Reply: reply, Emotion: policy.EmotionNeutral}
}

func containsAny(text string, words ...string) bool {
	for _, word := range words {
		if strings.Contains(text, word) {
			return true
		}
	}
	return false
}

// Location, exclusions, mixed instructions and delayed conditions must
// never silently turn into immediate positive commands.
func needsClarification(text string) bool {
	// Do not infer a complement, time or target from a partial match.
	// "删除" and "清除" go through the explicit delete policy.
	compact := strings.Join(strings.Fields(strings.ToLower(text)), "")
	if containsAny(compact,
		"不", "别", "勿", "莫要", "禁止", "无需", "只", "但", "唯独", "留下", "保留", "跳过", "以外", "之外",
		"这里", "这边", "当前位置", "那边", "离开后", "如果", "等到", "稍后", "之后", "之前", "再过", "分钟后", "小时后", "秒后", "明天", "后天", "定时", "到时候", "等我", "等他", "等她",
		"然后", "再把", "再关", "再开", "并且", "是否", "吗", "？", "?", "有没有", "怎么", "为什么", "能否", "状态", "已经",
		"don't", "don’t", "donot", "except", "never", "unless") {
		return true
	}
	exclusions := strings.ReplaceAll(strings.ReplaceAll(compact, "删除", ""), "清除", "")
	if strings.Contains(exclusions, "除") {
		return true
	}
	verbs := strings.ReplaceAll(compact, "开关", "")
	return strings.Contains(verbs, "开") && strings.Contains(verbs, "关")
}

// A restrictive instruction may narrow a request to a single explicitly named
// switch. Never drop "only" and fall through to fuzzy or whole-home matching.
func singleNamedSwitch(text string, devices []policy.DeviceSnapshot) (policy.ParsedIntent, bool) {
	compact := strings.TrimPrefix(strings.TrimRight(strings.Join(strings.Fields(text), ""), "。！!"), "请")
	for _, v := range []struct{ verb, action string }{
		{"只打开", "turn_on"}, {"只关闭", "turn_off"}, {"只关掉", "turn_off"}, {"只开", "turn_on"}, {"只关", "turn_off"},
	} {
		name, ok := strings.CutPrefix(compact, v.verb)
		if !ok {
			continue
		}
		if name == "" || needsClarification(name) {
			return policy.ParsedIntent{}, false
		}
		var match *policy.DeviceSnapshot
		for i := range devices {
			d := &devices[i]
			if d.Name == "" || d.RoomName == "" || (name != d.Name && name != d.RoomName+d.Name && name != d.RoomName+"的"+d.Name) {
				continue
			}
			if match != nil {
				return policy.ParsedIntent{}, false
			}
			match = d
		}
		if match == nil {
			return policy.ParsedIntent{}, false
		}
		return policy.ParsedIntent{Room: match.RoomName, Device: match.Name, ItemIDs: []string{match.ID}, Action: v.action}, true
	}
	return policy.ParsedIntent{}, false
}

func ambiguousRooms(text string, devices []policy.DeviceSnapshot) bool {
	rooms := make(map[string]bool)
	compact := strings.Join(strings.Fields(text), "")
	for _, d := range devices {
		if d.RoomHash != "" && d.RoomName != "" && strings.Contains(compact, strings.Join(strings.Fields(d.RoomName), "")) {
			rooms[d.RoomHash] = true
		}
	}
	return len(rooms) > 1
}

// Only report an observation from a visible sensor. An AC setpoint is not
// a room reading. Ambiguity leaves all devices untouched.
func (s *Server) temperatureQuery(ctx context.Context, text string, devices []policy.DeviceSnapshot, a Account) (policy.IntentResolution, bool) {
	if !containsAny(text, "温度", "室温", "几度") || containsAny(text, "调到", "设为", "设置为", "调至", "设定为", "调高", "调低") {
		return policy.IntentResolution{}, false
	}
	room := policy.MentionedRoom(text, devices)
	var matches []policy.DeviceSnapshot
	for _, d := range devices {
		if d.TypeKey == "sensor_th" && (room == "" || room == d.RoomName) && d.RoomName != "" {
			matches = append(matches, d)
		}
	}
	if len(matches) != 1 || s.commands == nil {
		return noActions("clarify", "请指定有一台可见温湿度传感器的房间。空调设定值不能代表室温。"), true
	}
	d := matches[0]
	id, e := uuid.Parse(d.ID)
	if e == nil && store.CanViewItem(ctx, id) {
		states, err := s.commands.ListStates(ctx, id)
		if err == nil {
			for _, st := range states {
				if st.CapabilityKey != "temperature" || !st.UpdatedAt.Valid || string(st.Value) == "null" {
					continue
				}
				var n float64
				if json.Unmarshal(st.Value, &n) != nil {
					continue
				}
				source := "模拟传感器"
				if age := time.Since(st.UpdatedAt.Time); age > time.Minute || age < 0 {
					source += "，读数可能过期"
				}
				loc, e := time.LoadLocation(a.TimeZone)
				if e != nil || a.TimeZone == "" {
					loc = time.UTC
				}
				return noActions("answer", fmt.Sprintf("%s的温度为 %g ℃（%s，%s，%s）。", d.RoomName, n, d.Name, source, st.UpdatedAt.Time.In(loc).Format("01-02 15:04:05 MST"))), true
			}
		}
	}
	return noActions("answer", "没有可用的室温读数。请检查传感器状态。"), true
}

// Send this utterance plus visible device/room names, type labels and temporary
// references. Omit persistent identifiers, live states, history and credentials.
func privateIntent(ctx context.Context, llm *policy.LLMClient, text string, devices []policy.DeviceSnapshot) (policy.ParsedIntent, error) {
	refs := map[string]string{}
	aliases := make([]policy.DeviceSnapshot, 0, len(devices))
	for i, d := range devices {
		if d.TypeKey == "smart_lock" || d.TypeKey == "smart_plug" {
			continue
		}
		ref := fmt.Sprintf("d%d", i+1)
		refs[ref] = d.ID
		aliases = append(aliases, policy.DeviceSnapshot{ID: ref, Name: d.Name, TypeName: d.TypeName, RoomName: d.RoomName})
	}
	p, e := llm.ParseUtteranceWithWhitelist(ctx, nil, text, aliases)
	if e != nil {
		return p, e
	}
	for i, ref := range p.ItemIDs {
		id, ok := refs[ref]
		if !ok {
			return policy.ParsedIntent{}, errPreview
		}
		p.ItemIDs[i] = id
	}
	p.Reply = ""
	// Local room and verb take precedence over a supplied identifier.
	local, ok := policy.KeywordParseWithDevices(text, devices)
	if ok && (local.Action != p.Action || local.Room != "" && local.Room != p.Room || local.Batch != p.Batch) {
		return local, nil
	}
	if ok && local.Device != "" {
		p.ItemIDs = nil
		p.Device = local.Device
		p.Room = local.Room
	}
	return p, nil
}
