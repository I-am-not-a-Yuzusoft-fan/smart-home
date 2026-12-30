package control

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// Only these built-in types have a physical identity covered by the database
// uniqueness rule. A custom driver alias cannot acquire a second lease.
func verifyPhysicalBinding(ctx context.Context, tx pgx.Tx, c Command, d commandItem) error {
	var driver string
	var fields []string
	switch d.typeKey {
	case "mijia_desk_lamp":
		driver, fields = "mijia-lan", []string{"model", "deviceId", "ip"}
	case "homekit_desk_lamp":
		// IP and name are discovery hints. They are not stable identities.
		driver, fields = "homekit-lan", []string{"accessoryId"}
	default:
		if d.driver == "mijia-lan" || d.driver == "homekit-lan" {
			return ErrForbidden
		}
		return nil
	}
	if d.driver != driver {
		return &CommandError{"VALIDATION_FAILED", "实体设备驱动异常，请联系管理员核实设备类型"}
	}
	binding := bindingOf(d.attrs)
	for _, field := range fields {
		value, ok := binding[field].(string)
		if !ok || strings.TrimSpace(value) == "" || strings.TrimSpace(value) != value {
			return &CommandError{"VALIDATION_FAILED", "实体设备未接入、绑定无效或因重复绑定已停用，请管理员核实设备归属后使用唯一设备标识重新绑定"}
		}
	}
	// Serialize only the short admission transaction with unbind, transfer and
	// delete. After commit the database trigger checks the active device lease.
	var same bool
	err := tx.QueryRow(ctx, `SELECT type_key=$3 AND attrs=$4::jsonb AND updated_at=$5 AND to_regclass('physical_target_owner') IS NOT NULL
      FROM item WHERE id=$1 AND household_id=$2 FOR SHARE`,
		c.ItemID, store.HouseholdFrom(ctx), d.typeKey, d.attrs, d.updatedAt).Scan(&same)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !same {
		return conflict("设备绑定已变更或尚未完成归属校验，请管理员核实后重新确认")
	}
	return err
}

// Local diagnostic routes can receive unsaved bindings. Do not let a local
// pairing store be used to test or pair another household's known target.
func (h *Handler) verifyDiagnosticBinding(ctx context.Context, driver string, binding map[string]any) error {
	var kind, field string
	switch driver {
	case "mijia-lan":
		kind, field = "mijia_desk_lamp", "deviceId"
	case "homekit-lan":
		kind, field = "homekit_desk_lamp", "accessoryId"
	default:
		return nil
	}
	id, _ := binding[field].(string)
	if strings.TrimSpace(id) == "" {
		if driver == "mijia-lan" {
			// The Mi driver rejects missing deviceId before opening a transport.
			return nil
		}
		return &CommandError{"VALIDATION_FAILED", "请使用唯一 accessoryId 核实配件，不能只按名称或 IP 配对"}
	}
	if h.pool == nil {
		return ErrForbidden
	}
	var occupied bool
	err := h.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM item
     WHERE household_id<>$1 AND type_key=$2
       AND physical_target_key(type_key,attrs)=physical_target_key($2,jsonb_build_object('binding',jsonb_build_object($3::text,$4::text))))`,
		store.HouseholdFrom(ctx), kind, field, strings.TrimSpace(id)).Scan(&occupied)
	if err != nil {
		return ErrForbidden
	}
	if occupied {
		return conflict("该实体设备已有绑定，请管理员核实设备归属")
	}
	return nil
}
