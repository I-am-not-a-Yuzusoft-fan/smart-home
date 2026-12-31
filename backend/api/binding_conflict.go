package api

import (
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
)

// Never disclose a different item's name, household, target ID, or the
// database's key detail in a binding error.
func writeBindingConflict(w http.ResponseWriter, err error) bool {
	var pg *pgconn.PgError
	if !errors.As(err, &pg) {
		return false
	}
	switch {
	case pg.Code == "23505" && (pg.ConstraintName == "physical_target_owner" || pg.ConstraintName == "mijia_link_owner"):
		writeError(w, http.StatusConflict, gen.CONFLICT, "该实体设备已有绑定。请管理员核实归属，解除原绑定后再重新绑定。")
	case pg.Code == "55P03" && pg.ConstraintName == "physical_binding_busy":
		writeError(w, http.StatusConflict, gen.CONFLICT, "设备正在执行或采样，请等待完成后再删除或变更绑定。")
	default:
		return false
	}
	return true
}
