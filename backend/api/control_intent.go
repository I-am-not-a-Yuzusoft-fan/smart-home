package api

import (
	"context"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

const controlTargetFeedback = "未执行设备操作。建议的设备与指定的房间、名称或设备类型不符，请补充要控制的房间和设备。"
const controlSettingFeedback = "未执行设备操作。建议的动作或数值与要求不符，请说明要开、关，或把哪项设置调到多少。"
const controlRequestFeedback = "未执行设备操作。本轮没有明确的即时控制请求。如需现在操作，请说明设备和动作。"

// Use only the inventory visible to this turn. Never choose a replacement
// target, borrow a previous index, or infer a room from a device name.
func dotTargetConflict(prompt string, items []agentItem, target agentItem) bool {
	device := func(i agentItem) policy.DeviceSnapshot {
		return policy.DeviceSnapshot{Name: i.Name, RoomName: i.Room, TypeKey: i.TypeKey, TypeName: i.TypeName}
	}
	devices := make([]policy.DeviceSnapshot, 0, len(items))
	for _, i := range items {
		if i.Kind == "device" {
			devices = append(devices, device(i))
		}
	}
	return controlTargetConflict(prompt, devices, device(target))
}

func chatControlFeedback[K comparable](prompt string, visible map[K]policy.DeviceSnapshot, target policy.DeviceSnapshot, key string, value any) string {
	if controlTargetConflict(prompt, slices.Collect(maps.Values(visible)), target) {
		return controlTargetFeedback
	}
	var lo, hi *float64
	for _, c := range target.Capabilities {
		if c.Key == key {
			lo, hi = c.Min, c.Max
			break
		}
	}
	if controlSettingConflict(prompt, target.TypeKey, key, value, lo, hi) {
		return controlSettingFeedback
	}
	return ""
}

// Only a stated destination is an absolute number. A model number, a room
// number and the delta in "降低 10%" do not set an absolute target.
const controlNumber = `([+-]?[0-9]+(?:\.[0-9]+)?|[零一二两三四五六七八九十][零一二两三四五六七八九十百千万]*)`
const controlUnit = `(%|℃|°c|摄氏度|度|k|档|挡|级)`

var controlAmount = regexp.MustCompile(`(?:调[整高低亮暗]?到|调至|调成|设置?[为成到]|改[成为到]|开到|拉到|(?:亮度|温度|色温|音量|开合度|开启度|开度)为?|百分之)` + controlNumber + controlUnit + "?")
var controlShortAmount = regexp.MustCompile(`(?:灯|空调|窗帘|电视|风扇|^)` + controlNumber + controlUnit)

// Scan fractions before integer tokens. The 一 of 一半 or 一成 isn't a
// request for brightness 1. Relative halves need a verified live baseline.
var partLevel = regexp.MustCompile(`([一二两三四五六七八九十1-9])成(半)?`)
var halfRelative = regexp.MustCompile(`(?:当前|原[来先]?|现在|刚才|现有)(?:的?(?:值|亮度|音量|开度))?的?一半|减半|(?:减|降|低|小|暗)(?:少|低)?一半`)

// Relative percentages require a current numeric reading for the same
// device. Never silently round a half step to a different level.
func validRelativeHalf(prompt, key string, before, value any) bool {
	if !halfRelative.MatchString(actionText(prompt)) {
		return true
	}
	current, have := before.(float64)
	proposed, number := value.(float64)
	return (key == "brightness" || key == "position" || key == "volume") && have && number && current >= 0 && current <= 100 && proposed == current/2
}

func (s *Server) relativeHalfConflict(ctx context.Context, home *uuid.UUID, prompt, id, key string, value any) bool {
	if !halfRelative.MatchString(actionText(prompt)) {
		return false
	}
	// Read again after model I/O. A previous assistant sentence, a remembered
	// percentage or a similar item's value is not a usable baseline.
	if home != nil && s.db() != nil {
		records, err := s.readForModel(ctx, *home, id)
		if err != nil {
			return true
		}
		for _, r := range records {
			if r.Key == key {
				before, _ := sharedReading(key, r.Value)
				return !validRelativeHalf(prompt, key, before, value)
			}
		}
		return true
	}
	return !validRelativeHalf(prompt, key, s.editorReadings(ctx)[id][key], value)
}

const relativeHalfFeedback = "未执行调节。我没能用这台设备的最新读数核实减半后的数值。你也可以直接指定目标百分比。"

func fractionAmount(text string) (float64, bool) {
	if halfRelative.MatchString(text) {
		return 0, false
	}
	if strings.Contains(text, "一半") {
		return 50, true
	}
	if m := partLevel.FindStringSubmatch(text); m != nil {
		n, ok := controlLevel(m[1])
		if ok {
			n *= 10
			if m[2] != "" {
				n += 5
			}
			return n, true
		}
	}
	return 0, false
}

var controlPowerOn = regexp.MustCompile(`打开|开启|开机|点亮|拉开|全开|解锁|(?:^|请|帮我|给我|现在|立即|马上)开|开(?:灯|风扇|空调|窗帘|电视|一下|[了吧]?$)`)
var controlPowerOff = regexp.MustCompile(`关闭|关掉|关上|关机|熄灭|拉上|全关|上锁|锁上|(?:^|请|帮我|给我|现在|立即|马上)关|关(?:灯|风扇|空调|窗帘|电视|一下|[了吧]?$)`)
var controlAdjustment = regexp.MustCompile(`调[整高低亮暗大小快慢暖冷强弱节至到为成速]|切换|设置|设[为到成]|改[为到成]|降[低到]|提[高升]|增[加大]|减[少小]|[高低大亮暗小暖冷快慢强弱](?:一?点儿?|一些)|最[大亮小暗高低强弱]|静音|[高低中]速`)
var englishControl = regexp.MustCompile(`(?i)\b(?:dim|brighten|increase|decrease|set)\b`)
var englishOn = regexp.MustCompile(`(?i)\b(?:(?:turn|switch) on|open|unlock)\b`)
var englishOff = regexp.MustCompile(`(?i)\b(?:(?:turn|switch) off|close|lock)\b`)
var controlReport = regexp.MustCompile(`(?:已经?|正在|处于|原来|目前|现在是|现在的)[^,。;!?]*|(?:现在|刚才|刚刚)[^,。;!?]*(?:了|着)|(?:开|关|开着|关着)的$`)
var shortControl = regexp.MustCompile(`^(?:请|帮我|给我|现在|立即|马上)?[开关]([^,。;!?]+)`)
var controlQualifier = regexp.MustCompile(`^(?:米家|小米|mijia|xiaomi|homekit|苹果|模拟|仿真|普通|真机)的?(?:智能)?`)
var controlClasses = []string{"台灯", "吸顶灯", "主灯", "床头灯", "灯带", "灯", "空调", "风扇", "落地扇", "电扇", "加湿器", "净化器", "电视", "窗帘", "电动窗", "推窗器", "门锁", "插座"}
var modeDestination = regexp.MustCompile(`(?:调[整]?|改|切换|换|设置?)[到成至为](制冷|制热|送风)`)

// Tools cannot supply the user's authorization. Require a control verb,
// a requested level, or a relative adjustment in the current turn.
func requestsControl(prompt, name string) bool {
	text := strings.TrimRight(actionText(prompt), "。!?")
	if !strings.Contains(text, "把") {
		text = controlReport.ReplaceAllString(text, "")
	}
	text = strings.ReplaceAll(text, "开关", "")
	if halfRelative.MatchString(text) || containsAny(text, "一半亮度", "一半音量", "亮度一半", "开到一半", "开一半", "开半扇") {
		return true
	}
	if controlAdjustment.MatchString(text) || controlAmount.MatchString(text) || controlShortAmount.MatchString(text) ||
		englishControl.MatchString(prompt) || englishOn.MatchString(prompt) || englishOff.MatchString(prompt) {
		return true
	}
	// 开 or 关 alone at the start may be part of a different word. Short
	// commands need an object or a recognized action such as 关闭.
	if m := shortControl.FindStringSubmatch(text); m != nil && !containsAny(text, "开启", "开机", "关闭", "关掉", "关上", "关机") {
		obj := m[1]
		room := policy.MentionedRoom(obj, nil)
		if room != "" && strings.HasPrefix(obj, room) {
			obj = strings.TrimLeft(strings.TrimPrefix(obj, room), "里的")
		}
		if name != "" && strings.HasPrefix(obj, controlText(name)) {
			return true
		}
		obj = controlQualifier.ReplaceAllString(obj, "")
		return name != "" && strings.HasPrefix(obj, controlText(name)) || slices.Contains(controlClasses, obj) ||
			containsAny(obj, "它", "一下", "这台", "那台", "这个", "那个")
	}
	return controlPowerOn.MatchString(text) || controlPowerOff.MatchString(text)
}

// Only short, unambiguous Chinese levels (0–100) are compared. Do not
// truncate a larger number to a prefix such as 三 in 三千.
func controlLevel(raw string) (float64, bool) {
	if n, err := strconv.ParseFloat(raw, 64); err == nil {
		return n, true
	}
	if raw == "一百" {
		return 100, true
	}
	digit := func(s string) int {
		if s == "两" {
			return 2
		}
		return slices.Index(strings.Split("零一二三四五六七八九", ""), s)
	}
	tens, units, hasTen := strings.Cut(raw, "十")
	if !hasTen {
		n := digit(raw)
		return float64(n), n >= 0
	}
	a, b := 1, 0
	if tens != "" {
		a = digit(tens)
	}
	if units != "" {
		b = digit(units)
	}
	return float64(a*10 + b), a > 0 && b >= 0
}

// A proposal can still be interpreted by the model when the user is vague.
// These constraints only veto a conflicting proposal. No default values are
// manufactured here (in particular, "调亮一点" has no numeric target).
func controlSettingConflict(prompt, kind, key string, value any, lo, hi *float64) bool {
	text := actionText(prompt)
	// An observed condition may precede the request, e.g. 现在温度高，打开风扇.
	for _, clause := range strings.FieldsFunc(text, func(r rune) bool { return strings.ContainsRune(",。;!?", r) }) {
		if controlPowerOn.MatchString(clause) || controlPowerOff.MatchString(clause) || controlAmount.MatchString(clause) {
			text = clause
		}
	}
	var unit string
	if n, ok := fractionAmount(text); ok {
		if value != n || (key != "brightness" && key != "position" && key != "volume") {
			return true
		}
		unit = "%"
		// Keep validating the requested capability and any other numbers.
		text = partLevel.ReplaceAllString(strings.ReplaceAll(text, "一半", ""), "")
	}
	amounts := controlAmount.FindAllStringSubmatch(text, 2)
	if len(amounts) == 0 {
		amounts = controlShortAmount.FindAllStringSubmatch(text, 2)
	}
	if len(amounts) == 1 {
		unit = amounts[0][2]
		if strings.HasPrefix(amounts[0][0], "百分之") {
			unit = "%"
		}
		// Fan levels can be enums. The mapping of a numbered level to
		// an option is device-specific, so only compare numeric values.
		_, enum := value.(string)
		grade := unit == "档" || unit == "挡" || unit == "级"
		if n, ok := controlLevel(amounts[0][1]); ok && !(grade && enum) && value != n {
			return true
		}
	} else if len(amounts) == 0 {
		maximum, minimum := containsAny(text, "最大", "最高", "最亮"), containsAny(text, "最小", "最低", "最暗")
		if maximum != minimum && (maximum && hi != nil && value != *hi || minimum && lo != nil && value != *lo) {
			return true
		}
	}
	switch {
	case containsAny(text, "色温") || unit == "k":
		return key != "color_temp"
	case containsAny(text, "亮度", "调亮", "调暗", "亮点", "暗点", "亮一点", "暗一点", "最亮", "最暗"):
		return key != "brightness"
	case containsAny(text, "音量", "静音"):
		return key != "volume"
	case containsAny(text, "开合度", "开启度", "开度"):
		return key != "position"
	case containsAny(text, "温度") || unit == "℃" || unit == "°c" || unit == "摄氏度" || unit == "度":
		return key != "target_temp"
	case kind == "ac" && containsAny(text, "制冷", "制热", "送风", "模式"):
		if key != "mode" {
			return true
		}
		// From X to Y names two modes, but only Y is the requested value.
		mode := controlMention(text, []string{"制冷", "制热", "送风"})
		if matches := modeDestination.FindAllStringSubmatch(text, 2); len(matches) == 1 {
			mode = matches[0][1]
		}
		want := map[string]string{"制冷": "cool", "制热": "heat", "送风": "fan"}[mode]
		return want != "" && value != want
	case containsAny(text, "风速", "调速", "高速", "中速", "低速") || kind == "fan" && containsAny(text, "档", "挡", "级", "调快", "调慢"):
		if key != "speed" && key != "fan_speed" {
			return true
		}
		// Compare explicit speed labels only when the option is understood.
		if value == "low" || value == "mid" || value == "high" {
			return strings.Contains(text, "高速") && value != "high" ||
				strings.Contains(text, "中速") && value != "mid" ||
				strings.Contains(text, "低速") && value != "low"
		}
		return false
	case unit == "%":
		return key != "brightness" && key != "position" && key != "volume"
	case len(amounts) == 1:
		return false
	}
	// "开关" is a noun. A request to adjust its value may have another verb.
	text = strings.ReplaceAll(text, "开关", "")
	on := controlPowerOn.MatchString(text) || englishOn.MatchString(prompt)
	off := controlPowerOff.MatchString(text) || englishOff.MatchString(prompt)
	if on == off {
		return false
	}
	switch key {
	case "on", "power":
		return value != on
	case "position":
		if containsAny(text, "全开", "全部打开", "完全打开") {
			return value != float64(100)
		}
		if containsAny(text, "全关", "全部关闭", "完全关闭") {
			return value != float64(0)
		}
		return on && value == float64(0) || off && value == float64(100)
	case "locked":
		return value != off
	default:
		return true
	}
}

// A final particle softens a 把 instruction. Keep the distinction from
// “灯关了吧？” where a user is asking about the current state.
func actionText(prompt string) string {
	text := controlText(prompt)
	if strings.Contains(text, "把") && !strings.Contains(text, "?") {
		text = strings.TrimSuffix(strings.TrimRight(text, "。!"), "吧")
	}
	return text
}

func controlText(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		if r >= '！' && r <= '～' {
			r -= '！' - '!'
		}
		return unicode.ToLower(r)
	}, text)
}

// A name contained in another name ("灯", "台灯", "书房台灯") does
// not designate a second target. Separate mentions are not a unique hint.
func controlMention(text string, labels []string) string {
	var best string
	for _, label := range labels {
		if len(label) > len(best) && strings.Contains(text, label) {
			best = label
		}
	}
	if best == "" {
		return ""
	}
	rest := strings.ReplaceAll(text, best, " ")
	for _, label := range labels {
		if label != "" && strings.Contains(rest, label) {
			return ""
		}
	}
	return best
}

func controlTargetConflict(prompt string, devices []policy.DeviceSnapshot, target policy.DeviceSnapshot) bool {
	text := controlText(prompt)
	// A shared class or nickname cannot authorize crossing between a
	// simulator and a physical integration. Use registered type keys only.
	mi := requiresMijiaBinding(target.TypeKey)
	homekit := unscopedTypeKey(target.TypeKey) == "homekit_desk_lamp"
	if containsAny(text, "模拟", "仿真", "普通台灯", "普通灯") && (mi || homekit) ||
		containsAny(text, "米家", "小米", "mijia", "xiaomi") && !mi ||
		containsAny(text, "homekit", "苹果台灯", "苹果家庭") && !homekit ||
		strings.Contains(text, "真机") && !mi && !homekit {
		return true
	}
	var names []string
	for _, d := range devices {
		if name := controlText(d.Name); utf8.RuneCountInString(name) > 1 {
			names = append(names, name)
		}
	}
	name := controlMention(text, names)
	room := controlText(policy.MentionedRoom(text, devices))
	if room != "" && room != controlText(target.RoomName) && policy.MentionedRoom(strings.ReplaceAll(text, room, ""), devices) == "" {
		// Real room labels take precedence over room synonyms. A fallback
		// like 玄关 in a device called 玄关灯 need not be a room at all.
		for _, d := range devices {
			if room == controlText(d.RoomName) {
				return true
			}
		}
		if !strings.Contains(name, room) && len(policy.MatchDevices([]policy.DeviceSnapshot{{RoomName: target.RoomName}}, room, "", true)) == 0 {
			return true
		}
	}
	if name != "" && name == controlText(target.Name) {
		return false
	}
	// Type keys remain usable after a rename. A generic light is compatible
	// with every lamp class, but a desk lamp and a ceiling light differ.
	if name != "" && !slices.Contains(controlClasses, name) {
		return true
	}
	category := controlMention(text, controlClasses)
	if category == "" || strings.Contains(controlText(target.Name), category) || strings.Contains(controlText(target.TypeName), category) {
		return false
	}
	// Only match the type key here. Fuzzy single-character edits in
	// names would otherwise make 主灯 a match for 台灯.
	return len(policy.MatchDevices([]policy.DeviceSnapshot{{TypeKey: target.TypeKey}}, "", category, false)) == 0
}
