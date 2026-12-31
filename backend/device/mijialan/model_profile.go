package mijialan

import (
	"encoding/hex"
	"strings"
)

// DeviceProfile describes physical placement independently of control support.
// A catalog match alone never authorizes a binding.
type DeviceProfile struct {
	Category    string `json:"category"`
	Purpose     string `json:"purpose"`
	Mount       string `json:"mount"`
	Tabletop    bool   `json:"tabletop"`
	TypeKey     string `json:"typeKey,omitempty"`
	Bindable    bool   `json:"bindable"`
	BindingMode string `json:"bindingMode,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

const deskLampKey = "mijia_desk_lamp"

// Sensors may use Bluetooth or a separate gateway. They can be identified
// without a local IP or an miIO token, but no live readings are implied.
func sensorProfile(key, category, purpose, mount string, tabletop bool) DeviceProfile {
	return DeviceProfile{TypeKey: key, Category: category, Purpose: purpose, Mount: mount, Tabletop: tabletop,
		Bindable: true, BindingMode: "identity", Reason: "仅关联设备身份，暂未接入实时遥测。"}
}

// Exact identifiers only. The cloud name is user-editable. Even devices sharing
// a product prefix can mount differently, e.g. lamp4 vs lamp15 or ma4 vs oa1.
// Reference: https://home.miot-spec.com/p/<model> and the Yeelight model list at
// https://python-miio.readthedocs.io/en/latest/api/miio.integrations.yeelight.light.yeelight.html
func modelProfile(model string) DeviceProfile {
	p := DeviceProfile{Mount: "unknown", Reason: "已识别设备类型，当前驱动暂不支持绑定和控制。"}
	switch strings.ToLower(strings.TrimSpace(model)) {
	case "mjtd01yl", "mjtd02yl", "mjtd01syl", "yeelink.light.lamp1", "yeelink.light.lamp2", "yeelink.light.lamp4":
		p.Category, p.Purpose, p.Mount, p.Tabletop, p.TypeKey = "台灯", "阅读与书桌照明", "floor", true, deskLampKey
		p.Bindable, p.BindingMode, p.Reason = true, "control", ""
	case "yeelink.light.lamp27", "yeelink.light.lamp28":
		p.Category, p.Purpose, p.Mount, p.Tabletop, p.TypeKey = "台灯", "阅读与书桌照明", "floor", true, deskLampKey
		p.Reason = "已识别台灯，当前驱动尚未验证这个型号。"
	case "yeelink.light.lamp15":
		p.Category, p.Purpose = "显示器挂灯", "安装在显示器上方，照亮桌面"
	case "yeelink.light.ceiling1", "yeelink.light.ceiling2", "yeelink.light.ceiling3", "yeelink.light.ceiling4":
		p.Category, p.Purpose, p.Mount, p.TypeKey = "吸顶灯", "提供房间照明", "ceiling", "ceiling_light"
	case "xiaomi.aircondition.m22", "xiaomi.aircondition.m16", "viomi.aircondition.sd23":
		p.Category, p.Purpose, p.Mount, p.TypeKey = "壁挂式空调", "调节室内温度", "wall", "ac"
	case "xiaomi.aircondition.c34", "xiaomi.aircondition.c35", "xiaomi.aircondition.c36", "xiaomi.aircondition.c37",
		"xiaomi.aircondition.c38", "xiaomi.aircondition.c39", "xiaomi.aircondition.c40":
		p.Category, p.Purpose, p.Mount, p.TypeKey = "立式空调", "调节室内温度", "floor", "ac"
	case "zhimi.airpurifier.m1", "zhimi.airpurifier.m2", "zhimi.airpurifier.ma1", "zhimi.airpurifier.ma2",
		"zhimi.airpurifier.mb1", "zhimi.airpurifier.mc1", "zhimi.airpurifier.mc2", "zhimi.airpurifier.ma4",
		"zhimi.airpurifier.mb3", "zhimi.airpurifier.mb4", "zhimi.airpurifier.v6", "zhimi.airpurifier.v7",
		"zhimi.airpurifier.v8", "zhimi.airpurifier.rma1", "zhimi.airp.va2", "zhimi.airp.va2a":
		p.Category, p.Purpose, p.Mount, p.TypeKey = "空气净化器", "过滤室内空气", "floor", "purifier"
	case "zhimi.airpurifier.oa1":
		p.Category, p.Purpose, p.Mount, p.Tabletop = "桌面空气净化器", "净化桌面附近的空气", "floor", true
	case "zhimi.fan.sa1":
		p.Category, p.Purpose, p.Mount, p.TypeKey = "落地扇", "室内送风", "floor", "fan"
	case "lumi.sensor_ht.v1", "miaomiaoce.sensor_ht.h1", "miaomiaoce.sensor_ht.t1", "miaomiaoce.sensor_ht.t2",
		"miaomiaoce.sensor_ht.t4", "miaomiaoce.sensor_ht.t6", "miaomiaoce.sensor_ht.t8", "miaomiaoce.sensor_ht.t9",
		"xiaomi.sensor_ht.new3pr", "xiaomi.sensor_ht.mini":
		return sensorProfile("sensor_th", "温湿度传感器", "测量环境温度和湿度", "floor", true)
	case "lumi.sen_ill.mgl01", "lumi.sen_ill.agl01":
		return sensorProfile("sensor_lux", "光照传感器", "测量环境照度", "floor", true)
	case "lumi.sensor_motion.v1", "lumi.sensor_motion.v2", "lumi.sensor_motion.aq2", "lumi.motion.bmgl01",
		"lumi.motion.acn001", "xiaomi.motion.pir1", "xiaomi.motion.pir1g":
		return sensorProfile("sensor_pir", "人体移动传感器", "检测人体活动", "wall", false)
	case "lumi.sensor_magnet.v1", "lumi.sensor_magnet.v2", "lumi.sensor_magnet.aq2", "lumi.magnet.acn001",
		"isa.magnet.dw2hl", "xiaomi.magnet.03":
		return sensorProfile("door_sensor", "门窗传感器", "检测门窗开合", "wall", false)
	case "roborock.vacuum.a10":
		p.Category, p.Purpose, p.Mount = "扫地机器人", "清洁地面", "floor"
	default:
		p.Category, p.Purpose = "未识别设备", "用途待确认"
		p.Reason = "无法核实这个型号的用途和安装方式，暂不支持绑定。"
	}
	return p
}

// Profile returns no secret or account metadata. Check the same credential
// shape as FileTokenStore before a binding can be written. A missing LAN IP
// can be supplied separately by the administrator.
func (d CloudDevice) Profile() DeviceProfile {
	p := modelProfile(d.Model)
	if p.Bindable && (strings.TrimSpace(d.DeviceID) == "" || p.BindingMode == "control" && !validDeviceToken(d.Token)) {
		p.Bindable = false
		p.Reason = "设备授权信息不完整，请在米家确认授权后重新扫码。"
	}
	return p
}

func validDeviceToken(raw string) bool {
	token := strings.TrimSpace(raw)
	if len(token) != 32 {
		return false
	}
	_, err := hex.DecodeString(token)
	return err == nil
}

func (p DeviceProfile) isLight() bool {
	return p.TypeKey == deskLampKey || p.TypeKey == "ceiling_light" || p.Category == "显示器挂灯"
}

// Test fixture aliases must never enable a real transport or a QR binding.
func supportsLamp(model string, simulated bool) bool {
	model = strings.ToLower(strings.TrimSpace(model))
	return modelProfile(model).BindingMode == "control" || simulated && (model == "test-lamp" || model == "mjctd02yl")
}
