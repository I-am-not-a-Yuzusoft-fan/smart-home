package api

import "strings"

// Read-only Mi sensor types are scoped to a household. The public and
// database names differ only by the household prefix. No client-controlled
// type, copy, AI draft or file can manufacture an identity association.
func mijiaIdentityType(key string) bool {
	key = strings.TrimSpace(key)
	switch key[strings.LastIndexByte(key, ':')+1:] {
	case "mijia_sensor_th", "mijia_sensor_pir", "mijia_sensor_lux", "mijia_door_sensor":
		return true
	}
	return false
}

const identityRequiresScan = "米家传感器需由管理员扫码关联。普通导入或复制不能建立设备身份。"
