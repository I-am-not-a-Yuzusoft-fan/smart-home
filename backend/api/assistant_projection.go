package api

import (
	"context"
	"encoding/json"
	"math"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/homeharness"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

// Use the editor's single, one-based numbering for the whole turn. The model
// never sees a second device order, opaque IDs, attributes or binding data.
func (s *Server) projectEditor(ctx context.Context, canvas *gen.EditorCanvas, devices []policy.DeviceSnapshot, turn homeharness.Turn) ([]byte, map[int]policy.DeviceSnapshot, error) {
	raw, err := json.Marshal(canvas)
	if err != nil {
		return nil, nil, err
	}
	var fields map[string][]map[string]any
	if err = json.Unmarshal(raw, &fields); err != nil {
		return nil, nil, err
	}
	for _, key := range []string{"items", "walls", "rooms"} {
		for i, row := range fields[key] {
			row["index"] = i + 1
			if openings, ok := row["openings"].([]any); ok {
				for n, o := range openings {
					if v, ok := o.(map[string]any); ok {
						v["index"] = n + 1
					}
				}
			}
		}
	}
	projectGeometry(canvas, fields)
	// Older tabs included driver templates in the palette. Filtering a type
	// must never hide the existing instance or remove its real capabilities.
	if catalog, ok := fields["catalog"]; ok {
		visibleCatalog := catalog[:0]
		for _, row := range catalog {
			key, _ := row["key"].(string)
			if !requiresMijiaBinding(key) {
				visibleCatalog = append(visibleCatalog, row)
			}
		}
		fields["catalog"] = visibleCatalog
	}
	if !turn.Allows("control") {
		if !turn.Allows("edit") && !turn.Explaining() {
			delete(fields, "catalog")
		} else {
			for _, row := range fields["catalog"] {
				delete(row, "writable")
			}
		}
	}
	var readings map[string]map[string]any
	if turn.Allows("readings") {
		readings = s.editorReadings(ctx)
	}
	visible := map[int]policy.DeviceSnapshot{}
	for i, row := range fields["items"] {
		var matches []policy.DeviceSnapshot
		for _, d := range devices {
			if row["name"] != d.Name || row["key"] != d.TypeKey {
				continue
			}
			if room, ok := row["room"].(string); ok && room != "" && d.RoomName != "" && room != d.RoomName {
				continue
			}
			matches = append(matches, d)
		}
		if len(matches) != 1 {
			continue
		}
		d := matches[0]
		visible[i+1] = d
		if requiresMijiaBinding(d.TypeKey) && !mijiaIdentityType(d.TypeKey) && turn.Allows("control") {
			var writable []string
			for _, cap := range d.Capabilities {
				if cap.Writable {
					writable = append(writable, cap.Key+":"+cap.Type)
				}
			}
			if len(writable) > 0 {
				row["writable"] = writable
			}
		}
		if v := readings[d.ID]; v != nil && d.TypeKey != "smart_lock" && d.TypeKey != "smart_plug" {
			row["readings"] = v
		}
	}
	raw, err = json.Marshal(fields)
	return raw, visible, err
}

// The model sees only rounded geometry, in the same frame as the editor.
// These bounds help reasoning but are never accepted as proof of fit.
func (b footprint) bounds() [4]float64 {
	hw := math.Abs(b.c)*b.hw + math.Abs(b.s)*b.hd
	hd := math.Abs(b.s)*b.hw + math.Abs(b.c)*b.hd
	return [4]float64{math.Floor(b.x - hw + .0001), math.Floor(b.y - hd + .0001), math.Ceil(b.x + hw - .0001), math.Ceil(b.y + hd - .0001)}
}

func projectGeometry(c *gen.EditorCanvas, fields map[string][]map[string]any) {
	for i, r := range c.Rooms {
		if len(r.Ring) < 3 {
			continue
		}
		lo, top, hi, bottom := r.Ring[0].X, r.Ring[0].Y, r.Ring[0].X, r.Ring[0].Y
		for _, pt := range r.Ring[1:] {
			lo, top, hi, bottom = min(lo, pt.X), min(top, pt.Y), max(hi, pt.X), max(bottom, pt.Y)
		}
		fields["rooms"][i]["bounds"] = [4]float64{lo, top, hi, bottom}
	}
	for i, w := range c.Walls {
		dx, dy := w.Bx-w.Ax, w.By-w.Ay
		length := math.Hypot(dx, dy)
		if length < .01 || w.ArcExtent != 0 {
			continue
		}
		for j, o := range w.Openings {
			if o.Kind != "door" {
				continue
			}
			row := fields["walls"][i]["openings"].([]any)[j].(map[string]any)
			row["passage"] = doorPassage(w.Ax, w.Ay, dx/length, dy/length, o.Offset, o.Width).bounds()
		}
	}
	if c.Items == nil {
		return
	}
	projectSupports(c, fields["items"])
	for i, m := range *c.Items {
		if m.Width == nil || m.Depth == nil {
			continue
		}
		fields["items"][i]["bounds"] = footprintOf(placedBox{X: m.X, Y: m.Y, Width: *m.Width, Depth: *m.Depth, RotDeg: m.Rotation}).bounds()
	}
}

func (s *Server) editorReadings(ctx context.Context) map[string]map[string]any {
	if s.commands == nil {
		return nil
	}
	states, err := s.commands.ListAllStates(ctx)
	if err != nil {
		return nil
	}
	readings := map[string]map[string]any{}
	for _, st := range states {
		if st.Source == "timeout" {
			continue
		}
		if v, ok := sharedReading(st.CapabilityKey, st.Value); ok {
			id := uuid.UUID(st.ItemID.Bytes).String()
			if readings[id] == nil {
				readings[id] = map[string]any{}
			}
			readings[id][st.CapabilityKey] = v
		}
	}
	return readings
}

// Never forward free text, attributes, identifiers or arbitrary capabilities.
func sharedReading(key string, raw []byte) (any, bool) {
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return nil, false
	}
	switch key {
	case "on":
		_, ok := v.(bool)
		return v, ok
	case "position", "brightness", "color_temp", "volume", "target_temp", "speed":
		_, ok := v.(float64)
		return v, ok
	}
	return nil, false
}

// Return only the device selected by the model from the already authorised
// inventory. No general inventory state is forwarded in a first turn.
func (s *Server) readForModel(ctx context.Context, home uuid.UUID, item string) ([]agentReading, error) {
	rows, err := s.db().Query(ctx, `SELECT cs.capability_key,cs.value,cs.updated_at,
 CASE WHEN t.driver='simulator' THEN 'simulator' WHEN cs.source='device' THEN 'device' ELSE 'record' END
 FROM item i JOIN item_type t ON t.key=i.type_key JOIN capability_state cs ON i.id=cs.item_id
 WHERE i.household_id=$1 AND i.id=$2 AND i.type_key NOT IN ('smart_lock','smart_plug')
 AND cs.source<>'timeout' ORDER BY cs.capability_key`, home, item)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	readings := []agentReading{}
	for rows.Next() {
		var reading agentReading
		if err := rows.Scan(&reading.Key, &reading.Value, &reading.At, &reading.Source); err != nil {
			return nil, err
		}
		if _, ok := sharedReading(reading.Key, reading.Value); ok {
			readings = append(readings, reading)
		}
	}
	return readings, rows.Err()
}

func supportsEdit(d policy.DeviceSnapshot, e *canvasEdit) bool {
	for _, c := range d.Capabilities {
		if c.Key == e.Capability && c.Writable {
			return true
		}
	}
	return false
}

// A conversational response is never proof that a mutation took place.
var completionClaim = regexp.MustCompile(`(?:已经?|完成了)(?:为你|帮你|为您|成功|向[左右上下])?(?:执行|移动|旋转|调到|调成|调至|调整|改为|修改|更新|删除|新增|添加|创建|发布|安排|打开|开启|关闭|设置|保存|导入|重命名)|可说「撤回上一步」`)

func chatAnswer(prompt, answer string) string {
	answer = strings.TrimSpace(answer)
	if completionClaim.MatchString(answer) && !containsAny(prompt, "吗", "是否", "为什么", "怎么", "如何", "？", "?", "什么", "哪些", "状态", "查询", "告诉我") {
		return "模型仅返回了文字，未执行任何操作。请具体说明要更改的对象和目标。"
	}
	return answer
}

// A misunderstood time, reminder or negation cannot become a "do it now"
// confirmation. The routine publisher has a separate review and capability.
var deferredControl = regexp.MustCompile(`(?i)每天|每日|每周|星期|礼拜|周[一二三四五六日天1-7]|工作日|周末|定时|到家时|回家时|回家流程|明[天早晚]|今晚|后天|[数半\d零一二两三四五六七八九十]+\s*(?:[:：][0-9]{2}|点|时|分钟后|小时后|秒后)|\b(?:tomorrow|tonight|daily|weekdays|weekends|schedule|later)\b`)
var relativeAmount = regexp.MustCompile(`(高|低|大|小|亮|暗|暖|冷|快|慢|强|弱|柔和)一点`)

// Guard both chat modes against a provider misreading a status question
// or a short negation as an edit. Ignore spaces inserted by dictation.
var readOnlyPattern = regexp.MustCompile(`(?:亮|开|关|锁|运行|停|工作)(?:着|了|着了)?(?:吗|没有|没|么)|(?:了|着|的|状态)(?:吗|么|没有)|检测到[^，。]{0,15}[吗么]|是不是|会不会|开还是关|开没开|关没关|(?:别|禁止|请勿|不能)(?:给我|再|去|帮我)?(?:打|开|关|调|动|移|挪|改|删|执行|操作|控|画)|多少|只(?:查|看|问|读|说|解释)|(?:查|查看)(?:看|询)?[^，。]{0,15}(?:状态|读数|亮度|温度)|(?:什么|啥)状态`)
var englishQuestion = regexp.MustCompile(`(?i)^(?:is|are|what|when|where|who|why|how|which|does|do not|don't|never)\b`)

func readOnlyRequest(prompt string) bool {
	prompt = strings.TrimSpace(prompt)
	text := strings.ReplaceAll(strings.Join(strings.Fields(prompt), ""), "能不能", "能")
	return readOnlyPattern.MatchString(text) || englishQuestion.MatchString(prompt)
}

func nonImmediateControl(prompt, name string) bool {
	text := controlText(prompt)
	return readOnlyRequest(prompt) || containsAny(text, "提醒", "通知我", "叫我", "记住", "不要", "请勿", "先别", "别把", "不用", "不需要", "如果", "假设", "是否", "为什么", "怎么", "如何", "有没有", "能不能告诉", "吗?", "取消") ||
		deferredControl.MatchString(relativeAmount.ReplaceAllString(prompt, "$1")) || !requestsControl(prompt, name)
}

// Day and clock expressions outrank the background event ("我刚到家，晚上九点…").
// An ordinary arrival statement is neither a requested schedule nor a trigger.
var completedHomeEvent = regexp.MustCompile(`^(?:我(?:们)?)?(?:(?:刚刚?|刚才|已经?|终于|现在)(?:到家|回家|离家|出门)|(?:到家|回家|离家|出门)(?:了|啦|咯|喽))`)

func immediateRoutineConflict(prompt string, editing bool) bool {
	text := strings.TrimPrefix(controlText(prompt), "$routines")
	if readOnlyRequest(prompt) {
		return true
	}
	if deferredControl.MatchString(relativeAmount.ReplaceAllString(text, "$1")) ||
		containsAny(text, "流程", "安排", "计划", "配置", "方案", "预约", "日程", "自动", "以后", "之后", "之前", "睡前", "稍后", "今天", "每晚", "每早") {
		return false
	}
	if completedHomeEvent.MatchString(text) || containsAny(text, "现在", "马上", "立刻", "立即", "赶紧", "正在", "开着", "关着", "亮着", "已经") {
		return true
	}
	// During a revision, a bare “把风扇也打开” can add a step to an existing task.
	return !editing && !containsAny(text, "到家", "回家", "出门", "离家", "新增", "添加", "增加", "再加", "换成", "改成", "替换", "提前", "推迟") && requestsControl(text, "")
}

var unsupportedWeek = regexp.MustCompile(`每周[一二三四五六日天1-7]|(?:周|星期|礼拜)[一二三四五六日天1-7]`)

func unsupportedRepeat(text string) bool {
	return unsupportedWeek.MatchString(strings.ReplaceAll(text, "周一到周五", ""))
}
func reminderRequest(text string) bool {
	return !strings.HasPrefix(text, "修改定时流程") && containsAny(text, "提醒", "通知我", "叫我", "记住", "记得", "记下", "闹钟", "喊我")
}
