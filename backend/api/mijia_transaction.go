package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type transactionalSecrets interface {
	PutTx(context.Context, pgx.Tx, string, string, *uuid.UUID, []byte) error
}

// Creation and rebinding share one lock order and transaction. Revalidate
// both the local administrator and the QR grant after any wait on a writer.
func (s *Server) withScannedDevice(ctx context.Context, acct Account, session string, chosen mijialan.CloudDevice, apply func(pgx.Tx) error) error {
	home := store.HouseholdFrom(ctx)
	if acct.HouseholdID == nil || *acct.HouseholdID != home || acct.Panel || acct.Policy.Restricted || acct.Policy.Expired(time.Now()) {
		return &agentError{403, gen.FORBIDDEN, "请以当前家庭管理员身份打开画布。"}
	}
	if s.db() == nil || (!s.options.Demo && !s.options.AllowCloudDevices) {
		return &agentError{503, gen.INTERNAL, "当前部署未启用米家绑定。"}
	}
	return store.WithLayoutTx(ctx, s.db(), func(tx pgx.Tx) error {
		sid, _ := ctx.Value(sessionKey{}).(string)
		var current bool
		err := tx.QueryRow(ctx, `SELECT true FROM app_user u JOIN login_session l ON l.user_id=u.id
 WHERE u.id=$1 AND u.household_id=$2 AND u.role='admin' AND u.access_revision::text=$3
 AND l.id=$4 AND l.expires_at>clock_timestamp() FOR SHARE OF u,l NOWAIT`, acct.ID, home, acct.AccessRevision, sid).Scan(&current)
		if errors.Is(err, pgx.ErrNoRows) {
			return &agentError{403, gen.FORBIDDEN, "家庭或账号授权已变更，请重新登录。"}
		}
		if err != nil {
			return err
		}
		if err = apply(tx); err != nil {
			return err
		}
		// The unique index may have waited for an operation by another household.
		if _, err = s.mijiaQR.PeekDevice(session, acct.ID.String(), chosen.DeviceID); err != nil {
			return err
		}
		if chosen.Profile().BindingMode == "identity" {
			return nil
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		key := mijialan.ScopedCredentialKey(home.String(), chosen.DeviceID)
		cloud, ok := s.mijiaQR.PeekCloudSession(session, acct.ID.String())
		if err = s.saveScannedCredentials(ctx, tx, key, strings.TrimSpace(chosen.Token), cloud, ok); err != nil {
			return err
		}
		if s.runtimeSecrets != nil {
			_, err = s.mijiaQR.PeekDevice(session, acct.ID.String(), chosen.DeviceID)
		}
		return err
	})
}

func (s *Server) saveScannedCredentials(ctx context.Context, tx pgx.Tx, key, token string, cloud mijialan.CloudSession, hasSession bool) error {
	failed := &agentError{500, gen.INTERNAL, "保存台灯授权失败，未修改设备绑定。"}
	// The service injects RuntimeConfigStore in both deployment channels.
	// Never fall back to writing plaintext files after a database failure.
	if secrets, ok := s.runtimeSecrets.(transactionalSecrets); ok {
		if !hasSession && s.options.AllowCloudDevices {
			return &agentError{400, gen.VALIDATIONFAILED, "扫码会话缺少云控授权，请重新扫码。"}
		}
		sub, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if err := secrets.PutTx(sub, tx, store.NamespaceMijiaToken, key, nil, []byte(token)); err != nil {
			return failed
		}
		if hasSession && s.mijiaCloudSessions != nil {
			if strings.TrimSpace(cloud.ServiceToken) == "" || strings.TrimSpace(cloud.SSecurity) == "" || strings.TrimSpace(cloud.UserID) == "" {
				return failed
			}
			if strings.TrimSpace(cloud.Region) == "" {
				cloud.Region = "cn"
			}
			data, err := json.Marshal(cloud)
			if err != nil || secrets.PutTx(sub, tx, store.NamespaceMijiaCloudSession, key, nil, data) != nil {
				return failed
			}
		}
		return nil
	}
	// Only stand-alone demo adapters without a runtime database implement this.
	if !s.options.Demo || s.runtimeSecrets != nil || s.mijiaTokens == nil {
		return failed
	}
	if err := s.mijiaTokens.SetToken(key, token); err != nil {
		return failed
	}
	if s.mijiaCloudSessions != nil && hasSession {
		if err := s.mijiaCloudSessions.SetSession(key, cloud); err != nil {
			return failed
		}
	}
	return nil
}

func writeScannedDeviceError(w http.ResponseWriter, err error) {
	switch {
	case writeBindingConflict(w, err):
	case errors.Is(err, store.ErrLayoutChanged):
		writeStaleLayout(w)
	case errors.Is(err, mijialan.ErrQRSessionNotFound), errors.Is(err, mijialan.ErrQRSessionNotReady),
		errors.Is(err, mijialan.ErrQRSessionForbidden), errors.Is(err, mijialan.ErrQRDeviceNotFound):
		writeQRSessionError(w, err, "读取扫码设备失败")
	default:
		explainPlacement(w, err)
	}
}
