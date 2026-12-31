package api

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/homeharness"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// Discovery never grants a tool. The associated route validates a fresh
// session and the current profile again when a skill is actually used.
func (a *agentRequest) skills() (any, error) {
	t := a.tools
	assistant := []string{"control"}
	if a.account.Role == "admin" {
		assistant = append(assistant, "edit", "readings")
	}
	if t.Enabled && t.Inventory {
		assistant = append(assistant, "check_home", "inspect")
	}
	var dot []string
	if t.Enabled && t.Dot {
		j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: t.Inventory}, account: a.account, data: agentDashboard{Tools: t}}
		dot = j.tools()
	}
	return map[string]any{"revision": a.revision, "agent": homeharness.New(assistant, "").Catalog(), "dot": homeharness.New(dot, "").Catalog()}, nil
}

// A check never generates a command, a model request or a blanket assurance.
// Its result stays inside the app. Summarize only the primary power/opening
// reading for each visible actuator. Never return credentials, private notes,
// physical access states or untrusted free-form telemetry.
func (a *agentRequest) checkup() (any, error) {
	if !a.tools.Enabled || !a.tools.Inventory {
		return nil, agentDenied()
	}
	rows, err := a.tx.Query(a.ctx, `SELECT i.id,i.name,COALESCE(r.name,''),i.type_key,COALESCE(i.status,'normal'),
 coalesce(t.driver='simulator' AND NOT coalesce(i.attrs ? 'binding',false),false),
 k.key,cs.value,COALESCE(cs.source,''),cs.updated_at
 FROM item i JOIN item_type t ON t.key=i.type_key AND t.kind='device'
 JOIN LATERAL (SELECT c->>'key' AS key FROM jsonb_array_elements(t.capabilities) c
 WHERE c->>'key' IN ('on','position','locked') ORDER BY c->>'key' LIMIT 1) k ON true
 LEFT JOIN room_name r ON r.household_id=i.household_id AND r.polygon_hash=i.room_hash
 LEFT JOIN capability_state cs ON cs.item_id=i.id AND cs.capability_key=k.key
 WHERE i.household_id=$1 ORDER BY r.name,i.name,i.id`, a.home)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var attention, open, unknown []string
	var checked, simulated int
	for rows.Next() {
		var id uuid.UUID
		var name, room, kind, status, key, source string
		var simulation bool
		var raw []byte
		var at *time.Time
		if err := rows.Scan(&id, &name, &room, &kind, &status, &simulation, &key, &raw, &source, &at); err != nil {
			return nil, err
		}
		if !store.CanViewItem(a.ctx, id) {
			continue
		}
		checked++
		if room == "" {
			room = "未分配房间"
		}
		label := strings.Join(strings.Fields(room+" · "+name), " ")
		if simulation {
			simulated++
			label += "（仿真）"
		}
		if key == "locked" || kind == "smart_lock" || kind == "smart_plug" || watchAppliance(agentItem{Name: name, TypeKey: kind}) {
			attention = append(attention, label+" · 请现场核对")
			continue
		}
		age := time.Duration(0)
		if at != nil {
			age = a.now.Sub(*at)
		}
		issue := ""
		switch {
		case status != "normal":
			issue = "设备状态异常"
		case at == nil:
			issue = "未上报"
		case source == "timeout":
			issue = "读数超时"
		case !simulation && source != "device":
			issue = "缺少真机回读"
		case age < -time.Minute || (!simulation && age > 5*time.Minute):
			issue = "读数过期"
		}
		var value any
		if issue == "" && json.Unmarshal(raw, &value) != nil {
			issue = "读数无效"
		}
		isOpen := false
		if issue == "" {
			switch v := value.(type) {
			case bool:
				if key != "on" {
					issue = "读数无效"
				}
				isOpen = v
			case float64:
				if key != "position" || v < 0 || v > 100 {
					issue = "读数无效"
				}
				isOpen = v > 0
			default:
				issue = "读数无效"
			}
		}
		if issue != "" {
			unknown = append(unknown, label+" · "+issue)
			continue
		}
		if isOpen {
			open = append(open, label+" · 上次记录为开启 "+at.In(a.now.Location()).Format("01-02 15:04"))
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	header := fmt.Sprintf("全屋只读检查 · %s 住宅时间\n已查 %d 件可控设备（含 %d 件仿真），%d 件记录为开启，%d 件读数待核实，%d 件需现场核对。", a.now.Format("01-02 15:04"), checked, simulated, len(open), len(unknown), len(attention))
	lines := append(append(attention, open...), unknown...)
	if len(lines) > 16 {
		lines = append(lines[:16], fmt.Sprintf("另有 %d 项，请在设备列表中核对。", len(lines)-16))
	}
	lines = append(lines, "未操作设备。记录仅供参考，未接入设备和高风险电器请现场确认。")
	return map[string]any{"revision": a.revision, "text": header + "\n" + strings.Join(lines, "\n"), "checked": checked, "unknown": len(unknown), "on": len(open), "manual": len(attention)}, nil
}
