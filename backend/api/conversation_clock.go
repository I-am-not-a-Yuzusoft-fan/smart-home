package api

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

// Keep the three distinct anchors in sync with intent.ts and routines.ts.
// A bare minute inherits the residential hour, a duration adds elapsed time,
// and an explicit calendar date must never silently move into the future.
const clockAmount = `[0-9零一二两三四五六七八九十百千万]+`
const clockSpan = `(?:(` + clockAmount + `)个?(半)?小时(?:(` + clockAmount + `)分钟?)?|半个?小时|(` + clockAmount + `)分钟?)`
const clockMinute = `半|` + clockAmount + `[分刻]|[一二两三四五六七八九]?十[一二两三四五六七八九]?|零[一二三四五六七八九]|[0-9]+`

var (
	minuteReference = regexp.MustCompile(`(?:^|等到|到|在|[,。]|(?:本|[这下]一?个?|每个?)小时的?|请你?|帮我|给我|麻烦你?|定时任务|那就?|然后)(` + clockAmount + `)分(?:的时候|时候|时|[,。]|把|请|帮我|关|开|拉|打开|启动|熄灭|执行|提醒|再把|准时)`)
	minuteWord      = regexp.MustCompile(clockAmount + `分`)
	clockHundred    = regexp.MustCompile(`^([一二两三四五六七八九])百(零[一二两三四五六七八九]|[一二两三四五六七八九]十[一二两三四五六七八九]?)?$`)
	fromNow         = regexp.MustCompile(`^从现在(?:起|开始)(?:计时)?[,。]?`)
	explicitMinute  = regexp.MustCompile(clockAmount + `分(?:的时候|时候|时)`)
	immediateStep   = regexp.MustCompile(`(?:现在|马上|立即|立刻|赶紧)(?:就|先|再|请|帮我|给我)*(?:(?:把|将)[^,。;!?]{1,40})?(?:开|关|拉开|拉上|打开|启动|停止|熄灭)`)
	delayReference  = regexp.MustCompile(`(?:再?过|等)?` + clockSpan + `(?:之|以)?后|再?过` + clockSpan)
	spanReference   = regexp.MustCompile(clockSpan)
	durationUnit    = regexp.MustCompile(`[0-9零一二两三四五六七八九十百千万半]+个?半?(?:分钟|小时|秒钟?|刻钟)`)
	partialDuration = regexp.MustCompile(`[.负-]$`)
	dayReference    = regexp.MustCompile(`明天|今天|后天|\d{4}-\d{2}-\d{2}`)
	repeatReference = regexp.MustCompile(`每天|每日|工作日|周末|星期|礼拜|每周|周[一二三四五六日天1-7]`)
	timeReference   = regexp.MustCompile(`(?:(凌晨|上午|早上|早晨|清晨|早|中午|正午|下午|午后|晚上|傍晚|晚间|夜间|夜里|晚)的?)?(` + clockAmount + `)(?::(\d+)分?|[点时](?:过)?(` + clockMinute + `)?钟?整?)`)
	clockWords      = strings.NewReplacer("今晚", "今天晚上", "明晚", "明天晚上", "明早", "明天早上", "每晚", "每天晚上", "每早", "每天早上")
)

func clockText(prompt string) string {
	text := relativeAmount.ReplaceAllString(controlText(prompt), "$1")
	return clockWords.Replace(fromNow.ReplaceAllString(strings.TrimPrefix(text, "$routines"), ""))
}

func hasDeferredTime(prompt string) bool {
	text := clockText(prompt)
	return deferredControl.MatchString(text) || deferredControl.MatchString(relativeAmount.ReplaceAllString(prompt, "$1")) ||
		dayReference.MatchString(text) || timeReference.MatchString(text) || minuteReference.MatchString(text) ||
		explicitMinute.MatchString(text) || delayReference.MatchString(text) || durationUnit.MatchString(text)
}

const clockVerb = `(?:打开|开启|启动|拉开|全开|关闭|关掉|关上|关停|停止|熄灭|拉上|全关|开|关)`

var (
	clockLead         = regexp.MustCompile(`^(?:[,。!]|请你?|麻烦你?|帮我|给我|那就?|然后|你|设置|一个|定时(?:任务)?|准时|执行|等到|在|到|的时候|时候?|先|再|把|将|自动)+`)
	clockTail         = regexp.MustCompile(`(?:一下|吧|了|仅一次|只执行一次|[,。!])+$`)
	clockHourFragment = regexp.MustCompile(`(?:(?:本|[这下]一?个?|每个?)小时的?)?` + clockAmount + `分`)
	clockVerbStart    = regexp.MustCompile(`^` + clockVerb)
	clockVerbEnd      = regexp.MustCompile(clockVerb + `$`)
	clockCompound     = regexp.MustCompile(`[,;。!]|(?:随后|然后|接着|再|同时|并且|并|和|以及|、)(?:把|将)?` + clockVerb)
)

// Only extract a direction for an independently verified time. Treat a
// room or device name as a noun, even when it contains a power verb.
// This never identifies a device, validates a proposal or authorizes action.
func clockActionText(prompt string) string {
	body := clockText(prompt)
	if readOnlyRequest(body) || reminderRequest(body) || containsAny(body, "吗", "?", "别", "不要", "不用", "取消", "假如", "如果") {
		return ""
	}
	for _, token := range []*regexp.Regexp{dayReference, delayReference, timeReference, clockHourFragment, clockLead, clockTail} {
		body = token.ReplaceAllString(body, "")
	}
	if body == "" || clockCompound.MatchString(body) {
		return ""
	}
	start, end := clockVerbStart.FindString(body), clockVerbEnd.FindString(body)
	if strings.HasPrefix(body, "开关") || strings.HasPrefix(body, "关灯器") || strings.HasPrefix(body, "开灯器") {
		start = ""
	}
	if strings.HasSuffix(body, "玄关") || strings.HasSuffix(body, "开关") {
		end = ""
	}
	if start != "" && end != "" && start != end {
		return ""
	}
	if start == "" {
		start = end
	}
	if start == "" || body == start {
		return ""
	}
	if strings.Contains(start, "开") || start == "启动" {
		return "打开"
	}
	return "关闭"
}

type clockReference struct {
	Date   string `json:"date"`
	Minute int    `json:"minute"`
	Clock  string `json:"clock"`
}

func clockNumber(raw string) int {
	if raw == "" {
		return 0
	}
	if m := clockHundred.FindStringSubmatch(raw); m != nil {
		return 100*clockNumber(m[1]) + clockNumber(m[2])
	}
	if strings.HasPrefix(raw, "零") && len([]rune(raw)) == 2 {
		raw = strings.TrimPrefix(raw, "零")
	}
	n, ok := controlLevel(raw)
	if !ok || n < 0 || n > 10080 {
		return -1
	}
	return int(n)
}

func durationMinutes(token string) int {
	m := spanReference.FindStringSubmatch(token)
	if m == nil {
		return 0
	}
	hours, minutes := clockNumber(m[1]), clockNumber(m[3]+m[4])
	if hours < 0 || minutes < 0 || (m[3] != "" && (m[2] != "" || minutes >= 60)) {
		return 0
	}
	total := hours*60 + minutes
	if strings.Contains(token, "半") {
		total += 30
	}
	return total
}

// Only a following spoken hour can inherit the previous afternoon, noon or
// evening period. A colon-delimited clock instead supplies its own hour.
func clockPeriod(m []string, previous string) string {
	switch m[1] {
	case "早上", "早晨", "清晨", "早":
		return "上午"
	case "正午":
		return "中午"
	case "午后":
		return "下午"
	case "傍晚", "晚间", "夜间", "夜里", "晚":
		return "晚上"
	case "":
		h := clockNumber(m[2])
		if m[3] == "" && h > 0 && h <= 12 && previous != "上午" && previous != "凌晨" {
			return previous
		}
	}
	return m[1]
}

func clockReading(m []string, period string) (int, int, bool, string) {
	h, minute := clockNumber(m[2]), clockNumber(strings.TrimRight(m[3]+m[4], "分刻"))
	if m[4] == "半" {
		minute = 30
	} else if strings.HasSuffix(m[4], "刻") {
		minute *= 15
	}
	if h < 0 || h > 23 || minute < 0 || minute > 59 || len(m[3]) > 2 {
		return 0, 0, false, "请说明有效的小时和分钟。"
	}
	if period == "上午" && h == 12 {
		return 0, 0, false, "请说明是中午十二点，还是凌晨零点。"
	}
	const conflict = "时段与小时不符，请用 24 小时制说明执行时间。"
	midnight := period == "晚上" && (h == 12 || h == 0)
	switch period {
	case "中午":
		// 中午十一点半 is 11:30 but 中午一点半 is 13:30.
		if h == 1 || h == 2 {
			h += 12
		}
		if h < 11 || h > 14 {
			return 0, 0, false, conflict
		}
	case "晚上":
		if midnight {
			h = 0
		} else {
			if h < 12 {
				h += 12
			}
			if h < 17 {
				return 0, 0, false, conflict
			}
		}
	case "下午":
		if h > 18 {
			return 0, 0, false, conflict
		}
		if h < 12 {
			h += 12
		}
	case "上午", "凌晨":
		if h > 12 {
			return 0, 0, false, conflict
		}
		if period == "凌晨" && h == 12 {
			h = 0
		}
	}
	return h, minute, midnight, ""
}

func absoluteReference(now time.Time, date string, m []string) (time.Time, string) {
	h, minute, midnight, reason := clockReading(m, clockPeriod(m, ""))
	if reason != "" {
		return time.Time{}, reason
	}
	// Match spokenMinute in the editor. A bare spoken hour this afternoon
	// can still refer to today. Never reinterpret a literal 24-hour clock.
	if (date == "" || date == "今天") && now.Hour() >= 12 && m[1] == "" && m[3] == "" &&
		!strings.HasPrefix(m[2], "0") && !strings.HasPrefix(m[2], "零") &&
		h > 0 && h < 12 && (h+12)*60+minute > now.Hour()*60+now.Minute() {
		h += 12
	}
	day := now
	switch date {
	case "":
		if h*60+minute < now.Hour()*60+now.Minute() {
			day = now.AddDate(0, 0, 1)
		}
	case "今天":
	case "明天":
		day = now.AddDate(0, 0, 1)
	case "后天":
		day = now.AddDate(0, 0, 2)
	default:
		var err error
		day, err = time.ParseInLocation(time.DateOnly, date, now.Location())
		if err != nil {
			return time.Time{}, "这个日期无效，请说明一个有效的执行日期。"
		}
	}
	if midnight && date != "" {
		day = day.AddDate(0, 0, 1)
	}
	at := time.Date(day.Year(), day.Month(), day.Day(), h, minute, 0, 0, now.Location())
	if at.Hour() != h || at.Minute() != minute || !at.After(now) {
		return time.Time{}, fmt.Sprintf("住宅现在是 %s，请明确一个将来的执行时刻。", now.Format("2006-01-02 15:04"))
	}
	return at, ""
}

func (j *inferenceJob) clockReference() (*clockReference, string) {
	p := clockText(j.in.Prompt)
	if j.in.Mode != "dot" || j.data.Now.IsZero() || j.revisingRoutine() {
		return nil, ""
	}
	now := j.data.Now
	dates := dayReference.FindAllString(p, -1)
	date := ""
	for _, d := range dates {
		if date != "" && d != date {
			return nil, "一个任务只能使用同一日期，请分开安排。"
		}
		date = d
	}
	recurring := repeatReference.MatchString(p)
	body := repeatReference.ReplaceAllString(dayReference.ReplaceAllString(p, ""), "")
	if recurring && date != "" {
		return nil, "一个任务只能使用同一日期和周期，请分开安排。"
	}
	clocks := timeReference.FindAllStringSubmatch(body, -1)
	minutes := minuteReference.FindAllStringSubmatch(body, 2)
	delays := delayReference.FindAllString(body, 2)
	if (recurring || date != "" || len(clocks)+len(minutes)+len(delays) > 0) && immediateStep.MatchString(body) {
		return nil, "请把即时控制和定时任务分开说明。还没有执行任何操作。"
	}
	// The scheduler has one calendar per routine. “工作日晚上十二点”
	// falls on Tuesday through Saturday, not Monday through Friday.
	if recurring || len(clocks) > 1 {
		previous := -1
		period := ""
		for _, mark := range clocks {
			period = clockPeriod(mark, period)
			h, _, midnight, reason := clockReading(mark, period)
			if reason != "" {
				return nil, reason
			}
			if midnight && containsAny(p, "工作日", "周末", "周一到周五") {
				return nil, "晚上十二点已是次日，可能改变工作日或周末的范围。请说明是哪一天的凌晨，或指定日期。"
			}
			if previous >= 12 && h < 12 && (mark[1] != "" || mark[3] != "" || h == 0) && !containsAny(p, "每天", "每日") {
				return nil, "前后步骤可能跨越午夜。请分成两个任务，并分别说明日期和时刻。"
			}
			previous = h
		}
	}
	var at time.Time
	switch {
	case len(minutes) > 0:
		if recurring || (date != "" && date != "今天") || containsAny(p, "每小时", "每个小时") || len(minuteWord.FindAllString(body, 2)) > 1 || len(delays) > 0 || len(clocks) > 0 {
			return nil, "请分别说明每一步的完整时刻。"
		}
		n := clockNumber(minutes[0][1])
		if n < 0 || n > 59 {
			return nil, "分钟应在 0 到 59 之间。请说一下完整的时刻。"
		}
		delta := n - now.Minute()
		if strings.HasPrefix(minutes[0][0], "下") {
			delta += 60
		}
		if delta <= 0 {
			return nil, fmt.Sprintf("住宅现在是 %s，本小时的 %02d:%02d 已到。你想安排在哪个时刻？", now.Format("15:04"), now.Hour(), n)
		}
		at = now.Add(time.Duration(delta) * time.Minute)
		if date == "今天" && at.Format(time.DateOnly) != now.Format(time.DateOnly) {
			return nil, "下个小时已是明天，请确认执行日期和时刻。"
		}
	case len(clocks) == 0 && explicitMinute.MatchString(body):
		return nil, "请说明完整的执行时刻。"
	case len(delays) > 0:
		prefix, rest, _ := strings.Cut(body, delays[0])
		if recurring || date != "" || len(delays) > 1 || len(clocks) > 0 || partialDuration.MatchString(prefix) || durationUnit.MatchString(prefix+rest) {
			return nil, "请指定一个有效的延迟时间，或直接填写执行日期和时刻。"
		}
		n := durationMinutes(delays[0])
		if n <= 0 || n > 10080 {
			return nil, "请说明要延迟多少分钟，或直接说执行时刻。"
		}
		at = now.Add(time.Duration(n) * time.Minute)
	case len(clocks) == 0 && durationUnit.MatchString(body) && !containsAny(p, "提前", "推迟"):
		return nil, "请说明几分钟后执行，或指定完整时刻。定时任务精确到分钟。"
	case len(clocks) == 1 && !recurring:
		// A scene's arrival time or an offset isn't necessarily an action time.
		if containsAny(p, "到家", "回家", "出门", "离家", "提前", "推迟", "左右", "之前", "之后", "以后", "每小时", "下个小时") {
			return nil, ""
		}
		var reason string
		at, reason = absoluteReference(now, date, clocks[0])
		if reason != "" {
			return nil, reason
		}
	default:
		return nil, ""
	}
	return &clockReference{at.Format(time.DateOnly), at.Hour()*60 + at.Minute(), at.Format("15:04")}, ""
}
