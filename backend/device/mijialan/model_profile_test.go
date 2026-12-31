package mijialan

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

func TestMijiaCloudProfile(t *testing.T) {
	for _, tt := range []struct {
		model, category, mount, key string
		tabletop, light, bindable   bool
	}{
		{" yeelink.light.lamp4 ", "台灯", "floor", "mijia_desk_lamp", true, true, true},
		{"MJTD01SYL", "台灯", "floor", "mijia_desk_lamp", true, true, true},
		{"yeelink.light.lamp27", "台灯", "floor", "mijia_desk_lamp", true, true, false},
		{"yeelink.light.lamp15", "显示器挂灯", "unknown", "", false, true, false},
		{"yeelink.light.ceiling1", "吸顶灯", "ceiling", "ceiling_light", false, true, false},
		{"xiaomi.aircondition.m22", "壁挂式空调", "wall", "ac", false, false, false},
		{"xiaomi.aircondition.c35", "立式空调", "floor", "ac", false, false, false},
		{"zhimi.airpurifier.ma4", "空气净化器", "floor", "purifier", false, false, false},
		{"zhimi.airpurifier.oa1", "桌面空气净化器", "floor", "", true, false, false},
		{"roborock.vacuum.a10", "扫地机器人", "floor", "", false, false, false},
		{"unknown.light.lamp4", "未识别设备", "unknown", "", false, false, false},
		{"yeelink.light.lamp4.other", "未识别设备", "unknown", "", false, false, false},
		{"xiaomi.aircondition.future", "未识别设备", "unknown", "", false, false, false},
		{"test-lamp", "未识别设备", "unknown", "", false, false, false},
		{"", "未识别设备", "unknown", "", false, false, false},
	} {
		t.Run(tt.model, func(t *testing.T) {
			d := CloudDevice{DeviceID: "1", Name: "米家智能台灯", Model: tt.model, Token: strings.Repeat("a", 32)}
			snap := snapshotOf(&qrSession{status: QRStatusReady, devices: []CloudDevice{d}})
			safe := snap.Devices[0]
			p := safe.Profile
			if p != d.Profile() || tt.bindable && p.BindingMode != "control" || p.Category != tt.category || p.Mount != tt.mount || p.TypeKey != tt.key || p.Tabletop != tt.tabletop || p.Bindable != tt.bindable || safe.IsLight != tt.light || p.Purpose == "" || !p.Bindable && p.Reason == "" {
				t.Fatalf("unexpected classification: %+v", safe)
			}
			d.Name = "其他设备"
			if p != d.Profile() {
				t.Fatal("display name changed the model profile")
			}
			got, err := json.Marshal(safe)
			if err != nil || strings.Contains(string(got), d.Token) || strings.Contains(strings.ToLower(string(got)), "token") {
				t.Fatal("device snapshot contained credentials or failed to encode")
			}
			for _, key := range []string{"profile", "category", "purpose", "mount", "bindable", "tabletop"} {
				if !strings.Contains(string(got), `"`+key+`":`) {
					t.Errorf("missing %s", key)
				}
			}
		})
	}
}

func TestMijiaSensorIdentityOnly(t *testing.T) {
	for _, tc := range []struct {
		model, key, mount string
		tabletop          bool
	}{
		{"miaomiaoce.sensor_ht.t2", "sensor_th", "floor", true},
		{"lumi.sensor_ht.v1", "sensor_th", "floor", true},
		{"lumi.sen_ill.mgl01", "sensor_lux", "floor", true},
		{"lumi.sensor_motion.v2", "sensor_pir", "wall", false},
		{"lumi.motion.bmgl01", "sensor_pir", "wall", false},
		{"xiaomi.motion.pir1g", "sensor_pir", "wall", false},
		{"lumi.sensor_magnet.v2", "door_sensor", "wall", false},
		{"isa.magnet.dw2hl", "door_sensor", "wall", false},
	} {
		d := CloudDevice{DeviceID: "blt.3.01234", Model: tc.model, Name: "客厅台灯"}
		p := d.Profile()
		if !p.Bindable || p.BindingMode != "identity" || p.TypeKey != tc.key || p.Mount != tc.mount || p.Tabletop != tc.tabletop || !strings.Contains(p.Reason, "遥测") || p.isLight() || supportsLamp(tc.model, true) {
			t.Fatalf("sensor incorrectly classified %s: %+v", tc.model, p)
		}
		d.DeviceID = ""
		if d.Profile().Bindable {
			t.Fatal("must have an identity")
		}
	}
}

func TestMijiaProfileNeedsDeviceAuthority(t *testing.T) {
	for _, cred := range []string{"", "not-authorized", strings.Repeat("a", 30), strings.Repeat("x", 32)} {
		d := CloudDevice{DeviceID: "1", Model: "yeelink.light.lamp4", Token: cred}
		p := d.Profile()
		if p.Bindable || p.Reason == "" || p.TypeKey != "mijia_desk_lamp" {
			t.Fatal("invalid device authorization must not permit binding")
		}
	}
}

func TestMijiaDriverChecksModelBeforeTransport(t *testing.T) {
	ctx := context.Background()
	d := NewDriverWithTransport(func(device.Binding) Transport { t.Fatal("opened transport for an unsupported model"); return nil })
	for _, m := range []string{"test-lamp", "mjctd02yl", "lumi.motion.bmgl01", "lumi.sensor_magnet.v2", "yeelink.light.lamp15", "yeelink.light.ceiling1", "zhimi.airpurifier.ma4", "unknown"} {
		b := device.Binding{"model": m, "deviceId": "1", "ip": "192.0.2.8"}
		p, err := d.Probe(ctx, b)
		if err != nil || p.OK || p.Code != "UNSUPPORTED_MODEL" {
			t.Errorf("unsupported probe: %+v %v", p, err)
		}
		if _, err = d.Open(ctx, b); err == nil {
			t.Fatal("unsupported model entered control path")
		}
		if _, err = d.PollState(ctx, b); err == nil {
			t.Fatal("unsupported model entered polling path")
		}
	}
	for _, m := range []string{"mjtd01yl", "MJTD02YL", "MJTD01SYL", "yeelink.light.lamp1", "yeelink.light.lamp2", "yeelink.light.lamp4"} {
		b := device.Binding{"model": m, "deviceId": "1", "ip": "192.0.2.8"}
		drv := NewDriverWithTransport(func(device.Binding) Transport { return NewTestTransport() })
		if p, err := drv.Probe(ctx, b); err != nil || !p.OK {
			t.Errorf("compatible probe for %s: %+v %v", m, p, err)
		}
	}
}
