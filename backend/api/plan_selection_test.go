package api

import (
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/google/uuid"
)

func TestSelectionTransform(t *testing.T) {
	b := gen.TransformSelectionJSONBody{Action: gen.Rotate, X: 100, Y: 100, Degrees: 90, WallIds: []uuid.UUID{uuid.New()}}
	if err := validateSelection(b); err != nil {
		t.Fatal(err)
	}
	x, y := transformPoint(b, 220, 100)
	if x != 100 || y != 220 {
		t.Fatalf("顺时针旋转得到了 %v,%v", x, y)
	}
	for range 3 {
		x, y = transformPoint(b, x, y)
	}
	if x != 220 || y != 100 {
		t.Fatal("四次旋转后端点未对齐")
	}
	b.Action = gen.Copy
	if x, y = transformPoint(b, 120, 200); x != 220 || y != 300 {
		t.Fatal("复制位移不正确")
	}
}

func TestSelectionValidation(t *testing.T) {
	id := uuid.New()
	cases := []gen.TransformSelectionJSONBody{
		{Action: gen.Delete},
		{Action: gen.Move, WallIds: []uuid.UUID{id}},
		{Action: gen.Copy, ItemIds: []uuid.UUID{id, id}, X: 10},
		{Action: gen.Rotate, ItemIds: []uuid.UUID{id}, Degrees: 360},
		{Action: "invalid", ItemIds: []uuid.UUID{id}},
		{Action: gen.Move, ItemIds: []uuid.UUID{id}, X: 5001},
	}
	for i, b := range cases {
		if validateSelection(b) == nil {
			t.Errorf("未拒绝无效选区 %d", i)
		}
	}
}
