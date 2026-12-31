// Package homeharness selects trusted, compiled-in guidance for a single
// household turn. It does not grant capabilities or run arbitrary code.
package homeharness

import (
	"embed"
	"slices"
	"strings"
)

//go:embed skills/*/SKILL.md
var files embed.FS

// Public metadata deliberately excludes internal instructions and selectors.
type Entry struct {
	Name        string   `json:"name"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Example     string   `json:"example"`
	Tools       []string `json:"tools"`
}

type definition struct {
	Entry
	terms []string
	body  string
}

var skills = []definition{
	define("home-check", "离家检查", "离家检查", "check_home", "离家检查 睡前检查 检查全屋 全屋检查 哪些没关 哪些还开 安全检查"),
	define("observations", "查看状态", "客厅灯现在的亮度是多少？", "read inspect readings", "状态 读数 多少 开着 关着 亮着 有没有 开了吗 关了吗 未关 还开 查一下"),
	define("controls", "调节设备", "把客厅灯的亮度调到 60%", "switch control", "打开 关闭 调 亮度 开灯 关灯 风速 开启 色温 音量 温度 拉开 拉上 关掉 熄灭"),
	define("layout", "编辑户型", "画一个 5 米乘 4 米的客厅，放一张茶几和一盏桌灯", "edit layout move", "画 户型 墙 房间 门窗 放在 放张 放一张 放到 摆放 布置 移动 挪 拉伸 旋转 改名 命名 删除 撤销 撤回 导入 对齐"),
	define("routines", "定时流程", "每天 17:00 回家，先开灯再开加湿器", "routine list_routines task_result follow_result", "定时 每天 每日 每周 工作日 周末 到家 回家 流程 预约 自动 任务 明天 分钟后"),
	define("memory", "记忆与提醒", "每天晚上九点提醒我检查厨房电器", "remember remind note", "记住 记得 记忆 提醒 记下 备注 偏好 习惯 通知我"),
}

// Only code registers identifiers, capabilities and trigger phrases. A file
// can supply descriptions and guidance, never new permissions, paths or tools.
func define(name, title, example, tools, terms string) definition {
	data, err := files.ReadFile("skills/" + name + "/SKILL.md")
	if err != nil {
		panic(err)
	}
	raw := strings.ReplaceAll(string(data), "\r\n", "\n")
	header, body, ok := strings.Cut(raw, "\n---\n")
	description, valid := strings.CutPrefix(header, "---\nname: "+name+"\ndescription: ")
	if !ok || !valid || strings.TrimSpace(body) == "" || description == "" || strings.Contains(description, "\n") || len(raw) > 4096 {
		panic("invalid built-in skill: " + name)
	}
	return definition{Entry{name, title, description, example, strings.Fields(tools)}, strings.Fields(terms), strings.TrimSpace(body)}
}

// Turn captures the tools already authorized by the host. Even an explicit
// $skill in user input cannot add a missing tool to this snapshot.
type Turn struct {
	tools        []string
	prompt       string
	explicit     string
	focusItem    int
	resumeLayout bool
	spatial      bool
	explaining   bool
	waiting      bool
}

func New(tools []string, prompt string) Turn {
	t := Turn{tools: slices.Clone(tools), prompt: strings.ToLower(strings.TrimSpace(prompt))}
	if Withdrawn(t.prompt) || awaitingDetails(t.prompt) {
		t.waiting = true
		t.tools = slices.DeleteFunc(t.tools, func(tool string) bool { return tool != "reply" })
		return t
	}
	if !strings.HasPrefix(t.prompt, "$") {
		return t
	}
	t.explicit = strings.Fields(t.prompt)[0]
	// An explicit skill constrains both the advertised schema and the
	// returned proposal. No matching skill (or missing grant) permits only
	// plain conversation. Never treat a second "$..." as an added grant.
	var scope []string
	for _, s := range skills {
		if t.explicit != "$"+s.Name || !slices.ContainsFunc(s.Tools, t.Allows) {
			continue
		}
		scope = s.Tools
		if s.Name == "controls" {
			// A relative adjustment may require one prior observation.
			scope = append(slices.Clone(scope), "read", "readings")
		}
		break
	}
	t.tools = slices.DeleteFunc(t.tools, func(tool string) bool {
		return tool != "reply" && !slices.Contains(scope, tool)
	})
	return t
}
func (t Turn) Tools() []string         { return slices.Clone(t.tools) }
func (t Turn) Allows(tool string) bool { return slices.Contains(t.tools, tool) }

func (t Turn) Catalog() []Entry {
	out := []Entry{}
	for _, s := range skills {
		row := s.Entry
		row.Tools = nil
		for _, tool := range s.Tools {
			if t.Allows(tool) {
				row.Tools = append(row.Tools, tool)
			}
		}
		if len(row.Tools) > 0 {
			out = append(out, row)
		}
	}
	return out
}

// Include only matching instructions in the model's system context. Explicit
// choices win. Limit additional guidance per turn regardless of prompt length.
func (t Turn) Instructions() string {
	var b strings.Builder
	if t.focusItem > 0 {
		b.WriteString(focusGuide(t.focusItem))
	}
	if t.Waiting() {
		if Withdrawn(t.prompt) {
			b.WriteString("\n用户已收回本次请求。只用 reply 回应，不追问，不撤销已有操作，不调用工具。")
			return b.String()
		}
		b.WriteString("\n用户还没说完或已示意暂停。只用 reply 简短回应，保留已经说清的对象，只问还缺的条件。不要猜缺失的参数、执行、复述旧命令或声称已完成。")
		return b.String()
	}
	spatial := t.spatial
	count := 0
	for _, s := range skills {
		if !slices.ContainsFunc(s.Tools, t.Allows) {
			continue
		}
		if t.explicit != "" {
			if t.explicit != "$"+s.Name {
				continue
			}
		} else if !(s.Name == "layout" && t.resumeLayout) && !s.matches(t.prompt) {
			continue
		}
		if count == 0 {
			b.WriteString("\n本轮技能指引。仅限本轮明确提供的工具，未提供的工具不可调用。")
		}
		b.WriteString("\n[" + s.Name + "] " + s.body)
		spatial = spatial || s.Name == "layout"
		count++
		if count == 3 {
			break
		}
	}
	if spatial {
		b.WriteString(spatialGuide)
	}
	if t.explaining {
		b.WriteString(feedbackGuide)
	}
	return b.String()
}
