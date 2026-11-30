package control

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// 绑定只认 attrs.binding，避免改一个展示属性就触发驱动重连。
func TestBindingOfReadsOnlyBindingSubObject(t *testing.T) {
	raw := json.RawMessage(`{
	  "color": "walnut",
	  "note": "书桌右侧",
	  "binding": {"model": "mjctd02yl", "deviceId": "123456", "ip": "192.168.1.20"}
	}`)
	want := device.Binding{"model": "mjctd02yl", "deviceId": "123456", "ip": "192.168.1.20"}
	if got := bindingOf(raw); !reflect.DeepEqual(got, want) {
		t.Fatalf("bindingOf 只应取 binding 子对象，实际 %#v", got)
	}
}

func TestBindingOfIgnoresTopLevelAttrsAndBadShapes(t *testing.T) {
	for _, raw := range []string{
		``,
		`null`,
		`[]`,
		`{}`,
		`{"ip":"192.168.1.20"}`,
		`{"binding":[]}`,
		`{"binding":"not-an-object"}`,
	} {
		if got := bindingOf(json.RawMessage(raw)); got != nil {
			t.Fatalf("%q 不应产生绑定，实际 %#v", raw, got)
		}
	}
}
