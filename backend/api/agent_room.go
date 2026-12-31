package api

import (
	"math"
	"slices"
)

// A room instruction carries dimensions and intentions, never database IDs.
// Both the local command and the model go through the same geometry builder.
type roomInstruction struct {
	Name      string          `json:"name"`
	Kind      string          `json:"kind,omitempty"`
	Width     int             `json:"widthCm,omitempty"`
	Depth     int             `json:"depthCm,omitempty"`
	Area      float64         `json:"areaM2,omitempty"`
	Furniture []roomFurniture `json:"furniture,omitempty"`
}

type roomFurniture struct {
	Name     string   `json:"name"`
	Type     string   `json:"typeKey"`
	X        *float64 `json:"x,omitempty"`
	Y        *float64 `json:"y,omitempty"`
	Rotation float64  `json:"rotation,omitempty"`
	On       string   `json:"on,omitempty"`
}

func canFurnish(key string) bool {
	return slices.Contains([]string{"bed", "desk", "table", "sofa", "wardrobe", "lamp", "desk_lamp", "ceiling_light", "fan", "purifier"}, key)
}

func (spec roomInstruction) compose(plan agentPlan) (agentPlan, error) {
	bad := func(message string) (agentPlan, error) { return agentPlan{}, agentInvalid(message) }
	if !plan.Automatic || plan.Append || len(plan.Walls)+len(plan.Items)+len(plan.Rooms) > 0 {
		return bad("从零绘制需要空白草稿，不会替换已有图纸。")
	}
	if !validLabel(spec.Name, 24) || len(spec.Furniture) > 100 {
		return bad("请提供房间名称，单次最多放置 100 件物品。")
	}
	if spec.Kind == "" {
		spec.Kind = roomKind(spec.Name)
	}
	w, h := spec.Width, spec.Depth
	if spec.Area != 0 {
		if spec.Area < 1 || spec.Area > 2500 || w != 0 || h != 0 {
			return bad("请提供长宽或面积中的一种。")
		}
		// A near-square 5:4 plan for area-only requests. Show the resulting
		// integer dimensions in the preview, never imply a measured aspect ratio.
		w = min(5000, int(math.Round(math.Sqrt(spec.Area*12500))))
		h = int(math.Round(spec.Area * 10000 / float64(w)))
	}
	if w < 100 || h < 100 || w > maxCoordinate || h > maxCoordinate {
		return bad("房间每边应在 1 至 50 米之间。")
	}
	plan.Walls = []agentWall{
		{BX: w, Thickness: 12, Openings: []agentOpening{}},
		{AX: w, BX: w, BY: h, Thickness: 12, Openings: []agentOpening{}},
		{AY: h, BX: w, BY: h, Thickness: 12, Openings: []agentOpening{}},
		{BY: h, Thickness: 12, Openings: []agentOpening{}},
	}
	_, out, err := validateAgentPlan(plan.Walls)
	if err != nil || len(out.Rings) != 1 {
		return bad("未能生成闭合房间，请检查尺寸。")
	}
	plan.Rooms = []roomHint{{Hash: out.Rings[0].Hash, Name: spec.Name, Kind: spec.Kind}}
	positions := make(map[string]draftObject)
	for _, i := range spec.Furniture {
		if !canFurnish(i.Type) || !validLabel(i.Name, 48) || positions[i.Name].Name != "" || (i.X == nil) != (i.Y == nil) || math.Abs(i.Rotation) > 360 {
			return bad("物品类型、名称或朝向无效。请使用唯一名称，坐标需成对提供。")
		}
		obj := draftObject{Name: i.Name, Type: i.Type, X: float64(w) / 2, Y: float64(h) / 2, Rotation: i.Rotation, Room: spec.Name}
		if i.X != nil {
			obj.X, obj.Y = *i.X, *i.Y
		}
		if obj.X <= 0 || obj.X >= float64(w) || obj.Y <= 0 || obj.Y >= float64(h) {
			return bad("请将物品中心放在房间内部。")
		}
		positions[i.Name] = obj
	}
	tops := map[string]bool{}
	for _, i := range spec.Furniture {
		obj := positions[i.Name]
		if i.On != "" {
			base, ok := positions[i.On]
			if !ok || (base.Type != "table" && base.Type != "desk") || (i.Type != "desk_lamp" && i.Type != "lamp") || tops[i.On] || i.X != nil {
				return bad("请为每盏桌面灯指定唯一的茶几或书桌，使用 on 时省略灯的坐标。")
			}
			tops[i.On] = true
			obj.X, obj.Y = base.X, base.Y
		}
		plan.Items = append(plan.Items, obj)
	}
	return plan, nil
}
