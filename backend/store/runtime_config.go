package store

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultRuntimeConfigTTL 为未登录自动过期时长（7 天）。
	DefaultRuntimeConfigTTL = 7 * 24 * time.Hour

	NamespaceButlerModel       = "butler_model"
	NamespaceMijiaToken        = "mijia_token"
	NamespaceMijiaCloudSession = "mijia_cloud_session"
)

// RuntimeConfigStore 在 PostgreSQL 中以 AES-256-GCM 密文持久化运行期敏感配置
// （个人 LLM API 配置、米家台灯 token 与云会话），并按 deployEpoch（蓝绿版本共享的凭据代次）
// 与 7 天未登录活跃时间自动过期。
type RuntimeConfigStore struct {
	pool        *pgxpool.Pool
	key         [32]byte
	deployEpoch string
	ttl         time.Duration
}

// NewRuntimeConfigStore 构造加密运行期配置存储。
func NewRuntimeConfigStore(pool *pgxpool.Pool, secret, deployEpoch string, ttl time.Duration) *RuntimeConfigStore {
	if ttl <= 0 {
		ttl = DefaultRuntimeConfigTTL
	}
	epoch := strings.TrimSpace(deployEpoch)
	if epoch == "" {
		epoch = "local"
	}
	return &RuntimeConfigStore{
		pool:        pool,
		key:         sha256.Sum256([]byte("smarthome-runtime-config:" + secret)),
		deployEpoch: epoch,
		ttl:         ttl,
	}
}

func (s *RuntimeConfigStore) DeployEpoch() string {
	if s == nil {
		return ""
	}
	return s.deployEpoch
}

func (s *RuntimeConfigStore) aad(namespace, configKey string) []byte {
	return []byte(namespace + ":" + configKey + ":" + s.deployEpoch)
}

func (s *RuntimeConfigStore) encrypt(namespace, configKey string, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(s.key[:])
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}
	return gcm.Seal(nonce, nonce, plaintext, s.aad(namespace, configKey)), nil
}

func (s *RuntimeConfigStore) decrypt(namespace, configKey string, ciphertext []byte) ([]byte, error) {
	block, err := aes.NewCipher(s.key[:])
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonceSize := gcm.NonceSize()
	if len(ciphertext) < nonceSize {
		return nil, errors.New("ciphertext too short")
	}
	nonce, body := ciphertext[:nonceSize], ciphertext[nonceSize:]
	return gcm.Open(nil, nonce, body, s.aad(namespace, configKey))
}

// Get 读取当前部署版本且未超过 7 天未登录期限的配置；若不存在或已过期返回 (nil, false, nil)。
func (s *RuntimeConfigStore) Get(ctx context.Context, namespace, configKey string) ([]byte, bool, error) {
	if s == nil || s.pool == nil {
		return nil, false, nil
	}
	var ciphertext []byte
	var lastActive time.Time
	err := s.pool.QueryRow(ctx, `
		SELECT ciphertext, last_active_at
		FROM runtime_secret_config
		WHERE namespace = $1 AND config_key = $2 AND deploy_epoch = $3
	`, namespace, configKey, s.deployEpoch).Scan(&ciphertext, &lastActive)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if time.Since(lastActive) > s.ttl {
		// 超过 7 天未登录，惰性清理
		_, _ = s.pool.Exec(ctx, `DELETE FROM runtime_secret_config WHERE namespace = $1 AND config_key = $2 AND deploy_epoch=$3 AND last_active_at=$4`, namespace, configKey, s.deployEpoch, lastActive)
		return nil, false, nil
	}
	plain, err := s.decrypt(namespace, configKey, ciphertext)
	if err != nil {
		return nil, false, fmt.Errorf("解密运行期配置失败: %w", err)
	}
	return plain, true, nil
}

// Put 加密保存配置，并记录当前部署版本与活跃时间。
func (s *RuntimeConfigStore) Put(ctx context.Context, namespace, configKey string, ownerUserID *uuid.UUID, plaintext []byte) error {
	if s == nil || s.pool == nil {
		return errors.New("运行期配置存储未初始化")
	}
	return s.put(ctx, s.pool, namespace, configKey, ownerUserID, plaintext)
}

// PutTx shares the caller's transaction, including the layout lock. No
// additional pool slot is needed while a scanned device is being bound.
func (s *RuntimeConfigStore) PutTx(ctx context.Context, tx pgx.Tx, namespace, configKey string, ownerUserID *uuid.UUID, plaintext []byte) error {
	if s == nil || tx == nil || s.pool == nil {
		return errors.New("运行期配置事务未初始化")
	}
	return s.put(ctx, tx, namespace, configKey, ownerUserID, plaintext)
}

func (s *RuntimeConfigStore) put(ctx context.Context, db storegen.DBTX, namespace, configKey string, ownerUserID *uuid.UUID, plaintext []byte) error {
	ciphertext, err := s.encrypt(namespace, configKey, plaintext)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	_, err = db.Exec(ctx, `
		INSERT INTO runtime_secret_config (namespace, config_key, owner_user_id, deploy_epoch, ciphertext, last_active_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $6)
		ON CONFLICT (namespace, config_key) DO UPDATE SET
			owner_user_id  = EXCLUDED.owner_user_id,
			deploy_epoch   = EXCLUDED.deploy_epoch,
			ciphertext     = EXCLUDED.ciphertext,
			last_active_at = EXCLUDED.last_active_at,
			updated_at     = EXCLUDED.updated_at
	`, namespace, configKey, ownerUserID, s.deployEpoch, ciphertext, now)
	return err
}

// Delete 删除指定配置项。
func (s *RuntimeConfigStore) Delete(ctx context.Context, namespace, configKey string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM runtime_secret_config WHERE namespace = $1 AND config_key = $2 AND deploy_epoch=$3`, namespace, configKey, s.deployEpoch)
	return err
}

// TouchUserActivity 刷新指定用户的个人配置及共享智能设备配置的最近活跃时间（续期 7 天窗口）。
func (s *RuntimeConfigStore) TouchUserActivity(ctx context.Context, userID uuid.UUID) error {
	if s == nil || s.pool == nil {
		return nil
	}
	now := time.Now().UTC()
	cutoff := now.Add(-s.ttl)
	_, err := s.pool.Exec(ctx, `
		UPDATE runtime_secret_config
		SET last_active_at = $1
		WHERE deploy_epoch = $2
		  AND last_active_at >= $3
		  AND (owner_user_id = $4 OR (namespace IN ($5, $6) AND EXISTS (
 SELECT 1 FROM app_user u WHERE u.id=$4 AND u.household_id IS NOT NULL
 AND split_part(config_key,':',1)=u.household_id::text AND position(':' IN config_key)>0
 AND (u.access_policy->>'expiresAt' IS NULL OR (u.access_policy->>'expiresAt')::timestamptz>now())
 )))
	`, now, s.deployEpoch, cutoff, userID, NamespaceMijiaToken, NamespaceMijiaCloudSession)
	return err
}

// PurgeStale 仅清理到期条目，不因发布或回滚删除尚在有效期内的其他代次。
func (s *RuntimeConfigStore) PurgeStale(ctx context.Context) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	cutoff := time.Now().UTC().Add(-s.ttl)
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM runtime_secret_config
		WHERE last_active_at < $1
	`, cutoff)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
