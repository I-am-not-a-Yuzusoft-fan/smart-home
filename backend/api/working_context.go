package api

import (
	"encoding/json"
	"strings"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
)

// This describes an already discussed placement. It cannot carry prose,
// object IDs, a grant, or a write token. The plan endpoint independently
// verifies the current layout and the device's physical constraints.
type placementContext struct {
	Phase       string `json:"phase"`
	Anchor      *int   `json:"anchor,omitempty"`
	Room        *int   `json:"roomIndex,omitempty"`
	Relation    string `json:"relation,omitempty"`
	Surface     string `json:"surface,omitempty"`
	AgainstWall bool   `json:"againstWall,omitempty"`
}

func (p *placementContext) valid(focus int, c *gen.EditorCanvas) bool {
	if p == nil {
		return true
	}
	if c == nil || c.Items == nil || focus <= 0 || focus > len(*c.Items) ||
		p.Phase != "requested" && p.Phase != "applied" && p.Phase != "blocked" ||
		!validRelation(p.Relation) || p.Surface != "" && p.Surface != "floor" && p.Surface != "tabletop" {
		return false
	}
	if p.Anchor != nil && (*p.Anchor < 1 || *p.Anchor > len(*c.Items) || *p.Anchor == focus) {
		return false
	}
	if p.Room != nil && (*p.Room < 1 || *p.Room > len(c.Rooms)) {
		return false
	}
	if p.Surface == "tabletop" {
		if p.Anchor == nil || p.AgainstWall || p.Relation != "" {
			return false
		}
		key := (*c.Items)[*p.Anchor-1].Key
		return key != nil && surface(*key)
	}
	return p.Anchor != nil || p.Room != nil || p.Relation != "" || p.AgainstWall
}

func (p *placementContext) instructions() string {
	if p == nil {
		return ""
	}
	b, _ := json.Marshal(p)
	return "\nplacementContext=" + string(b) + "。这是与 focusItem 相关的摆放任务。anchor 是参照物序号，不能和操作主体混淆。surface=floor 表示完全离开桌面的地面，tabletop 表示桌面。requested 为本轮请求，blocked 为此前没有完成，applied 为先前已处理的目标，当前实际位置仍以 canvas 为准。补充位置或改口时只替换该条件，不需要用户重说对象。仅纠正指代、抱怨或追问记忆时用 reply 简短复述物品和位置，说明当前状态，不执行或猜测受阻原因。历史任务不授予新的执行权限。"
}

// Recover only a self-reference in a single move already proposed by the
// model. A blocked or past request can never cause an edit on a later turn.
// The browser rechecks the same proposal against the user's current words.
func (p *placementContext) reconcileMove(focus int, e *canvasEdit) {
	if p == nil || p.Phase != "requested" || p.Anchor == nil || e == nil || e.Op != "moveItem" || e.Item <= 0 || e.Near != e.Item ||
		(e.Item != *p.Anchor && e.Item != focus) || e.Onto != 0 || e.DX != 0 || e.DY != 0 || e.RoomIndex != 0 || e.Wall != 0 ||
		p.Relation == "" || p.Relation != e.Relation || p.Surface == "tabletop" || e.AgainstWall != p.AgainstWall {
		return
	}
	e.Item, e.Near, e.OnFloor = focus, *p.Anchor, p.Surface == "floor"
}

// A provider may resolve a colloquial description during a clarification.
// The visible answer has to identify exactly that object. Indexes are valid
// only in this turn, and never authorize an edit, a review or a device call.
func (r *butlerParseRequest) discussionSubject(index int, answer string) int {
	if !r.FullEditor || r.CanvasImage != "" || r.ToolFeedback != "" || r.Canvas == nil || r.Canvas.Items == nil || index < 1 || index > len(*r.Canvas.Items) {
		return 0
	}
	rows := *r.Canvas.Items
	name := strings.TrimSpace(rows[index-1].Name)
	if name == "" || !strings.Contains(answer, name) {
		return 0
	}
	for i, v := range rows {
		other := strings.TrimSpace(v.Name)
		if i+1 != index && other != "" && (other == name || strings.Contains(answer, other) && !strings.Contains(name, other)) {
			return 0
		}
	}
	return index
}

const clarificationGuide = `
口语经常分几次说完，可能有语气词、省略、停顿和改口。分清对象、原来在哪里、要去哪里三个条件，沿用尚未被更正的条件。用户只补位置时以正在讨论的物品为主语，明确改口以最后修正为准。句子中断或有多个解释时只问还缺的条件，不猜操作。如果已辨认唯一物品，询问时可返回 {"reply":"要把书房台灯放在哪里？","subject":2}，subject 为本轮 canvas.items 中的序号，答复必须写出该物品本名。subject 仅作对话线索，不与操作混用。`

func correctingReference(text string) bool {
	if containsAny(text, "移动", "放到", "挪", "摆到", "搬到", "移到", "旋转", "打开", "关闭", "删除", "撤回", "执行", "改名", "添加", "创建") {
		return false
	}
	return containsAny(strings.TrimSpace(text), "记忆", "记不记得", "还记得", "忘记", "我说的", "我指的", "说了是", "刚说过", "弄错了", "认错了")
}

// Build the containment edges from geometry, never from names or a stale
// ordinal supplied by a model. Match the editor's rotated support test.
func projectSupports(c *gen.EditorCanvas, rows []map[string]any) {
	if c.Items == nil {
		return
	}
	mounts := map[string]string{}
	if c.Catalog != nil {
		for _, t := range *c.Catalog {
			switch t.Mount {
			case "floor", "wall", "ceiling":
				mounts[t.Key] = t.Mount
			}
		}
	}
	var surfaces []int
	objects := make([]furnitureMove, len(*c.Items))
	for i, item := range *c.Items {
		if item.Wall != nil {
			rows[i]["surface"] = "wall"
			continue
		}
		if item.Key != nil {
			// Use the editor's mounting metadata, even for non-tabletop items.
			// A freestanding purifier beside a desk is not a desk attachment.
			if m := mounts[*item.Key]; m != "" {
				if m != "floor" || !tabletop(*item.Key) {
					rows[i]["surface"] = m
				}
				if m != "floor" {
					continue
				}
			}
		}
		if item.Key == nil || item.Width == nil || item.Depth == nil || *item.Width <= 0 || *item.Depth <= 0 {
			continue
		}
		objects[i] = furnitureMove{TypeKey: *item.Key, FromX: item.X, FromY: item.Y, Rotation: item.Rotation, box: placedBox{Mount: "floor", Width: *item.Width, Depth: *item.Depth}}
		if surface(*item.Key) {
			surfaces = append(surfaces, i)
		}
	}
	for i, m := range objects {
		if !tabletop(m.TypeKey) {
			continue
		}
		support := 0
		for _, idx := range surfaces {
			if !carries(objects[idx], m) {
				continue
			}
			if support != 0 {
				support = -1
				break
			}
			support = idx + 1
		}
		if support == 0 {
			rows[i]["surface"] = "floor"
		}
		if support > 0 {
			rows[i]["surface"] = "tabletop"
			rows[i]["supportedBy"] = support
		}
	}
}
