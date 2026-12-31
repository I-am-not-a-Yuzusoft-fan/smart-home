package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/netip"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

// The server resolves the product, mounting rules, driver and credentials
// exclusively from the owner's live QR result and the trusted catalogue.
type mijiaPlacementInput struct {
	SessionID  string     `json:"sessionId"`
	DeviceID   string     `json:"deviceId"`
	IP         string     `json:"ip,omitempty"`
	Name       string     `json:"name"`
	X          *float64   `json:"x"`
	Y          *float64   `json:"y"`
	Rotation   float64    `json:"rotation,omitempty"`
	WallID     *uuid.UUID `json:"wallId,omitempty"`
	WallOffset *float64   `json:"wallOffset,omitempty"`
	RoomHash   *string    `json:"roomHash,omitempty"`
}

type mijiaPlacementResponse struct {
	Item    gen.Item          `json:"item"`
	Binding map[string]string `json:"binding"`
	Probe   probeResponse     `json:"probe"`
}

// encoding/json normally accepts duplicate and case-insensitive keys and
// treats null as a zero value. Do not let a second ID override the selection
// the administrator confirmed. The outer decoder limits size and trailing data.
func (in *mijiaPlacementInput) UnmarshalJSON(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	invalid := errors.New("invalid placement field")
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return invalid
	}
	fields := map[string]any{
		"sessionId": &in.SessionID, "deviceId": &in.DeviceID, "ip": &in.IP, "name": &in.Name,
		"x": &in.X, "y": &in.Y, "rotation": &in.Rotation, "roomHash": &in.RoomHash,
		"wallId": &in.WallID, "wallOffset": &in.WallOffset,
	}
	for dec.More() {
		token, err := dec.Token()
		key, _ := token.(string)
		dst, ok := fields[key]
		if err != nil || !ok {
			return invalid
		}
		delete(fields, key)
		var raw json.RawMessage
		if err = dec.Decode(&raw); err != nil || bytes.Equal(raw, []byte("null")) {
			return invalid
		}
		if err = json.Unmarshal(raw, dst); err != nil {
			return err
		}
	}
	_, err := dec.Token()
	return err
}

func (s *Server) CreateMijiaPlacement(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	ctx := r.Context()
	acct, _ := AccountFrom(ctx)
	if acct.HouseholdID == nil || *acct.HouseholdID != store.HouseholdFrom(ctx) || acct.Panel || acct.Policy.Restricted {
		writeError(w, 403, gen.FORBIDDEN, "请以当前家庭管理员身份打开画布。")
		return
	}
	if s.mijiaQR == nil {
		writeError(w, 503, gen.INTERNAL, "当前服务未启用米家扫码绑定")
		return
	}
	var in mijiaPlacementInput
	if !decodeBoundedJSON(w, r, &in, 4<<10) {
		return
	}
	in.SessionID, in.DeviceID = strings.TrimSpace(in.SessionID), strings.TrimSpace(in.DeviceID)
	in.Name, in.IP = strings.TrimSpace(in.Name), strings.TrimSpace(in.IP)
	if in.SessionID == "" || in.DeviceID == "" || !validLabel(in.Name, 64) || in.X == nil || in.Y == nil {
		writeError(w, 400, gen.VALIDATIONFAILED, "请选择扫码设备，并填写名称和画布坐标。")
		return
	}
	if msg, ok := validatePosition(*in.X, *in.Y, in.Rotation); !ok {
		writeError(w, 400, gen.VALIDATIONFAILED, msg)
		return
	}
	chosen, finish, err := s.mijiaQR.AcquireDevice(in.SessionID, acct.ID.String(), in.DeviceID)
	if err != nil {
		writeQRSessionError(w, err, "读取扫码设备失败")
		return
	}
	defer finish(false)

	out, err := s.placeMijiaDevice(r, acct, in, chosen)
	if err != nil {
		writeScannedDeviceError(w, err)
		return
	}
	finish(true)
	if out.Binding["mode"] == "identity" {
		s.invalidateButlerWhitelist()
		out.Probe = probeResponse{Code: "IDENTITY_ONLY", Message: "已关联身份，未接入实时读数。"}
	} else {
		out.Probe = s.probePlacedLamp(ctx, out.Binding)
	}
	writeJSON(w, http.StatusCreated, out)
}

func (s *Server) placeMijiaDevice(r *http.Request, acct Account, in mijiaPlacementInput, chosen mijialan.CloudDevice) (mijiaPlacementResponse, error) {
	ctx := r.Context()
	home := store.HouseholdFrom(ctx)
	var out mijiaPlacementResponse
	binding, err := in.binding(home, chosen)
	if err != nil {
		return out, err
	}
	profile := chosen.Profile()
	if s.db() == nil || (profile.BindingMode == "control" && s.mijiaTokens == nil) {
		return out, &agentError{503, gen.INTERNAL, "米家设备落图暂不可用。"}
	}
	out.Binding = binding
	attrs, err := json.Marshal(map[string]any{control.BindingAttrsKey: binding})
	if err != nil {
		return out, err
	}
	err = s.withScannedDevice(ctx, acct, in.SessionID, chosen, func(tx pgx.Tx) error {
		a := agentRequest{ctx: ctx, tx: tx, home: home}
		scene, err := a.placementScene()
		if err != nil {
			return err
		}
		typ, err := mijiaPlacementType(ctx, tx, profile)
		if err != nil {
			return err
		}
		item, err := in.landing(scene, typ)
		if err != nil {
			return err
		}
		if item.WallID != nil {
			if err = checkMijiaMount(ctx, tx, item, typ); err != nil {
				return err
			}
		}
		item.TypeKey, item.Attrs = store.StoredTypeKey(ctx, typ.Key), attrs
		if profile.BindingMode == "control" {
			item.States = initialStates(typ.Capabilities)
		}
		id, err := store.InsertItemTx(ctx, tx, item)
		if err != nil {
			return err
		}
		// Build the response before writing any credentials or committing. No
		// second connection or post-commit read can race an edit/delete.
		var roomName *string
		if item.RoomHash != nil {
			name := scene.layout.known[*item.RoomHash].Name
			roomName = &name
		}
		out.Item, err = toGenItem(store.Item{ID: uuid.UUID(id.Bytes), TypeKey: typ.Key, Kind: typ.Kind, Name: item.Name,
			RoomHash: item.RoomHash, RoomName: roomName, X: item.X, Y: item.Y, Rotation: item.Rotation,
			WallID: item.WallID, WallOffset: item.WallOffset, Attrs: item.Attrs})
		if err != nil {
			return err
		}
		return nil
	})
	return out, err
}

// A sensor uses the catalogue footprint only. Copying the original driver or
// capability metadata would make an unconnected sensor generate fake readings.
func mijiaPlacementType(ctx context.Context, tx pgx.Tx, p mijialan.DeviceProfile) (ItemType, error) {
	conflict := &agentError{409, gen.CONFLICT, "设备类型与现有模板冲突，请管理员核对后重试。"}
	src, err := storegen.New(tx).GetItemType(ctx, p.TypeKey)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && src.Kind != "device" {
		return ItemType{}, conflict
	}
	if err != nil {
		return ItemType{}, err
	}
	if p.BindingMode == "control" {
		if !src.Driver.Valid || src.Driver.String != mijialan.DriverName || src.Mount != p.Mount {
			return ItemType{}, conflict
		}
		return itemTypeFromRow(src.Key, src.Kind, src.Name, src.Icons, src.DefaultWidth, src.DefaultDepth, src.Mount, src.Capabilities, src.CapabilitiesVersion, src.Driver)
	}
	typ := ItemType{Key: "mijia_" + p.TypeKey, Kind: "device", Name: "米家" + p.Category, DefaultWidth: src.DefaultWidth, DefaultDepth: src.DefaultDepth, Mount: p.Mount}
	key := store.StoredTypeKey(ctx, typ.Key)
	if _, err = tx.Exec(ctx, `INSERT INTO item_type(key,kind,name,icons,default_width,default_depth,mount,capabilities,driver,mijia_identity)
 VALUES ($1,'device',$2,'sensor',$3,$4,$5,'[]',NULL,true) ON CONFLICT (key) DO NOTHING`,
		key, typ.Name, typ.DefaultWidth, typ.DefaultDepth, typ.Mount); err != nil {
		return ItemType{}, err
	}
	// Never upgrade, rename or attach a binding to a pre-existing custom type.
	var matched bool
	err = tx.QueryRow(ctx, `SELECT true FROM item_type WHERE key=$1 AND mijia_identity AND kind='device' AND name=$2 AND icons='sensor'
 AND default_width=$3 AND default_depth=$4 AND mount=$5 AND driver IS NULL
 AND capabilities='[]'::jsonb AND capabilities_version=1 FOR SHARE`,
		key, typ.Name, typ.DefaultWidth, typ.DefaultDepth, typ.Mount).Scan(&matched)
	if errors.Is(err, pgx.ErrNoRows) {
		return ItemType{}, conflict
	}
	return typ, err
}

// An opening is a valid location for a magnetic contact. A motion sensor
// needs a solid wall. Both require a free interval on this household's wall.
func checkMijiaMount(ctx context.Context, tx pgx.Tx, item store.ItemCreate, typ ItemType) error {
	var occupied bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1 FROM item i JOIN item_type t ON t.key=i.type_key
 WHERE i.household_id=$1 AND i.wall_id=$2 AND i.wall_offset<$4 AND i.wall_offset+t.default_width>$3
 UNION ALL
 SELECT 1 FROM opening o WHERE o.wall_id=$2 AND NOT $5 AND o."offset"<$4 AND o."offset"+o.width>$3
 )`, store.HouseholdFrom(ctx), *item.WallID, *item.WallOffset, *item.WallOffset+typ.DefaultWidth, typ.Key == "mijia_door_sensor").Scan(&occupied)
	if err != nil {
		return err
	}
	if occupied {
		return agentInvalid("此处已有挂墙物品或门窗开口，请调整安装位置。")
	}
	return nil
}

func (s *Server) probePlacedLamp(ctx context.Context, binding map[string]string) probeResponse {
	prober, ok := s.commands.(ItemProber)
	if !ok {
		return probeResponse{Code: "DEVICE_UNAVAILABLE", Message: "台灯已绑定，当前服务暂不支持连接探测。"}
	}
	params := make(map[string]any, len(binding))
	for k, v := range binding {
		params[k] = v
	}
	// Never reflect a driver error, transport response or secret into JSON.
	if result, err := prober.Probe(ctx, mijialan.DriverName, params); err == nil && result.OK {
		return probeResponse{OK: true, Message: "台灯已绑定，连接探测成功。"}
	}
	return probeResponse{Code: "DEVICE_UNAVAILABLE", Message: "台灯已绑定，但连接探测未通过，请检查设备和局域网。"}
}

func (in mijiaPlacementInput) binding(home uuid.UUID, d mijialan.CloudDevice) (map[string]string, error) {
	p := d.Profile()
	if !p.Bindable {
		return nil, agentInvalid(p.Reason)
	}
	b := map[string]string{"model": d.Model, "deviceId": d.DeviceID, "householdId": home.String()}
	switch {
	case p.BindingMode == "identity" && mijiaIdentityType("mijia_"+p.TypeKey):
		if in.IP != "" {
			return nil, agentInvalid("仅关联身份的传感器无需填写 IP。")
		}
		b["mode"] = "identity"
	case p.BindingMode == "control" && p.TypeKey == "mijia_desk_lamp":
		ip := in.IP
		if ip == "" {
			ip = strings.TrimSpace(d.IP)
		}
		if addr, err := netip.ParseAddr(ip); err != nil || !addr.Is4() || !addr.IsPrivate() {
			return nil, agentInvalid("请填写台灯所在局域网的私有 IPv4 地址。")
		}
		b["ip"] = ip
	default:
		return nil, agentInvalid("暂不支持绑定该设备。")
	}
	return b, nil
}

func (in mijiaPlacementInput) landing(scene *placementScene, typ ItemType) (store.ItemCreate, error) {
	item := store.ItemCreate{Name: in.Name, X: *in.X, Y: *in.Y, Rotation: in.Rotation}
	if typ.Mount == "floor" {
		if in.WallID != nil || in.WallOffset != nil {
			return item, agentInvalid("台灯和桌面传感器不能挂墙。")
		}
		m := furnitureMove{ID: uuid.New(), Name: in.Name, TypeKey: typ.Key, FromX: item.X, FromY: item.Y, Rotation: item.Rotation,
			box: placedBox{Name: in.Name, Mount: typ.Mount, X: item.X, Y: item.Y, Width: typ.DefaultWidth, Depth: typ.DefaultDepth, RotDeg: item.Rotation}}
		var err error
		item.RoomHash, err = scene.checkLanding(m, item.X, item.Y, in.RoomHash)
		return item, err
	}
	if typ.Mount != "wall" || in.WallID == nil || in.WallOffset == nil || *in.WallOffset < 0 {
		return item, agentInvalid("请选择当前户型中的一面直墙和有效的沿墙偏移。")
	}
	for _, wall := range scene.layout.lines {
		if wall.ID != *in.WallID {
			continue
		}
		length := math.Hypot(wall.BX-wall.AX, wall.BY-wall.AY)
		if wall.ArcExtent != 0 || *in.WallOffset+typ.DefaultWidth > length+0.001 {
			return item, agentInvalid("所选直墙上空间不足，请调整安装位置。")
		}
		offset := *in.WallOffset
		item.X, item.Y, item.Rotation, offset = placeOnWall(wall, offset, typ.DefaultWidth)
		item.WallID, item.WallOffset = in.WallID, &offset
		if in.RoomHash != nil && *in.RoomHash != "" {
			room, ok := scene.room(*in.RoomHash, item.X, item.Y)
			if !ok || room.Hash != *in.RoomHash || !wallBordersRing(wall, &room) {
				return item, agentInvalid("安装墙不在指定房间。")
			}
			if scene.layout.known[room.Hash].Name != "" {
				item.RoomHash = &room.Hash
			}
		}
		return item, nil
	}
	return item, agentInvalid("没有找到安装墙，请刷新户型后重新选择。")
}
