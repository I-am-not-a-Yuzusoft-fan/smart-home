package homeharness

import (
	"strings"
	"testing"
)

func TestHomeHarnessSelections(t *testing.T) {
	for _, c := range []struct {
		prompt        string
		tools         []string
		need, exclude string
	}{
		{"给我一套5回家流程", []string{"read", "routine", "reply"}, "routines", "controls"},
		{"帮我把书桌灯亮度调到60%", []string{"read", "switch"}, "controls", "layout"},
		{"撤销刚才画的那面墙", []string{"edit", "control"}, "layout", "routines"},
		{"$home-check", []string{"check_home"}, "home-check", "controls"},
		{"$memory 记住我在家里用暖光", []string{"reply", "read"}, "", "memory"},
		{"闲聊", []string{"reply"}, "", "controls"},
	} {
		turn := New(c.tools, c.prompt)
		msg := turn.Instructions()
		if c.need != "" && !strings.Contains(msg, "["+c.need+"]") || strings.Contains(msg, "["+c.exclude+"]") {
			t.Errorf("%s: unexpected guide %s", c.prompt, msg)
		}
		if turn.Allows("shell") || turn.Allows("../../tools") || turn.Allows("grant") {
			t.Fatal("foreign capability")
		}
	}
}

func TestHomeHarnessCatalog(t *testing.T) {
	all := New([]string{"read", "check_home", "control", "layout", "note", "routine", "reply"}, "")
	rows := all.Catalog()
	if len(rows) != 6 || all.Instructions() != "" {
		t.Fatal("catalog must not load long instructions for ordinary chat")
	}
	for _, entry := range rows {
		if entry.Name == "" || entry.Title == "" || entry.Example == "" || entry.Description == "" || len(entry.Tools) == 0 {
			t.Fatalf("incomplete %v", entry)
		}
		for _, tool := range entry.Tools {
			if !all.Allows(tool) {
				t.Fatal("capability leaked")
			}
		}
		msg := New(entry.Tools, "$"+entry.Name).Instructions()
		if len(msg) < 64 || strings.Contains(msg, "---") {
			t.Fatalf("skill %s body missing", entry.Name)
		}
	}
	first := New([]string{"reply", "read"}, "墙体")
	rows = first.Catalog()
	rows[0].Tools[0] = "switch"
	if first.Allows("switch") || first.Catalog()[0].Tools[0] != "read" {
		t.Fatal("catalog must be a copy")
	}
}

func TestHomeHarnessExplicitSelectionNarrowsTools(t *testing.T) {
	all := []string{"reply", "read", "inspect", "readings", "control", "switch", "edit", "layout", "move", "remember", "note", "remind", "routine", "list_routines", "check_home"}
	for _, c := range []struct{ prompt, allowed string }{
		{"$observations\n调亮", "reply read inspect readings"},
		{"$home-check", "reply check_home"},
		{"  $controls\t关灯", "reply read readings control switch"},
		{"$layout　画户型", "reply edit layout move"},
		{"$routines 早上开灯", "reply routine list_routines"},
		{"$memory $controls 关灯", "reply remember note remind"},
		{"$bogus 打开", "reply"},
		{"帮我看看", strings.Join(all, " ")},
	} {
		turn := New(all, c.prompt)
		for _, tool := range all {
			want := strings.Contains(" "+c.allowed+" ", " "+tool+" ")
			if turn.Allows(tool) != want {
				t.Errorf("prompt %q tool %s want %v", c.prompt, tool, want)
			}
		}
	}
	if New([]string{"reply", "read"}, "$controls 调灯").Allows("read") {
		t.Fatal("unavailable skill should only allow an explanation")
	}
}
