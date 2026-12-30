package store

import (
	"context"
	"strings"
)

// SharedType identifies the read-only catalogue installed by 0015_catalog.
// Custom names belong to a household, including when two families use the same name.
func SharedType(key string) bool {
	switch key {
	case "sofa", "table", "bed", "wardrobe", "desk", "ceiling_light", "lamp", "desk_lamp", "mijia_desk_lamp", "homekit_desk_lamp", "light_strip", "ac", "fan", "curtain", "smart_window", "smart_lock", "humidifier", "purifier", "smart_tv", "smart_plug", "sensor_th", "sensor_lux", "sensor_pir", "door_sensor":
		return true
	}
	return false
}

func typePrefix(ctx context.Context) string {
	if HouseholdFrom(ctx) == DefaultHouseholdID {
		return ""
	}
	return "home:" + HouseholdFrom(ctx).String() + ":"
}

func StoredTypeKey(ctx context.Context, key string) string {
	// A storage key is never accepted on the wire, even in the demonstration home.
	if strings.Contains(key, ":") {
		return ""
	}
	if SharedType(key) {
		return key
	}
	return typePrefix(ctx) + key
}

func PublicTypeKey(ctx context.Context, key string) string {
	if SharedType(key) {
		return key
	}
	prefix := typePrefix(ctx)
	if !strings.HasPrefix(key, prefix) {
		return ""
	}
	name := strings.TrimPrefix(key, prefix)
	if strings.Contains(name, ":") {
		return ""
	}
	return name
}
