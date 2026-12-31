package policy

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// 看板娘 6 种标准情绪（对齐本地 sakura/character.json）
const (
	EmotionNeutral    = "中性"
	EmotionDispleased = "不满"
	EmotionShy        = "害羞"
	EmotionRequest    = "请求"
	EmotionConfused   = "困惑"
	EmotionSurprised  = "惊讶"
)

// NormalizeEmotion 将任意情绪标签归一化到 6 种标准情绪。
func NormalizeEmotion(raw string) string {
	switch strings.TrimSpace(raw) {
	case EmotionNeutral, EmotionDispleased, EmotionShy, EmotionRequest, EmotionConfused, EmotionSurprised:
		return strings.TrimSpace(raw)
	default:
		return EmotionNeutral
	}
}

// ParsedIntent 是领域无关的自然语言解析四元组（FR-8.2）。
type ParsedIntent struct {
	Room    string         `json:"room"`
	Device  string         `json:"device"`
	ItemIDs []string       `json:"itemIds,omitempty"`
	Action  string         `json:"action"`
	Params  map[string]any `json:"params,omitempty"`
	Emotion string         `json:"emotion,omitempty"`
	Reply   string         `json:"reply,omitempty"`
	Batch   bool           `json:"batch,omitempty"`
}

// CapabilitySpec 描述白名单校验所需的能力元数据。
type CapabilitySpec struct {
	Key      string
	Name     string
	Type     string // bool | number | enum | string
	Unit     string
	Min      *float64
	Max      *float64
	Step     *float64
	Writable bool
	Options  []struct {
		Value string
		Label string
	}
}

// DeviceSnapshot 是白名单校验用的本地设备投影（绝不外发给外部 LLM）。
type DeviceSnapshot struct {
	ID           string
	Name         string
	TypeKey      string
	TypeName     string
	RoomHash     string
	RoomName     string
	Capabilities []CapabilitySpec
}

// SessionContext 记录单用户的最近指代上下文（FR-9.1 / FR-9.2）。
type SessionContext struct {
	LastItemID   string
	LastItemName string
	LastRoomName string
	LastCapKey   string
}

// PlannedAction 是一条通过白名单与范围校验、待用户确认后下发的指令。
type PlannedAction struct {
	Min           *float64 `json:"min,omitempty"`
	Max           *float64 `json:"max,omitempty"`
	Step          *float64 `json:"step,omitempty"`
	Unit          string   `json:"unit,omitempty"`
	ItemID        string   `json:"itemId"`
	ItemName      string   `json:"itemName"`
	RoomName      string   `json:"roomName,omitempty"`
	CapabilityKey string   `json:"capabilityKey"`
	Capability    string   `json:"capabilityName"`
	Value         any      `json:"value"`
	DisplayValue  string   `json:"displayValue"`
}

// ClarifyOption 是歧义反问时提供给用户点选的候选设备（FR-8.6）。
type ClarifyOption struct {
	ItemID   string `json:"itemId"`
	ItemName string `json:"itemName"`
	RoomName string `json:"roomName,omitempty"`
}

// IntentResolution 是策略层对一条自然语言指令的完整判定结果。
type IntentResolution struct {
	ControlBlocked     bool                `json:"controlBlocked,omitempty"`
	ConfirmationToken  string              `json:"confirmationToken,omitempty"`
	Status             string              `json:"status"` // confirm | clarify | rejected | unparseable
	Source             string              `json:"source"` // deepseek | keyword-fallback
	Intent             ParsedIntent        `json:"intent"`
	Actions            []PlannedAction     `json:"actions"`
	ClarifyOptions     []ClarifyOption     `json:"clarifyOptions,omitempty"`
	HighRisk           bool                `json:"highRisk"`
	HighRiskReason     string              `json:"highRiskReason,omitempty"`
	Emotion            string              `json:"emotion"`
	Reply              string              `json:"reply"`
	Examples           []string            `json:"examples,omitempty"`
	DangerousOperation *DangerousOperation `json:"dangerousOperation,omitempty"`
}

type DangerousOperation struct {
	Token  string `json:"token"`
	Target string `json:"target"`
	Count  int    `json:"count"`
}

var (
	reNumber      = regexp.MustCompile(`(-?\d+(?:\.\d+)?)`)
	knownRooms    = []string{"客厅", "主卧", "次卧", "卧室", "书房", "厨房", "卫生间", "阳台", "走廊"}
	deviceAliases = []struct {
		keyword string
		canon   string
	}{
		{"吸顶灯", "灯"},
		{"床头灯", "灯"},
		{"台灯", "灯"},
		{"灯带", "灯"},
		{"主灯", "灯"},
		{"灯光", "灯"},
		{"灯", "灯"},
		{"空调", "空调"},
		{"窗帘", "窗帘"},
		{"推窗器", "窗"},
		{"电动窗", "窗"},
		{"窗户", "窗"},
		{"加湿器", "加湿器"},
		{"空气净化器", "净化器"},
		{"净化器", "净化器"},
		{"落地扇", "风扇"},
		{"风扇", "风扇"},
		{"电视", "电视"},
		{"音箱", "音箱"},
		{"音响", "音响"},
		{"插座", "插座"},
		{"门锁", "门锁"},
		{"门", "门锁"},
	}
)

// KeywordParse 是 FR-8.3 强制本地降级解析器：无外部 LLM 或超时时仍可解析常见家居口语。
func KeywordParse(utterance string) (ParsedIntent, bool) {
	return KeywordParseWithDevices(utterance, nil)
}

// KeywordParseWithDevices 在本地降级解析时结合当前实时白名单（房间名、设备名、类型名），
// 使新增或改名后的家具/设备与自定义房间无需硬编码即可被识别。
func KeywordParseWithDevices(utterance string, devices []DeviceSnapshot) (ParsedIntent, bool) {
	text := strings.TrimSpace(utterance)
	if text == "" {
		return ParsedIntent{}, false
	}
	intent := ParsedIntent{Params: map[string]any{}, Emotion: EmotionNeutral}

	// 1. 房间与「这个房间」指代（优先匹配当前户型的实时房间名，再回退内置房间词）
	if strings.Contains(text, "这个房间") || strings.Contains(text, "这间房") || strings.Contains(text, "这里") {
		intent.Room = "__THIS_ROOM__"
	} else if r := extractRoomKeyword(text, devices); r != "" {
		intent.Room = r
	}

	// 2. 批量意图
	if strings.Contains(text, "全部") || strings.Contains(text, "所有") || strings.Contains(text, "全屋") {
		intent.Batch = true
	}

	// 3. 高危删除/清空意图（FR-8.5 类 3）
	if strings.Contains(text, "删除") || strings.Contains(text, "清空") || strings.Contains(text, "移除") {
		intent.Action = "delete"
		if strings.Contains(text, "设备") && intent.Room != "" {
			intent.Batch = true
		}
		intent.Device = extractDeviceKeywordWithDevices(text, devices)
		intent.Emotion = EmotionSurprised
		return intent, true
	}

	// 4. 设备与「它」指代（优先匹配实时白名单中的设备名/类型名，再回退内置别名）
	if dev := extractDeviceKeywordWithDevices(text, devices); dev != "" {
		intent.Device = dev
	} else if strings.Contains(text, "它") {
		intent.Device = "__IT__"
	}

	// 5. 动作与参数
	switch {
	case strings.Contains(text, "音量") || strings.Contains(text, "声音") || strings.Contains(text, "静音"):
		intent.Action = "set_volume"
		if strings.Contains(text, "静音") && !strings.Contains(text, "取消静音") && !strings.Contains(text, "解除静音") {
			intent.Params["value"] = 0.0
		} else if v, ok := extractFirstNumber(text); ok {
			intent.Params["value"] = v
		}
		if intent.Device == "" {
			intent.Device = "电视"
		}
	case strings.Contains(text, "灯") && (strings.Contains(text, "%") || strings.Contains(text, "％")) && !strings.Contains(text, "色温"):
		intent.Action = "set_brightness"
		if v, ok := extractFirstNumber(text); ok {
			intent.Params["value"] = v
		}
	case strings.Contains(text, "调暗") || strings.Contains(text, "暗一点"):
		intent.Action = "set_brightness"
		intent.Params["value"] = 25.0
	case strings.Contains(text, "调亮") || strings.Contains(text, "亮一点"):
		intent.Action = "set_brightness"
		intent.Params["value"] = 85.0
	case strings.Contains(text, "亮度"):
		intent.Action = "set_brightness"
		if v, ok := extractFirstNumber(text); ok {
			intent.Params["value"] = v
		}
	case strings.Contains(text, "色温"):
		intent.Action = "set_color_temp"
		if v, ok := extractFirstNumber(text); ok {
			intent.Params["value"] = v
		}
	case strings.Contains(text, "窗帘") && (strings.Contains(text, "调到") || strings.Contains(text, "开度") || strings.Contains(text, "比例")):
		intent.Action = "set_position"
		if v, ok := extractFirstNumber(text); ok {
			intent.Params["value"] = v
		}
	case strings.Contains(text, "度") || strings.Contains(text, "℃") || strings.Contains(text, "温度"):
		intent.Action = "set_temp"
		if v, ok := extractFirstNumber(text); ok {
			intent.Params["value"] = v
		}
		if intent.Device == "" {
			intent.Device = "空调"
		}
	case strings.Contains(text, "制冷"):
		intent.Action = "set_mode"
		intent.Params["value"] = "cool"
		if intent.Device == "" {
			intent.Device = "空调"
		}
	case strings.Contains(text, "制热"):
		intent.Action = "set_mode"
		intent.Params["value"] = "heat"
		if intent.Device == "" {
			intent.Device = "空调"
		}
	case strings.Contains(text, "送风"):
		intent.Action = "set_mode"
		intent.Params["value"] = "fan"
		if intent.Device == "" {
			intent.Device = "空调"
		}
	case strings.Contains(text, "上锁") || strings.Contains(text, "锁门"):
		intent.Action = "lock"
		intent.Params["value"] = true
		if intent.Device == "" {
			intent.Device = "门锁"
		}
	case strings.Contains(text, "解锁") || strings.Contains(text, "开锁"):
		intent.Action = "unlock"
		intent.Params["value"] = false
		if intent.Device == "" {
			intent.Device = "门锁"
		}
	case strings.Contains(text, "拉开") || (strings.Contains(text, "窗帘") && (strings.Contains(text, "开") || strings.Contains(text, "%"))):
		intent.Action = "set_position"
		if v, ok := extractFirstNumber(text); ok {
			intent.Params["value"] = v
		} else {
			intent.Params["value"] = 100.0
		}
	case strings.Contains(text, "拉上") || strings.Contains(text, "拉严") || (strings.Contains(text, "窗帘") && strings.Contains(text, "关")):
		intent.Action = "set_position"
		intent.Params["value"] = 0.0
	case strings.Contains(text, "打开") || strings.Contains(text, "开启") || strings.Contains(text, "开了") || strings.HasPrefix(text, "开") || strings.Contains(text, "开灯") || strings.Contains(text, "开空调"):
		intent.Action = "turn_on"
		intent.Params["value"] = true
	case strings.Contains(text, "关闭") || strings.Contains(text, "关掉") || strings.Contains(text, "关了") || strings.Contains(text, "关上") || strings.HasPrefix(text, "关") || strings.Contains(text, "关灯") || strings.Contains(text, "关空调"):
		intent.Action = "turn_off"
		intent.Params["value"] = false
	}

	if intent.Action == "" {
		return ParsedIntent{}, false
	}
	if intent.Device == "" && intent.Batch {
		intent.Device = "全部设备"
	}
	return intent, true
}

func extractDeviceKeyword(text string) string {
	for _, entry := range deviceAliases {
		if strings.Contains(text, entry.keyword) {
			return entry.keyword
		}
	}
	return ""
}

func extractFirstNumber(text string) (float64, bool) {
	m := reNumber.FindStringSubmatch(text)
	if len(m) < 2 {
		return 0, false
	}
	v, err := strconv.ParseFloat(m[1], 64)
	if err != nil || math.IsNaN(v) {
		return 0, false
	}
	return v, true
}

// ResolveIntent 在纯 Go 策略层执行白名单校验、指代消解、歧义检测与高危三类判定。
func ResolveIntent(parsed ParsedIntent, source string, devices []DeviceSnapshot, ctx SessionContext) IntentResolution {
	res := IntentResolution{
		Source:  source,
		Intent:  parsed,
		Actions: make([]PlannedAction, 0),
		Emotion: NormalizeEmotion(parsed.Emotion),
	}

	// 高危类别 3：删除 / 清空操作（FR-8.5）
	if parsed.Action == "delete" {
		res.Status = "rejected"
		res.HighRisk = true
		res.HighRiskReason = "无法安全识别要删除的对象，请指定设备名称或房间。"
		res.Emotion = EmotionSurprised
		res.Reply = "请明确指定一台设备名称，或指定房间清空设备；无法确认目标时不会执行删除。"
		return res
	}

	// 指代消解：这个房间（FR-9.2）
	room := strings.TrimSpace(parsed.Room)
	if room == "__THIS_ROOM__" || room == "这个房间" || room == "这里" {
		if ctx.LastRoomName == "" {
			res.Status = "clarify"
			res.Emotion = EmotionConfused
			res.Reply = "我不记得之前提到的房间了，请告诉我具体是哪一间房（例如客厅、卧室）。"
			return res
		}
		room = ctx.LastRoomName
		res.Intent.Room = room
	}

	// 指代消解：它（FR-9.2）
	deviceQuery := strings.TrimSpace(parsed.Device)
	var matched []DeviceSnapshot
	if deviceQuery == "__IT__" || deviceQuery == "它" {
		if ctx.LastItemID == "" {
			res.Status = "clarify"
			res.Emotion = EmotionConfused
			res.Reply = "我不记得之前提到的设备了，请告诉我你想控制哪一台设备。"
			return res
		}
		for _, d := range devices {
			if d.ID == ctx.LastItemID {
				matched = append(matched, d)
				res.Intent.Device = d.Name
				if res.Intent.Room == "" {
					res.Intent.Room = d.RoomName
				}
				break
			}
		}
	} else {
		// 若外部大模型从白名单中直接判断了 itemIds，先在本地白名单中严格校验 ID 合法性
		if len(parsed.ItemIDs) > 0 {
			byID := make(map[string]DeviceSnapshot, len(devices))
			for _, d := range devices {
				byID[d.ID] = d
			}
			seen := make(map[string]bool, len(parsed.ItemIDs))
			for _, rawID := range parsed.ItemIDs {
				id := strings.TrimSpace(rawID)
				if id == "" || seen[id] {
					continue
				}
				if d, ok := byID[id]; ok {
					seen[id] = true
					matched = append(matched, d)
				}
			}
		}
		if len(matched) == 0 {
			matched = matchDevices(devices, room, deviceQuery, parsed.Batch)
		}
	}

	// 白名单校验（FR-8.4）
	if len(matched) == 0 {
		res.Status = "rejected"
		res.Emotion = EmotionDispleased
		targetDesc := strings.TrimSpace(room + deviceQuery)
		if targetDesc == "" {
			targetDesc = "该设备"
		}
		res.Reply = fmt.Sprintf("白名单校验未通过：当前户型中没有找到「%s」，无法执行。", targetDesc)
		return res
	}

	// 歧义反问（FR-8.6）：非批量指令命中多台设备时绝不擅自替选
	if len(matched) > 1 && !parsed.Batch {
		res.Status = "clarify"
		res.Emotion = EmotionConfused
		res.ClarifyOptions = make([]ClarifyOption, 0, len(matched))
		names := make([]string, 0, len(matched))
		for _, d := range matched {
			res.ClarifyOptions = append(res.ClarifyOptions, ClarifyOption{
				ItemID:   d.ID,
				ItemName: d.Name,
				RoomName: d.RoomName,
			})
			if d.RoomName != "" {
				names = append(names, fmt.Sprintf("%s的%s", d.RoomName, d.Name))
			} else {
				names = append(names, d.Name)
			}
		}
		res.Reply = fmt.Sprintf("找到 %d 台匹配设备（%s），你想控制哪一台？请直接点选下方候选。", len(matched), strings.Join(names, "、"))
		return res
	}

	// 映射能力与范围校验
	for _, dev := range matched {
		capSpec, val, display, errMsg, outOfBounds := mapActionToCapability(dev, parsed)
		if errMsg != "" {
			if outOfBounds {
				res.Status = "rejected"
				res.HighRisk = true
				res.HighRiskReason = errMsg
				res.Emotion = EmotionSurprised
				res.Reply = errMsg
				return res
			}
			// 批量操作中跳过不支持该能力的设备；单设备则直接拒绝
			if len(matched) == 1 {
				res.Status = "rejected"
				res.Emotion = EmotionDispleased
				res.Reply = fmt.Sprintf("「%s」不支持该操作：%s", dev.Name, errMsg)
				return res
			}
			continue
		}
		res.Actions = append(res.Actions, PlannedAction{
			ItemID:        dev.ID,
			ItemName:      dev.Name,
			RoomName:      dev.RoomName,
			CapabilityKey: capSpec.Key,
			Capability:    capSpec.Name,
			Value:         val,
			DisplayValue:  display,
			Min:           capSpec.Min, Max: capSpec.Max, Step: capSpec.Step, Unit: capSpec.Unit,
		})
	}

	if len(res.Actions) == 0 {
		res.Status = "rejected"
		res.Emotion = EmotionDispleased
		res.Reply = "匹配的设备均不支持该项操作，已拦截。"
		return res
	}

	// 高危类别 2：批量影响 ≥ 3 台设备（FR-8.5）
	if len(res.Actions) >= 3 {
		res.HighRisk = true
		res.HighRiskReason = fmt.Sprintf("本次批量操作将同时影响 %d 台设备，请二次确认后再执行。", len(res.Actions))
		res.Emotion = EmotionSurprised
	}

	res.Status = "confirm"
	if strings.TrimSpace(res.Reply) == "" {
		if len(res.Actions) == 1 {
			a := res.Actions[0]
			res.Reply = fmt.Sprintf("明白，准备将「%s」的%s设为「%s」，请确认执行。", a.ItemName, a.Capability, a.DisplayValue)
		} else {
			res.Reply = fmt.Sprintf("已解析为 %d 台设备的批量指令，请确认执行。", len(res.Actions))
		}
	}
	return res
}

func matchDevices(devices []DeviceSnapshot, room, deviceQuery string, batch bool) []DeviceSnapshot {
	return MatchDevices(devices, room, deviceQuery, batch)
}

func mapActionToCapability(dev DeviceSnapshot, intent ParsedIntent) (CapabilitySpec, any, string, string, bool) {
	findCap := func(keys ...string) (CapabilitySpec, bool) {
		for _, k := range keys {
			for _, c := range dev.Capabilities {
				if c.Key == k && c.Writable {
					return c, true
				}
			}
		}
		return CapabilitySpec{}, false
	}

	rawVal := intent.Params["value"]
	var capSpec CapabilitySpec
	var ok bool
	var target any

	switch intent.Action {
	case "turn_on":
		if capSpec, ok = findCap("on", "power"); ok {
			target = true
		} else if capSpec, ok = findCap("position"); ok {
			target = 100.0
		}
	case "turn_off":
		if capSpec, ok = findCap("on", "power"); ok {
			target = false
		} else if capSpec, ok = findCap("position"); ok {
			target = 0.0
		}
	case "set_volume":
		capSpec, ok = findCap("volume")
		target = rawVal
	case "set_brightness":
		capSpec, ok = findCap("brightness")
		target = rawVal
	case "set_color_temp":
		capSpec, ok = findCap("color_temp")
		target = rawVal
	case "set_temp":
		capSpec, ok = findCap("target_temp")
		target = rawVal
	case "set_mode":
		capSpec, ok = findCap("mode")
		target = rawVal
	case "set_position":
		capSpec, ok = findCap("position")
		target = rawVal
	case "lock":
		capSpec, ok = findCap("locked")
		target = true
	case "unlock":
		capSpec, ok = findCap("locked")
		target = false
	default:
		return CapabilitySpec{}, nil, "", "未识别的操作类型", false
	}

	if !ok {
		return CapabilitySpec{}, nil, "", "该设备没有对应的可写能力", false
	}

	switch capSpec.Type {
	case "bool":
		b, ok := target.(bool)
		if !ok {
			return capSpec, nil, "", "参数应为布尔值", false
		}
		disp := "关闭"
		if capSpec.Key == "locked" {
			if b {
				disp = "上锁"
			} else {
				disp = "解锁"
			}
		} else if b {
			disp = "开启"
		}
		return capSpec, b, disp, "", false

	case "number":
		num, ok := toFloat64(target)
		if !ok {
			return capSpec, nil, "", fmt.Sprintf("缺少「%s」数值参数", capSpec.Name), false
		}
		if (capSpec.Min != nil && num < *capSpec.Min) || (capSpec.Max != nil && num > *capSpec.Max) {
			minStr, maxStr := "-∞", "+∞"
			if capSpec.Min != nil {
				minStr = strconv.FormatFloat(*capSpec.Min, 'f', -1, 64)
			}
			if capSpec.Max != nil {
				maxStr = strconv.FormatFloat(*capSpec.Max, 'f', -1, 64)
			}
			return capSpec, nil, "", fmt.Sprintf("参数越界：「%s」的%s %.1f%s 超出合法范围（%s–%s%s），已拒绝执行。",
				dev.Name, capSpec.Name, num, capSpec.Unit, minStr, maxStr, capSpec.Unit), true
		}
		disp := strconv.FormatFloat(num, 'f', -1, 64)
		if capSpec.Unit != "" {
			disp += " " + capSpec.Unit
		}
		return capSpec, num, disp, "", false

	case "enum":
		s, ok := target.(string)
		if !ok || s == "" {
			return capSpec, nil, "", fmt.Sprintf("缺少「%s」选项参数", capSpec.Name), false
		}
		for _, opt := range capSpec.Options {
			if opt.Value == s || opt.Label == s {
				return capSpec, opt.Value, opt.Label, "", false
			}
		}
		return capSpec, nil, "", fmt.Sprintf("「%s」不是合法的%s选项", s, capSpec.Name), true
	}

	return capSpec, target, fmt.Sprintf("%v", target), "", false
}

func toFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, !math.IsNaN(n) && !math.IsInf(n, 0)
	case int:
		return float64(n), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(n), 64)
		return f, err == nil
	default:
		return 0, false
	}
}

// IsDesktopRequest 在进入模型解析前拦截明确的桌面目标；若句子同时包含明确家居设备/场景词则放行给白名单校验。
func IsDesktopRequest(text string) bool {
	return IsDesktopRequestWithDevices(text, nil)
}

// IsDesktopRequestWithDevices 结合实时设备白名单判断是否属于桌面操作，避免自定义命名的设备被误拦。
func IsDesktopRequestWithDevices(text string, devices []DeviceSnapshot) bool {
	lower := strings.ToLower(text)
	norm := normalizeMatchText(text)
	for _, d := range devices {
		if dn := normalizeMatchText(d.Name); len([]rune(dn)) >= 2 && strings.Contains(norm, dn) {
			return false
		}
	}
	for _, homeNoun := range []string{"台灯", "灯带", "主灯", "吊灯", "床头灯", "灯", "插座", "开关", "空调", "窗帘", "风扇", "电视", "加湿器", "净化器", "门锁", "推窗器", "传感器", "门磁", "场景", "模式"} {
		if strings.Contains(lower, homeNoun) {
			return false
		}
	}
	for _, target := range []string{"微信", "浏览器", "电脑桌面", "文件夹", "删除文件", "终端命令", "命令行", "powershell", "cmd.exe", "chrome.exe", "运行脚本", "打开应用"} {
		if strings.Contains(lower, target) {
			return true
		}
	}
	return false
}
