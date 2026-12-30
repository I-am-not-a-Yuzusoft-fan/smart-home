package policy

import (
	"strings"
	"unicode"
)

var roomSynonymGroups = [][]string{
	{"卧室", "主卧", "次卧", "客卧", "卧房", "睡房"},
	{"卫生间", "洗手间", "厕所", "浴室", "卫浴"},
	{"客厅", "大厅", "起居室"},
	{"阳台", "露台"},
	{"走廊", "过道", "玄关"},
}

var fuzzyStopwords = []string{
	"一下", "这台", "这个", "那个", "一台", "智能", "设备", "机器", "家居", "里面", "里的", "的", "里", "中", "内", "上",
}

type categoryRule struct {
	aliases   []string
	typeKeys  []string
	nameHints []string
}

var deviceCategoryRules = []categoryRule{
	{aliases: []string{"灯", "灯光", "灯具", "照明"}, typeKeys: []string{"light", "lamp"}, nameHints: []string{"灯"}},
	{aliases: []string{"台灯"}, typeKeys: []string{"desk_lamp"}, nameHints: []string{"台灯"}},
	{aliases: []string{"吸顶灯", "主灯", "吊灯"}, typeKeys: []string{"ceiling_light"}, nameHints: []string{"吸顶灯", "主灯", "吊灯"}},
	{aliases: []string{"床头灯"}, typeKeys: []string{"bedside_lamp"}, nameHints: []string{"床头灯"}},
	{aliases: []string{"灯带"}, typeKeys: []string{"light_strip", "strip"}, nameHints: []string{"灯带"}},
	{aliases: []string{"空调", "冷气", "暖气", "空调机", "ac"}, typeKeys: []string{"ac"}, nameHints: []string{"空调"}},
	{aliases: []string{"窗帘", "遮光帘", "布帘", "纱帘"}, typeKeys: []string{"curtain"}, nameHints: []string{"窗帘", "帘"}},
	{aliases: []string{"窗", "窗户", "电动窗", "推窗器"}, typeKeys: []string{"window"}, nameHints: []string{"窗"}},
	{aliases: []string{"净化器", "空气净化器", "空净", "净化"}, typeKeys: []string{"purifier"}, nameHints: []string{"净化"}},
	{aliases: []string{"风扇", "电扇", "落地扇", "电风扇"}, typeKeys: []string{"fan"}, nameHints: []string{"扇"}},
	{aliases: []string{"电视", "电视机", "tv"}, typeKeys: []string{"tv"}, nameHints: []string{"电视"}},
	{aliases: []string{"音箱", "音响", "喇叭", "扬声器"}, typeKeys: []string{"speaker"}, nameHints: []string{"音箱", "音响"}},
	{aliases: []string{"加湿器", "加湿"}, typeKeys: []string{"humidifier"}, nameHints: []string{"加湿"}},
	{aliases: []string{"插座", "插排", "排插", "开关"}, typeKeys: []string{"plug", "socket", "switch"}, nameHints: []string{"插座", "开关"}},
	{aliases: []string{"门锁", "锁", "智能锁"}, typeKeys: []string{"lock"}, nameHints: []string{"门锁", "锁"}},
}

// normalizeMatchText 统一大小写并移除空白与常见标点，用于白名单模糊匹配。
func normalizeMatchText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// stripFuzzyStopwords 在归一化文本上去除常见口语修饰词（如“智能”“的”“这台”）。
func stripFuzzyStopwords(s string) string {
	out := normalizeMatchText(s)
	for _, sw := range fuzzyStopwords {
		out = strings.ReplaceAll(out, sw, "")
	}
	return out
}

// MentionedRoom returns an explicitly named room without relying on the device name as its location.
func MentionedRoom(text string, devices []DeviceSnapshot) string {
	return extractRoomKeyword(text, devices)
}

func extractRoomKeyword(text string, devices []DeviceSnapshot) string {
	normText := normalizeMatchText(text)
	// 1. 优先匹配当前实时白名单中实际存在的房间名（按长度降序，避免短词抢占）
	bestRoom := ""
	bestLen := 0
	for _, d := range devices {
		rn := strings.TrimSpace(d.RoomName)
		if rn == "" {
			continue
		}
		normRN := normalizeMatchText(rn)
		if normRN != "" && strings.Contains(normText, normRN) {
			if n := len([]rune(normRN)); n > bestLen {
				bestLen = n
				bestRoom = rn
			}
		}
	}
	if bestRoom != "" {
		return bestRoom
	}
	// 2. 回退内置常见房间名
	for _, r := range knownRooms {
		if strings.Contains(text, r) {
			return r
		}
	}
	// 3. 回退房间同义词
	for _, group := range roomSynonymGroups {
		for _, alias := range group {
			if strings.Contains(text, alias) {
				return alias
			}
		}
	}
	return ""
}

func extractDeviceKeywordWithDevices(text string, devices []DeviceSnapshot) string {
	normText := normalizeMatchText(text)
	cleanText := stripFuzzyStopwords(text)
	// 1. 优先匹配实时白名单中的具体设备名或类型名（含去“智能”等修饰词后的匹配，如“米家台灯”命中“米家智能台灯”）
	bestMatch := ""
	bestLen := 0
	for _, d := range devices {
		for _, candidate := range []string{d.Name, d.TypeName} {
			cand := strings.TrimSpace(candidate)
			normCand := normalizeMatchText(cand)
			cleanCand := stripFuzzyStopwords(cand)
			if len([]rune(normCand)) >= 2 && strings.Contains(normText, normCand) {
				if n := len([]rune(normCand)); n > bestLen {
					bestLen = n
					bestMatch = cand
				}
			} else if len([]rune(cleanCand)) >= 2 && strings.Contains(cleanText, cleanCand) {
				if n := len([]rune(cleanCand)); n > bestLen {
					bestLen = n
					bestMatch = cleanCand
				}
			}
		}
	}
	if bestMatch != "" {
		return bestMatch
	}
	// 2. 回退内置设备别名
	return extractDeviceKeyword(text)
}

func matchRoom(d DeviceSnapshot, roomQuery string) bool {
	qNorm := normalizeMatchText(roomQuery)
	if qNorm == "" {
		return true
	}
	qClean := stripFuzzyStopwords(roomQuery)
	if qClean == "" {
		qClean = qNorm
	}

	roomNorm := normalizeMatchText(d.RoomName)
	nameNorm := normalizeMatchText(d.Name)

	// 直接或双向包含（例如“书房里”匹配“书房”，“客厅”匹配“大客厅”）
	if roomNorm != "" && (strings.Contains(roomNorm, qNorm) || strings.Contains(qNorm, roomNorm) ||
		strings.Contains(roomNorm, qClean) || strings.Contains(qClean, roomNorm)) {
		return true
	}
	if nameNorm != "" && (strings.Contains(nameNorm, qNorm) || strings.Contains(nameNorm, qClean)) {
		return true
	}

	// 同义房间组匹配（例如“卧室”可匹配“主卧”/“次卧”，“洗手间”匹配“卫生间”）
	for _, group := range roomSynonymGroups {
		qInGroup := false
		for _, alias := range group {
			if strings.Contains(qClean, alias) || strings.Contains(alias, qClean) {
				qInGroup = true
				break
			}
		}
		if !qInGroup {
			continue
		}
		for _, alias := range group {
			if (roomNorm != "" && strings.Contains(roomNorm, alias)) ||
				(nameNorm != "" && strings.Contains(nameNorm, alias)) {
				return true
			}
		}
	}
	return false
}

// MatchDevices 在本地设备白名单中按分级模糊匹配查找目标设备：
// Tier 4 精确/归一化精确 > Tier 3 包含/去修饰词/类别别名 > Tier 2 顺序子序列/编辑距离模糊匹配。
// 始终返回最高命中层级的全部候选（保留多台设备的歧义反问与批量操作语义）。
func MatchDevices(devices []DeviceSnapshot, room, deviceQuery string, batch bool) []DeviceSnapshot {
	qRaw := strings.TrimSpace(deviceQuery)
	qNorm := normalizeMatchText(qRaw)
	qClean := stripFuzzyStopwords(qRaw)

	// 当外部模型未单独拆分 room、而是把房间名拼进 deviceQuery 时，也允许无 room 过滤匹配全名
	if batch && (qRaw == "" || qRaw == "全部设备" || qRaw == "设备" || qRaw == "所有设备" || qRaw == "全部") {
		var out []DeviceSnapshot
		for _, d := range devices {
			if matchRoom(d, room) {
				out = append(out, d)
			}
		}
		return out
	}
	if qNorm == "" {
		return nil
	}

	bestTier := 0
	var matched []DeviceSnapshot
	for _, d := range devices {
		if !matchRoom(d, room) {
			continue
		}
		tier := scoreDeviceMatch(d, qNorm, qClean)
		if tier == 0 {
			continue
		}
		if tier > bestTier {
			bestTier = tier
			matched = matched[:0]
			matched = append(matched, d)
		} else if tier == bestTier {
			matched = append(matched, d)
		}
	}
	return matched
}

func scoreDeviceMatch(d DeviceSnapshot, qNorm, qClean string) int {
	nameNorm := normalizeMatchText(d.Name)
	typeNorm := normalizeMatchText(d.TypeName)
	roomNorm := normalizeMatchText(d.RoomName)
	fullNorm := roomNorm + nameNorm
	fullTypeNorm := roomNorm + typeNorm

	nameClean := stripFuzzyStopwords(d.Name)
	typeClean := stripFuzzyStopwords(d.TypeName)
	fullClean := stripFuzzyStopwords(d.RoomName + d.Name)
	fullTypeClean := stripFuzzyStopwords(d.RoomName + d.TypeName)

	// Tier 4: 精确匹配设备名或「房间+设备名」
	if qNorm == nameNorm || (fullNorm != "" && qNorm == fullNorm) {
		return 4
	}
	if qClean != "" && (qClean == nameClean || (fullClean != "" && qClean == fullClean)) {
		return 4
	}

	// Tier 3: 直接包含、去修饰词包含、双向包含（如“米家台灯1S”命中“台灯”/“米家智能台灯”）或类别别名命中
	if strings.Contains(nameNorm, qNorm) || strings.Contains(typeNorm, qNorm) ||
		strings.Contains(fullNorm, qNorm) || strings.Contains(fullTypeNorm, qNorm) {
		return 3
	}
	if qClean != "" && (strings.Contains(nameClean, qClean) || strings.Contains(typeClean, qClean) ||
		strings.Contains(fullClean, qClean) || strings.Contains(fullTypeClean, qClean)) {
		return 3
	}
	if len([]rune(nameClean)) >= 2 && strings.Contains(qClean, nameClean) {
		return 3
	}
	if len([]rune(typeClean)) >= 2 && strings.Contains(qClean, typeClean) {
		return 3
	}
	if matchDeviceCategory(d, qNorm, qClean) {
		return 3
	}

	// Tier 2: 顺序子序列（如“米台灯”->“米家智能台灯”，“homekit灯”->“HomeKit 台灯”）或编辑距离模糊容错（如“客厅空雕”->“客厅空调”）
	queryTarget := qClean
	if queryTarget == "" {
		queryTarget = qNorm
	}
	qRunes := []rune(queryTarget)
	if len(qRunes) < 2 {
		return 0
	}

	candidates := []string{nameClean, typeClean, fullClean, fullTypeClean}
	for _, cand := range candidates {
		if cand == "" {
			continue
		}
		if isOrderedSubsequence(qRunes, []rune(cand)) {
			return 2
		}
	}
	for _, cand := range []string{nameClean, fullClean, typeClean} {
		if cand == "" {
			continue
		}
		if isFuzzySimilar(qRunes, []rune(cand)) {
			return 2
		}
	}
	return 0
}

func matchDeviceCategory(d DeviceSnapshot, qNorm, qClean string) bool {
	typeKey := strings.ToLower(d.TypeKey)
	nameNorm := normalizeMatchText(d.Name)
	typeNorm := normalizeMatchText(d.TypeName)

	for _, rule := range deviceCategoryRules {
		queryMatchesRule := false
		for _, alias := range rule.aliases {
			if qNorm == alias || qClean == alias {
				queryMatchesRule = true
				break
			}
		}
		if !queryMatchesRule {
			continue
		}
		for _, tk := range rule.typeKeys {
			if strings.Contains(typeKey, tk) {
				return true
			}
		}
		for _, hint := range rule.nameHints {
			if strings.Contains(nameNorm, hint) || strings.Contains(typeNorm, hint) {
				return true
			}
		}
	}
	return false
}

func isOrderedSubsequence(needle, haystack []rune) bool {
	if len(needle) == 0 || len(needle) > len(haystack) {
		return false
	}
	i := 0
	for _, r := range haystack {
		if r == needle[i] {
			i++
			if i == len(needle) {
				return true
			}
		}
	}
	return false
}

func isFuzzySimilar(a, b []rune) bool {
	if len(a) < 2 || len(b) < 2 {
		return false
	}
	// 至少要有共享字符，避免短词/无关词（如“火星激光炮”）被误匹配
	shared := countSharedRunes(a, b)
	if shared == 0 {
		return false
	}
	dist := levenshteinRunes(a, b)
	maxLen := len(a)
	if len(b) > maxLen {
		maxLen = len(b)
	}
	if maxLen <= 2 {
		return dist <= 1 && shared >= 1
	}
	if dist <= 1 && shared >= 2 {
		return true
	}
	sim := 1.0 - float64(dist)/float64(maxLen)
	return sim >= 0.65 && shared >= 2
}

func countSharedRunes(a, b []rune) int {
	seen := make(map[rune]struct{}, len(b))
	for _, r := range b {
		seen[r] = struct{}{}
	}
	count := 0
	counted := make(map[rune]struct{}, len(a))
	for _, r := range a {
		if _, ok := seen[r]; ok {
			if _, dup := counted[r]; !dup {
				counted[r] = struct{}{}
				count++
			}
		}
	}
	return count
}

func levenshteinRunes(a, b []rune) int {
	if len(a) == 0 {
		return len(b)
	}
	if len(b) == 0 {
		return len(a)
	}
	prev := make([]int, len(b)+1)
	curr := make([]int, len(b)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(a); i++ {
		curr[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			del := prev[j] + 1
			ins := curr[j-1] + 1
			sub := prev[j-1] + cost
			m := del
			if ins < m {
				m = ins
			}
			if sub < m {
				m = sub
			}
			curr[j] = m
		}
		prev, curr = curr, prev
	}
	return prev[len(b)]
}
