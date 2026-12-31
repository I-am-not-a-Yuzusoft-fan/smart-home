package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

type stateRow struct {
	CapabilityKey string    `json:"capabilityKey"`
	Value         any       `json:"value"`
	Source        string    `json:"source"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

func itemStates(t *testing.T, h http.Handler, cookie *http.Cookie, itemID string) []stateRow {
	t.Helper()
	w := do(t, h, http.MethodGet, "/api/items/"+itemID+"/states", "", cookie)
	if w.Code != http.StatusOK {
		t.Fatalf("读取物品状态应 200，实际 %d：%s", w.Code, w.Body.String())
	}
	var states []stateRow
	if err := json.Unmarshal(w.Body.Bytes(), &states); err != nil {
		t.Fatalf("状态响应不是合法 JSON：%v（%s）", err, w.Body.String())
	}
	return states
}

// TestMultiAdapterKeepsSimulatorDevicesWorking 证明注册表 + 复合适配器没有改变
// 现有 simulator 设备的命令、状态与命令日志行为。
func TestMultiAdapterKeepsSimulatorDevicesWorking(t *testing.T) {
	h := newMultiAdapterServer(t, time.Second)
	cookie := loginAs(t, h, "zhang")
	itemID := "00000000-0000-4000-8000-000000000301"

	requestID := uuid.NewString()
	w := do(t, h, http.MethodPost, "/api/items/"+itemID+"/commands",
		`{"capabilityKey":"on","value":true,"requestId":"`+requestID+`"}`, cookie)
	if w.Code != http.StatusAccepted {
		t.Fatalf("simulator 设备命令应 202，实际 %d：%s", w.Code, w.Body.String())
	}

	row := commandLogOf(t, requestID)
	if row.Status != "ok" {
		t.Fatalf("simulator 命令日志应为 ok，实际 %+v", row)
	}

	found := false
	for _, state := range itemStates(t, h, cookie, itemID) {
		if state.CapabilityKey == "on" {
			found = true
			if state.Value != true {
				t.Fatalf("simulator 设备状态应写回 true，实际 %+v", state)
			}
		}
	}
	if !found {
		t.Fatal("simulator 设备状态里没有 on")
	}
}

// TestUnknownDriverFailsWithoutState 覆盖「未知 driver 明确失败」：
// 返回现有 DEVICE_UNAVAILABLE、只写 command_log、不写状态。
func TestUnknownDriverFailsWithoutState(t *testing.T) {
	h := newMultiAdapterServer(t, time.Second)
	admin := loginAs(t, h, "zhang")

	key := "test_unknown_driver_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	typeBody := fmt.Sprintf(`{
	  "key": %q,
	  "kind": "device",
	  "name": "未知驱动灯",
	  "defaultWidth": 20,
	  "defaultDepth": 20,
	  "driver": "no_such_driver",
	  "capabilities": [
	    {"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false}
	  ]
	}`, key)
	createdType := do(t, h, http.MethodPost, "/api/item-types", typeBody, admin)
	if createdType.Code != http.StatusBadRequest {
		t.Fatalf("未知驱动不能通过新建模板接入，实际 %d", createdType.Code)
	}
	// Existing deployments may have historical invalid driver names. Retain
	// the original routing regression without authorizing new network drivers.
	valid := strings.Replace(typeBody, "no_such_driver", "simulator", 1)
	if w := do(t, h, http.MethodPost, "/api/item-types", valid, admin); w.Code != 201 {
		t.Fatal(w.Code)
	}
	pool := testPool(t)
	if _, err := pool.Exec(t.Context(), "UPDATE item_type SET driver='no_such_driver' WHERE key=$1", key); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cleanupItemType(t, h, admin, key) })

	item := createItem(t, h, admin, fmt.Sprintf(
		`{"typeKey":%q,"name":"未知驱动灯","x":100,"y":100}`, key))
	t.Cleanup(func() {
		do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin)
	})

	requestID := uuid.NewString()
	w := do(t, h, http.MethodPost, "/api/items/"+item.ID+"/commands",
		`{"capabilityKey":"on","value":true,"requestId":"`+requestID+`"}`, admin)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("未知驱动应 503，实际 %d：%s", w.Code, w.Body.String())
	}
	if code := errorCode(t, w); code != "DEVICE_UNAVAILABLE" {
		t.Fatalf("未知驱动错误码应为 DEVICE_UNAVAILABLE，实际 %q", code)
	}

	row := commandLogOf(t, requestID)
	if row.Status != "failed" || row.ErrorCode == nil || *row.ErrorCode != "DEVICE_UNAVAILABLE" {
		t.Fatalf("未知驱动应写 failed + DEVICE_UNAVAILABLE，实际 %+v", row)
	}

	states := itemStates(t, h, admin, item.ID)
	if len(states) != 1 || states[0].CapabilityKey != "on" || states[0].Value != false {
		t.Fatalf("失败命令不应改写状态，实际 %+v", states)
	}
}

// TestSimConfigWorksThroughMultiAdapter 证明 /api/sim/config 不再依赖对
// 具体模拟器类型的硬断言：复合 Adapter 下仍能读、改并实际生效。
func TestSimConfigWorksThroughMultiAdapter(t *testing.T) {
	h := newMultiAdapterServer(t, time.Second)
	admin := loginAs(t, h, "zhang")

	initial := do(t, h, http.MethodGet, "/api/sim/config", "", admin)
	if initial.Code != http.StatusOK || !strings.Contains(initial.Body.String(), `"delayMs":10`) {
		t.Fatalf("复合 Adapter 下应读到模拟器配置，实际 %d：%s", initial.Code, initial.Body.String())
	}

	updated := do(t, h, http.MethodPut, "/api/sim/config",
		`{"delayMs":250,"failureRate":1}`, admin)
	if updated.Code != http.StatusOK {
		t.Fatalf("修改模拟器配置应 200，实际 %d：%s", updated.Code, updated.Body.String())
	}
	after := do(t, h, http.MethodGet, "/api/sim/config", "", admin)
	if !strings.Contains(after.Body.String(), `"delayMs":250`) ||
		!strings.Contains(after.Body.String(), `"failureRate":1`) {
		t.Fatalf("修改后的模拟器配置没有生效：%s", after.Body.String())
	}

	// failureRate=1 时命令应失败，说明调参作用到的是路由到 simulator 的那个实例。
	w := do(t, h, http.MethodPost,
		"/api/items/00000000-0000-4000-8000-000000000301/commands",
		`{"capabilityKey":"on","value":true,"requestId":"`+uuid.NewString()+`"}`, admin)
	if w.Code != http.StatusServiceUnavailable || errorCode(t, w) != "DEVICE_UNAVAILABLE" {
		t.Fatalf("调高失败率后命令应 503 DEVICE_UNAVAILABLE，实际 %d：%s", w.Code, w.Body.String())
	}
}
