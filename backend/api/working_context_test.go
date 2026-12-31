package api

import (
	"encoding/json"
	"strings"
	"testing"
)

const supportCanvas = `{"rooms":[],"walls":[],"catalog":[{"key":"desk","name":"书桌","mount":"floor"},{"key":"mijia_desk_lamp","name":"米家智能台灯","mount":"floor","writable":["on:bool"]}],"items":[{"key":"desk","name":"书房书桌","type":"书桌","width":140,"depth":70,"x":530,"y":495,"rotation":180},{"key":"desk_lamp","name":"书房台灯","type":"智能台灯","width":24,"depth":24,"x":505,"y":488,"rotation":0},{"key":"mijia_desk_lamp","type":"米家智能台灯","link":"unpaired","name":"米家智能台灯","width":24,"depth":24,"x":130,"y":210,"rotation":0}] }`

func TestWorkingContextGroundsTaskInScene(t *testing.T) {
	f := newHarnessFixture(t)
	f.input["canvas"] = json.RawMessage(supportCanvas)
	f.input["utterance"] = "把书桌上的台灯放到左侧的地板上"
	f.input["placementContext"] = map[string]any{"phase": "requested", "surface": "floor", "anchor": 1, "relation": "left"}
	// The model used the support for both roles. The authorized speaker's
	// current subject + the requested anchor resolve this specific conflict.
	f.reply = `{"edit":{"op":"moveItem","item":1,"near":1,"relation":"left"}}`
	res := f.parse(t, 200)
	if !strings.Contains(res, `"item":2`) || !strings.Contains(res, `"near":1`) || !strings.Contains(res, `"onFloor":true`) {
		t.Fatalf("wrong proposal: %s", res)
	}
	system := f.requests[0][0].Content
	for _, s := range []string{"focusItem=2", `"supportedBy":1`, `"surface":"floor"`, `"anchor":1`, `"phase":"requested"`} {
		if !strings.Contains(system, s) {
			t.Errorf("missing %q", s)
		}
	}
	_, raw, ok := strings.Cut(system, "\ncanvas=")
	var c struct {
		Catalog []struct{ Key string }
		Items   []struct {
			Name        string
			SupportedBy int
			Surface     string
		}
	}
	if !ok || json.NewDecoder(strings.NewReader(raw)).Decode(&c) != nil || len(c.Catalog) != 1 || c.Catalog[0].Key != "desk" || len(c.Items) != 3 || c.Items[1].SupportedBy != 1 || c.Items[2].Surface != "floor" {
		t.Fatalf("material and instance graph: %+v", c)
	}
	for _, phase := range []string{"blocked", "applied"} {
		f.input["placementContext"] = map[string]any{"phase": phase, "surface": "floor", "anchor": 1, "relation": "left"}
		f.parse(t, 422)
	}
	delete(f.input, "placementContext")
	f.parse(t, 422)
}

func TestWorkingContextRejectsInvalidOrPrivateData(t *testing.T) {
	f := newHarnessFixture(t)
	f.input["canvas"] = json.RawMessage(supportCanvas)
	for _, v := range []string{
		`{}`, `{"phase":"notreal"}`, `{"phase":"applied","anchor":2}`, `{"phase":"requested","anchor":4}`,
		`{"phase":"blocked","anchor":-1}`, `{"phase":"blocked","roomIndex":1}`, `{"phase":"blocked","anchor":3,"surface":"tabletop"}`,
		`{"phase":"requested","anchor":1,"surface":"ceiling"}`, `{"phase":"requested","relation":"free text"}`,
		`{"phase":"requested","anchor":1,"deviceId":"not-a-model-field"}`, `{"phase":"requested","anchor":1,"approval":true}`} {
		f.input["placementContext"] = json.RawMessage(v)
		f.parse(t, 400)
	}
	delete(f.input, "focusItem")
	f.input["placementContext"] = map[string]any{"phase": "blocked", "anchor": 1, "relation": "right"}
	f.parse(t, 400)
	if len(f.requests) != 0 {
		t.Fatal("invalid placement forwarded")
	}
}

func TestWorkingContextCorrectionCanOnlyReply(t *testing.T) {
	f := newHarnessFixture(t)
	f.input["canvas"] = json.RawMessage(supportCanvas)
	f.input["utterance"] = "你没有记忆吗，说了是书房台灯"
	f.input["placementContext"] = map[string]any{"phase": "blocked", "surface": "floor", "anchor": 1, "relation": "left"}
	f.reply = `{"reply":"你指的是书房台灯，要放到书桌左侧的地板上。"}`
	if got := f.parse(t, 200); !strings.Contains(got, "书桌左侧") {
		t.Fatal(got)
	}
	system := f.requests[0][0].Content
	if !strings.Contains(system, `"phase":"blocked"`) || strings.Contains(system, `"op":"moveItem"`) || strings.Contains(system, `"op":"control"`) {
		t.Fatal("correction exposed edit tools")
	}
	f.reply = `{"edit":{"op":"moveItem","item":2,"near":1,"relation":"left","onFloor":true}}`
	f.parse(t, 422)
}

func TestDialogueSubjectIsVisibleDataOnly(t *testing.T) {
	f := newHarnessFixture(t)
	f.input["canvas"] = json.RawMessage(supportCanvas)
	f.input["utterance"] = "那个看书用的小家伙，帮我把它放到……"
	delete(f.input, "focusItem")
	f.reply = `{"reply":"你指的是书房台灯，想把它放在哪里？","subject":2}`
	got := f.parse(t, 200)
	if !strings.Contains(got, `"subject":2`) || strings.Contains(got, `"edit"`) || strings.Contains(got, `"confirmationToken"`) {
		t.Fatal(got)
	}
	for _, a := range []string{`{"reply":"是哪一件？","subject":2}`, `{"reply":"书房台灯？","subject":99}`, `{"reply":"书房台灯？","subject":1}`} {
		f.reply = a
		if result := f.parse(t, 200); strings.Contains(result, `"subject"`) {
			t.Fatal(result)
		}
	}
	f.reply = `{"edit":{"op":"moveItem","item":2,"near":1,"relation":"left"}}`
	assertControlClarification(t, f.parse(t, 200))
	f.input["utterance"] = "移到书桌左侧"
	f.reply = `{"subject":2,"edit":{"op":"moveItem","item":2,"near":1,"relation":"left"}}`
	f.parse(t, 422)
}
