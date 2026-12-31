package homeharness

import (
	"slices"
	"strings"
	"testing"
)

// These are original test turns, not the upstream corpus. Compare fillers
// after a missing argument with the same punctuation after a complete one.
func TestDialogueWaitsForACompleteInstruction(t *testing.T) {
	all := []string{"reply", "read", "control", "switch", "edit", "routine", "move", "remind", "remember"}
	for _, phrase := range []string{
		"我想把灯挪到……", "挪到，呃，那个……", "先听我说完", "继续之前的流程，等一下我还没说完",
		"刚才那个改成嗯……", "把书房灯的亮度调到…", "风扇调成，呃", "温度设为那个",
		"接下来换一个，书房里那个净化空气的小家伙，往……", "把它向，呃……", "换一个，那个过滤空气的小玩意，向…", "先换那个小玩意 向呃", "帮我把这个放在", "把时间换成，那个……", "请把", "每天晚上帮我把……", "打开台灯，然后……",
		"$controls 把灯调到", "$routines 把刚才的任务改到", "$layout 稍等一下", "先等等",
	} {
		turn := New(all, phrase).WithWorkspace(2, []string{"刚才设过一个日程"})
		if !slices.Equal(turn.Tools(), []string{"reply"}) || !strings.Contains(turn.Instructions(), "没说完") {
			t.Errorf("%s: expected clarification only, got %v", phrase, turn.Tools())
		}
	}
	for _, phrase := range []string{
		"台灯放在那个书桌旁边", "灯光调成暖色，嗯", "把台灯往左挪，呃，右边", "帮我把灯调到五十……",
		"告诉我这张桌子的朝向", "说一下方向", "提醒我等一下要带雨伞", "等一下再聊，先把台灯打开", "把它放回去", "五分钟后提醒我喝水",
	} {
		if !slices.Equal(New(all, phrase).Tools(), all) {
			t.Errorf("a complete turn lost tools: %s", phrase)
		}
	}
	if New([]string{"edit"}, "把它移到").Allows("reply") {
		t.Fatal("an incomplete turn cannot grant tools")
	}
}

func TestWithdrawalIsTheFinalClause(t *testing.T) {
	for _, phrase := range []string{"把灯关了，哎，算了", "打开空调 还是算了吧", "把灯打开……当我没说", "算了", "$routines 先不用了", "取消这次操作"} {
		turn := New([]string{"reply", "control", "routine", "edit", "remember"}, phrase)
		if !Withdrawn(phrase) || !slices.Equal(turn.Tools(), []string{"reply"}) || !strings.Contains(turn.Instructions(), "收回") {
			t.Errorf("withdrew request %q but got %v", phrase, turn.Tools())
		}
	}
	for _, phrase := range []string{"算了，还是开书房的台灯", "把灯关了吧", "把客厅主灯关掉算了", "帮我取消定时任务", "之前说算了是什么意思？", "解释一下‘算了’", "算了？"} {
		if Withdrawn(phrase) {
			t.Errorf("wrongly withdrew %q", phrase)
		}
	}
}
