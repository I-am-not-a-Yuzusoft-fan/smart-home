package api

import (
	"strings"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
)

func unscopedTypeKey(key string) string {
	key = strings.TrimSpace(key)
	return key[strings.LastIndexByte(key, ':')+1:]
}

// Read-only Mi sensor types are scoped to a household. The public and
// database names differ only by the household prefix. No client-controlled
// type, copy, AI draft or file can manufacture an identity association.
func mijiaIdentityType(key string) bool {
	switch unscopedTypeKey(key) {
	case "mijia_sensor_th", "mijia_sensor_pir", "mijia_sensor_lux", "mijia_door_sensor":
		return true
	}
	return false
}

// Scan results still belong in the type registry for rendering, moving and
// reauthorizing existing items. They cannot serve as creation templates.
func requiresMijiaBinding(key string) bool {
	switch unscopedTypeKey(key) {
	case "mijia", "mijia_desk_lamp": // The virtual picker and its supported lamp.
		return true
	}
	return mijiaIdentityType(key)
}

func (t ItemType) requiresMijiaBinding() bool {
	return requiresMijiaBinding(t.Key) || t.Driver != nil && *t.Driver == mijialan.DriverName
}

const identityRequiresScan = "新增米家设备请由管理员从素材库选择「米家智能设备」扫码绑定。导入或复制无法创建真机。"
