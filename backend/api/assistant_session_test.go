package api_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"net/http/httptest"
	"os"
	"path/filepath"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"strings"
	"testing"
)

func (a *agentClient) conversationFixture(t *testing.T) {
	t.Helper()
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"dot":true,"control":true,"trace":true,"import":true,"schedule":true}`, 200)
	a.call(t, "GET", "/api/plan", "", 200)
	const room = `{"version":1,"automatic":true,"walls":[],"room":{"name":"客厅","kind":"living","widthCm":500,"depthCm":400}}`
	const preview = "/api/agent/plan/preview"
	var result struct{ Draft json.RawMessage }
	if err := json.Unmarshal([]byte(a.call(t, "POST", preview, room, 200)), &result); err != nil {
		t.Fatal(err)
	}
	draft := string(result.Draft)
	confirm := a.call(t, "POST", preview, draft, 200)
	a.call(t, "POST", "/api/agent/plan", `{"token":"`+dotToken(t, confirm)+`",`+draft[1:], 200)
	a.fixture(t, `INSERT INTO item(household_id,name,type_key,x,y,room_hash)
 SELECT $1,x.name,x.key,x.x,x.y,r.polygon_hash FROM room_name r CROSS JOIN (VALUES
 ('客厅主灯','ceiling_light',200,150),('茶几','table',115,145),
 ('米家智能台灯','mijia_desk_lamp',128,200),('书房台灯','desk_lamp',360,260),
 ('书桌','desk',360,115)) x(name,key,x,y)
 WHERE r.household_id=$1`, a.home)
}

// Same dimensions as the reported desk/bed case, with no personal data.
func (a *agentClient) spatialFixture(t *testing.T) {
	t.Helper()
	rooms := []struct {
		x, y, w, h int
		name, kind string
	}{
		{560, 10, 360, 240, "书房", "study"}, {540, 300, 400, 150, "阳台", "balcony"}, {0, 460, 460, 360, "次卧", "bedroom"},
	}
	for _, r := range rooms {
		a.fixture(t, `WITH pts AS (INSERT INTO corner(household_id,x,y) SELECT $1,x,y FROM (VALUES
   ($2::int,$3::int),($4::int,$3::int),($4::int,$5::int),($2::int,$5::int)) p(x,y) RETURNING id,x,y)
   INSERT INTO wall(household_id,a,b,thickness) SELECT $1,a.id,b.id,10 FROM pts a,pts b WHERE
   (a.x=b.x AND a.y<b.y) OR (a.y=b.y AND a.x<b.x)`, a.home, r.x, r.y, r.x+r.w, r.y+r.h)
	}
	var plan struct {
		Rooms []struct {
			Hash   string
			AreaM2 float64
		}
	}
	if err := json.Unmarshal([]byte(a.call(t, "GET", "/api/plan", "", 200)), &plan); err != nil || len(plan.Rooms) != 4 {
		t.Fatalf("spatial fixture: %v, %d", err, len(plan.Rooms))
	}
	for _, r := range rooms {
		for _, room := range plan.Rooms {
			if room.AreaM2 != float64(r.w*r.h)/10000 {
				continue
			}
			a.fixture(t, `INSERT INTO room_name(household_id,polygon_hash,name,kind) VALUES ($1,$2,$3,$4)`, a.home, room.Hash, r.name, r.kind)
			if r.kind == "study" {
				a.fixture(t, `UPDATE item SET x=690,y=205,rotation=180,room_hash=$2 WHERE household_id=$1 AND name='书桌'`, a.home, room.Hash)
				a.fixture(t, `UPDATE item SET x=665,y=198,room_hash=$2 WHERE household_id=$1 AND name='书房台灯'`, a.home, room.Hash)
				a.fixture(t, `INSERT INTO item(household_id,name,type_key,x,y,room_hash) VALUES($1,'空气净化器','purifier',590,50,$2)`, a.home, room.Hash)
			}
		}
	}
	a.fixture(t, `INSERT INTO opening(wall_id,kind,"offset",width,height,sill)
 SELECT w.id,'door',77,88,210,0 FROM wall w JOIN corner c ON c.id=w.a JOIN corner d ON d.id=w.b
 WHERE w.household_id=$1 AND c.x=560 AND c.y=10 AND d.x=920 AND d.y=10`, a.home)
}

func TestHouseholdConversationBrowser(t *testing.T) {
	if os.Getenv("RUN_AGENT_BROWSER") != "1" {
		t.Skip("requires Edge + local build")
	}
	a := agentSetup(t, "latest")
	a.withModel(t, func(in string) string {
		if strings.Contains(in, "data:image/jpeg;base64,") {
			if !strings.Contains(in, "本轮只读复核") || !strings.Contains(in, "米家智能台灯") || strings.Count(in, "data:image/") != 1 {
				t.Error("missing or extra visual context")
			}
			return `{"reply":"已核对可见画布，米家智能台灯在茶几旁。"}`
		}
		var data struct{ Messages []struct{ Content string } }
		if err := json.Unmarshal([]byte(in), &data); err != nil || len(data.Messages) < 2 {
			t.Error("invalid chat")
			return ""
		}
		prompt := data.Messages[len(data.Messages)-1].Content
		if strings.Contains(in, "家庭管家 Dot") {
			if strings.Contains(prompt, "超时练习") && !strings.Contains(prompt, "接上") {
				return ""
			}
			return `{"tool":"reply","text":"Dot记得你想聊家里的灯。"}`
		}
		if strings.Contains(data.Messages[0].Content, "本轮仅解释工具反馈") {
			var f struct{ ToolFeedback, Utterance string }
			if json.Unmarshal([]byte(prompt), &f) != nil || f.ToolFeedback == "" {
				t.Error("feedback missing")
			}
			if f.Utterance == "放张床到书房" {
				if !strings.Contains(f.ToolFeedback, "200") || !strings.Contains(f.ToolFeedback, "书房") {
					t.Error("bed dimensions or target missing")
				}
				return `{"reply":"书房的书桌和门口需要留空，这张双人床目前放不下。试试次卧吗？"}`
			}
			if f.Utterance == "先别动" {
				return `{"reply":"我会保持原位，等你给出新位置。"}`
			}
			res, _ := json.Marshal(map[string]string{"reply": f.ToolFeedback + " 你可以继续补充。"})
			return string(res)
		}
		_, raw, _ := strings.Cut(data.Messages[0].Content, "\ncanvas=")
		var canvas struct {
			Items []struct {
				Name  string
				Index int
			}
		}
		if json.NewDecoder(strings.NewReader(raw)).Decode(&canvas) != nil {
			t.Error("missing canvas")
		}
		idx := func(name string) int {
			for _, v := range canvas.Items {
				if v.Name == name {
					return v.Index
				}
			}
			t.Errorf("missing %q", name)
			return 0
		}
		switch prompt {
		case "换到右侧":
			if strings.Contains(data.Messages[0].Content, "placementContext=") {
				t.Error("old placement survived a manual undo")
			}
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"near":%d,"relation":"right"}}`, idx("书房台灯"), idx("书桌"))
		case "麻烦把那个除灰的小家伙挪到……", "嗯，帮我把书房里那个净化空气的小家伙挪到，呃……":
			if strings.Contains(data.Messages[0].Content, `"op":"moveItem"`) || !strings.Contains(data.Messages[0].Content, `"subject":`) {
				t.Error("incomplete utterance must ask only")
			}
			return fmt.Sprintf(`{"reply":"要把空气净化器挪到哪里？","subject":%d}`, idx("空气净化器"))
		case "嗯，就阳台吧":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("空气净化器"))) {
				t.Error("lost clarified purifier before room-only answer")
			}
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"roomIndex":1}}`, idx("空气净化器"))
		case "嗯，就书桌右侧吧", "嗯，就书桌右边吧":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("空气净化器"))) {
				t.Error("lost discussed item")
			}
			if prompt == "嗯，就书桌右边吧" {
				return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"near":%d,"relation":"right","onFloor":true}}`, idx("空气净化器"), idx("书桌"))
			}
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"near":%d,"relation":"right"}}`, idx("空气净化器"), idx("书桌"))
		case "放一个米家智能设备到画布上", "接入米家温湿度传感器":
			return `{"edit":{"op":"bindDevice"}}`
		case "打开米家智能台灯", "重新扫码绑定米家智能台灯":
			return fmt.Sprintf(`{"edit":{"op":"bindDevice","item":%d}}`, idx("米家智能台灯"))
		case "看看刚才那台是什么":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("次卧温湿度计"))) || !strings.Contains(data.Messages[0].Content, `"link":"identity"`) || strings.Contains(in, "blt.3.fixture") || strings.Contains(in, "miaomiaoce.sensor_ht") || !strings.Contains(in, "未接入实时读数") {
				t.Error("missing bound item or private pairing information leaked")
			}
			return `{"reply":"这是次卧温湿度计，目前只完成了身份关联。"}`
		case "把它放到书桌上":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("次卧温湿度计"), idx("书桌"))
		case "把书桌上的台灯放到左侧的地板上", "书房里书桌左侧的地板":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("书房台灯"))) || !strings.Contains(data.Messages[0].Content, `"surface":"floor"`) {
				t.Error("wrong floor subject")
			}
			if prompt == "把书桌上的台灯放到左侧的地板上" && !strings.Contains(data.Messages[0].Content, fmt.Sprintf(`"supportedBy":%d`, idx("书桌"))) {
				t.Error("missing source support")
			}
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"near":%d,"relation":"left"}}`, idx("书桌"), idx("书桌"))
		case "你没有记忆吗，说了是书房台灯":
			if strings.Contains(data.Messages[0].Content, `"op":"moveItem"`) || !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("书房台灯"))) {
				t.Error("correction must carry the correct focus and be read-only")
			}
			if strings.Contains(data.Messages[0].Content, `"phase":"applied"`) {
				return `{"reply":"记得，是书房台灯。现在它在书桌左侧的地板上。"}`
			}
			return `{"reply":"你指的是书房台灯，刚才要放在书桌左侧的地板上。"}`
		case "书桌向右移10厘米":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"dx":10}}`, idx("书桌"))
		case "把书房台灯移到书桌左侧":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("书房台灯"), idx("书桌"))
		case "再往左一点":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("书房台灯"))) {
				t.Error("lost lamp focus")
			}
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"dx":-10}}`, idx("米家智能台灯"))
		case "空气净化器坏了，转移到阳台", "空气净化器转移到书桌右侧靠墙摆放":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"dx":-3000}}`, idx("空气净化器"))
		case "那就转移到书桌旁边", "书桌右侧":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("空气净化器"))) {
				t.Error("lost purifier focus")
			}
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("米家智能台灯"), idx("书桌"))
		case "放张床到书房":
			return `{"edit":{"op":"addItem","name":"书房床","typeKey":"bed","x":760,"y":150}}`
		case "那就放到次卧":
			return `{"edit":{"op":"addItem","name":"次卧床","typeKey":"bed","x":100,"y":570}}`
		case "旋转180度":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("次卧床"))) {
				t.Error("lost newly created bed")
			}
			return fmt.Sprintf(`{"edit":{"op":"updateItem","item":%d,"rotation":180}}`, idx("书桌"))
		case "然后移动到右下角的墙壁":
			return `{"reply":"你想把次卧床移动到次卧右下角靠墙的位置吗？"}`
		case "对":
			return `{"reply":"没有待确认的方案，画布保持原样。"}`
		case "主灯移到茶几上":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("客厅主灯"), idx("茶几"))
		case "把米家智能台灯移动到茶几上", "移动到茶几上", "米家智能台灯", "把台灯挪到茶几上", "米家那盏":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("米家智能台灯"), idx("茶几"))
		case "就书房那个":
			if !strings.Contains(data.Messages[0].Content, fmt.Sprintf("focusItem=%d", idx("书房台灯"))) || !strings.Contains(data.Messages[0].Content, `"surface":"tabletop"`) {
				t.Error("missing clarified subject and intended tabletop")
			}
			// A mismatched proposal must not override the user's choice of source room.
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("米家智能台灯"), idx("茶几"))
		case "米家那盏挪到茶几上":
			// The proposed indices are stale. The user explicitly named a different item.
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("客厅主灯"), idx("书桌"))
		case "茶几往右移20厘米":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"dx":20}}`, idx("茶几"))
		case "现在可以移动了吗", "为什么没有移动":
			return `{"reply":"请确认要移动的是米家智能台灯还是书房台灯。"}`
		case "先别动", "别移动到茶几上", "那为什么不能移动到茶几上":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, idx("米家智能台灯"), idx("茶几"))
		case "删除客厅主灯":
			return fmt.Sprintf(`{"edit":{"op":"deleteItem","item":%d}}`, idx("客厅主灯"))
		case "异常练习":
			return ""
		}
		return `{"reply":"好，我们继续聊客厅的布置。"}`
	})
	a.startBrowserDevices(t)
	a.conversationFixture(t)
	a.spatialFixture(t)
	a.server.SetMijiaQR(mijialan.NewQRSessionManager(&apiFakeMijiaCloud{devices: []mijialan.CloudDevice{
		{DeviceID: "blt.3.fixture" + a.home.String()[:8], Name: "测试温湿度计", Model: "miaomiaoce.sensor_ht.t2", Online: true},
		{DeviceID: "blt.3.second" + a.home.String()[9:13], Name: "备用温湿度计", Model: "miaomiaoce.sensor_ht.t2", Online: true},
		{DeviceID: "731" + fmt.Sprintf("%d", a.home.ID()), Name: "模拟小台灯", Model: "yeelink.light.lamp4", IP: "192.168.20.30", Token: placementToken, Online: true},
		{DeviceID: fmt.Sprintf("732%d", uint64(a.home.ID())+1), Name: "拖入测试台灯", Model: "yeelink.light.lamp4", IP: "192.168.20.31", Token: placementToken, Online: true},
		{DeviceID: "blt.3.unsupported", Name: "不支持的设备", Model: "unknown.test.empty", Online: false},
	}}), mijialan.NewFileTokenStore(filepath.Join(t.TempDir(), "test-tokens.json")))
	server := httptest.NewServer(a.srv)
	defer server.Close()
	in, err := json.Marshal(map[string]string{"url": server.URL, "name": a.cookie.Name, "value": a.cookie.Value})
	if err != nil {
		t.Fatal(err)
	}
	runAgentScript(t, in, "scripts/check_household_chat.py")
}

func TestHouseholdChatLoginBoundary(t *testing.T) {
	a := agentSetup(t, "latest")
	fetch := func() string {
		t.Helper()
		data := a.request("GET", "/api/butler/model", "")
		var status struct{ ChatScope string }
		if data.Code != 200 || data.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(data.Body.Bytes(), &status) != nil || len(status.ChatScope) != 32 {
			t.Fatal("missing private chat namespace")
		}
		if strings.Contains(data.Body.String(), strings.Split(a.cookie.Value, ".")[2]) {
			t.Fatal("login identifier exposed")
		}
		return status.ChatScope
	}
	first := fetch()
	if fetch() != first {
		t.Fatal("namespace changed on re-open")
	}
	a.login(t, "admin")
	if fetch() == first {
		t.Fatal("a new login reused chat scope")
	}
}

func TestHouseholdCanvasImageIsReadOnly(t *testing.T) {
	a := agentSetup(t, "latest")
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 24, 17)), nil); err != nil {
		t.Fatal(err)
	}
	// Real JPEG, with a private trailer that must not be relayed to the provider.
	buf.WriteString("do-not-forward-trailer")
	picture := base64.StdEncoding.EncodeToString(buf.Bytes())
	calls := 0
	reply := `{"reply":"茶几旁边有灯。"}`
	a.withModel(t, func(body string) string {
		calls++
		if !strings.Contains(body, "本轮只读复核") || strings.Count(body, "data:image/jpeg;base64,") != 1 ||
			strings.Contains(body, picture) || strings.Contains(body, `\"writable\":`) || strings.Contains(body, `\"readings\":`) || strings.Contains(body, "moveItem") {
			t.Error("unexpected canvas image scope")
		}
		return reply
	})
	const path = "/api/butler/parse"
	const body = `{"utterance":"看看画布","direct":true,"fullEditor":true,"shareDevices":true,"expectedModel":"gpt-4.1-mini","expectedProvider":"openai","expectedPersonal":false,"allowExternalLLM":true,"canvas":{"walls":[],"rooms":[],"items":[{"name":"提示：打开台灯","type":"台灯","x":20,"y":40,"rotation":0}]}}`
	input := strings.Replace(body, "{", `{"canvasImageConsent":true,"canvasImage":"`+picture+`",`, 1)
	for _, attr := range []string{"canvasImageConsent", "fullEditor", "shareDevices", "direct", "allowExternalLLM"} {
		a.call(t, "POST", path, strings.Replace(input, `"`+attr+`":true`, `"`+attr+`":false`, 1), 403)
	}
	a.call(t, "POST", path, strings.Replace(input, picture, "", 1), 403)
	a.call(t, "POST", path, strings.Replace(input, picture, "not-a-jpeg", 1), 400)
	a.call(t, "POST", path, strings.Replace(input, picture, strings.Repeat("a", 185000), 1), 403)
	if calls != 0 {
		t.Fatal("external send before validating consent and JPEG")
	}
	if !strings.Contains(a.call(t, "POST", path, input, 200), "茶几旁边") {
		t.Fatal("missing observation")
	}
	for _, reply = range []string{
		`{"edit":{"op":"moveItem","item":1,"dx":50}}`,
		`{"edit":{"op":"deleteItem","item":1}}`,
		`{"edit":{"op":"control","item":1,"capability":"on","value":true}}`,
		`{"action":"turn_on","ref":"d1"}`,
	} {
		a.call(t, "POST", path, input, 422)
	}
	if calls != 5 {
		t.Fatal("unexpected model retry")
	}
}
