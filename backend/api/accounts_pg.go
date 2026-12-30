package api

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	openapi_types "github.com/oapi-codegen/runtime/types"

	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

var (
	ErrHouseholdLimit     = errors.New("本部署已达到 3 户上限，请联系组管理员")
	ErrUsernameExists     = errors.New("用户名已存在")
	ErrInvalidInviteToken = errors.New("家庭绑定码无效或已失效")
)

// HouseholdMember 表示家庭组内成员的非敏感信息。
type HouseholdMember struct {
	Panel       bool                   `json:"panel,omitempty"`
	ID          string                 `json:"id"`
	Username    string                 `json:"username"`
	DisplayName string                 `json:"displayName"`
	Role        string                 `json:"role"`
	Policy      itemstore.AccessPolicy `json:"policy"`
}

// HouseholdStore 是账号注册、家庭绑定与邀请码管理的数据层接缝。
type HouseholdStore interface {
	RegisterUser(ctx context.Context, username, displayName, passwordHash, role, householdName string) (Account, error)
	BindMemberToHousehold(ctx context.Context, userID uuid.UUID, inviteToken string) (Account, error)
	RotateInviteToken(ctx context.Context, householdID uuid.UUID) (string, error)
	ListHouseholdMembers(ctx context.Context, householdID uuid.UUID) ([]HouseholdMember, error)
}

// PGAccounts 用 PostgreSQL 实现 AccountStore 与 HouseholdStore。
type PGAccounts struct {
	blockDemo bool
	pool      *pgxpool.Pool
	queries   *storegen.Queries
}

// NewPGAccounts 保留原有构造签名以兼容既有测试。
func NewPGAccounts(q *storegen.Queries) *PGAccounts { return &PGAccounts{queries: q} }

// NewPGAccountsWithPool 构造支持多家庭组管理的账号存储。
func NewPGAccountsWithPool(pool *pgxpool.Pool) *PGAccounts {
	return &PGAccounts{pool: pool, queries: storegen.New(pool)}
}

// AccountByUsername 按用户名查账号（含家庭信息与管理员邀请码）。
func (a *PGAccounts) AccountByUsername(ctx context.Context, username string) (Account, error) {
	if a.pool != nil {
		return a.scanAccount(ctx, `
			SELECT u.id, u.username, u.display_name, u.password_hash, u.role,
			       u.household_id, COALESCE(h.name, ''), COALESCE(h.invite_token, ''),u.access_revision::text,u.access_policy, COALESCE(h.time_zone,'Asia/Shanghai'), u.panel
			FROM app_user u
			LEFT JOIN household h ON h.id = u.household_id
			WHERE u.username = $1
		`, username)
	}
	row, err := a.queries.GetUserByUsername(ctx, username)
	if err != nil {
		return Account{}, translate(err)
	}
	return account(row.ID, row.Username, row.DisplayName, row.PasswordHash, row.Role), nil
}

// AccountByID 按 id 查账号，用于会话续期时确认用户仍然存在并加载所属家庭。
func (a *PGAccounts) AccountByID(ctx context.Context, id openapi_types.UUID) (Account, error) {
	if a.pool != nil {
		return a.scanAccount(ctx, `
			SELECT u.id, u.username, u.display_name, u.password_hash, u.role,
			       u.household_id, COALESCE(h.name, ''), COALESCE(h.invite_token, ''),u.access_revision::text,u.access_policy, COALESCE(h.time_zone,'Asia/Shanghai'), u.panel
			FROM app_user u
			LEFT JOIN household h ON h.id = u.household_id
			WHERE u.id = $1
		`, uuid.UUID(id))
	}
	row, err := a.queries.GetUserByID(ctx, pgUUID(id))
	if err != nil {
		return Account{}, translate(err)
	}
	return account(row.ID, row.Username, row.DisplayName, row.PasswordHash, row.Role), nil
}

func (a *PGAccounts) scanAccount(ctx context.Context, query string, arg any) (Account, error) {
	var panel bool
	var (
		id            uuid.UUID
		username      string
		displayName   string
		passwordHash  string
		role          string
		householdID   *uuid.UUID
		householdName string
		inviteToken   string
		rev, zone     string
		policy        itemstore.AccessPolicy
	)
	err := a.pool.QueryRow(ctx, query, arg).Scan(
		&id, &username, &displayName, &passwordHash, &role,
		&householdID, &householdName, &inviteToken, &rev, &policy, &zone, &panel,
	)
	if err != nil {
		return Account{}, translate(err)
	}
	if role != "admin" {
		inviteToken = ""
	}
	return Account{
		ID:            openapi_types.UUID(id),
		Username:      username,
		DisplayName:   displayName,
		PasswordHash:  passwordHash,
		Role:          role,
		HouseholdID:   householdID,
		HouseholdName: householdName,
		Panel:         panel,
		InviteToken:   inviteToken, AccessRevision: rev, Policy: policy, TimeZone: zone,
	}, nil
}

// RegisterUser 注册新用户：
// - admin：自动创建新的独立家庭组、初始化 plan_meta 并生成家庭绑定邀请码；
// - member：创建未绑定家庭的普通成员账号（household_id = NULL），需绑定后才能进入系统。
func (a *PGAccounts) RegisterUser(ctx context.Context, username, displayName, passwordHash, role, householdName string) (Account, error) {
	if a.pool == nil {
		return Account{}, errors.New("账号存储未启用多家庭支持")
	}
	tx, err := a.pool.Begin(ctx)
	if err != nil {
		return Account{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		hid         *uuid.UUID
		hName       string
		inviteToken string
	)
	if role == "admin" {
		// A transaction lock covers both the count and the new row, including across revisions.
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(98951,3)"); err != nil {
			return Account{}, err
		}
		var count int
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM household WHERE id<>$1", itemstore.DefaultHouseholdID).Scan(&count); err != nil {
			return Account{}, err
		}
		if count >= 3 {
			return Account{}, ErrHouseholdLimit
		}
		newHID := uuid.New()
		hName = strings.TrimSpace(householdName)
		if hName == "" {
			hName = displayName + "的家"
		}
		inviteToken = itemstore.GenerateInviteToken()
		if _, err := tx.Exec(ctx, `
			INSERT INTO household (id, name, invite_token)
			VALUES ($1, $2, $3)
		`, newHID, hName, inviteToken); err != nil {
			return Account{}, err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO plan_meta (id, household_id, version)
			VALUES (1, $1, 1)
			ON CONFLICT (household_id) DO NOTHING
		`, newHID); err != nil {
			return Account{}, err
		}
		hid = &newHID
	}

	userID := uuid.New()
	if _, err := tx.Exec(ctx, `
		INSERT INTO app_user (id, username, display_name, password_hash, role, household_id)
		VALUES ($1, $2, $3, $4, $5, $6)
	`, userID, username, displayName, passwordHash, role, hid); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return Account{}, ErrUsernameExists
		}
		return Account{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return Account{}, err
	}
	return Account{
		ID:           openapi_types.UUID(userID),
		Username:     username,
		DisplayName:  displayName,
		PasswordHash: passwordHash,
		Role:         role,
		HouseholdID:  hid, AccessRevision: "1", TimeZone: "Asia/Shanghai", Policy: itemstore.AccessPolicy{Grants: []itemstore.Grant{}},
		HouseholdName: hName,
		InviteToken:   inviteToken,
	}, nil
}

// BindMemberToHousehold 用管理员生成的家庭绑定码把普通成员加入对应家庭组。
func (a *PGAccounts) BindMemberToHousehold(ctx context.Context, userID uuid.UUID, inviteToken string) (Account, error) {
	if a.pool == nil {
		return Account{}, errors.New("账号存储未启用多家庭支持")
	}
	token := strings.ToUpper(strings.TrimSpace(inviteToken))
	if token == "" {
		return Account{}, ErrInvalidInviteToken
	}
	return a.bind(ctx, userID, token)
}

// RotateInviteToken 为管理员的家庭重新生成新的家庭绑定码。
func (a *PGAccounts) RotateInviteToken(ctx context.Context, householdID uuid.UUID) (string, error) {
	if a.pool == nil {
		return "", errors.New("账号存储未启用多家庭支持")
	}
	token := itemstore.GenerateInviteToken()
	if _, err := a.pool.Exec(ctx, `
		WITH rotated AS (UPDATE household SET invite_token = $1, updated_at = now() WHERE id = $2 RETURNING id)
        DELETE FROM guest_invite WHERE panel AND household_id IN(SELECT id FROM rotated)
	`, token, householdID); err != nil {
		return "", err
	}
	return token, nil
}

// ListHouseholdMembers 列出当前家庭组内所有成员。
func (a *PGAccounts) ListHouseholdMembers(ctx context.Context, householdID uuid.UUID) ([]HouseholdMember, error) {
	if a.pool == nil {
		return nil, nil
	}
	rows, err := a.pool.Query(ctx, `
		SELECT id, username, display_name, role,access_policy,panel
		FROM app_user
		WHERE household_id = $1
		ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at ASC
	`, householdID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]HouseholdMember, 0)
	for rows.Next() {
		var id uuid.UUID
		var m HouseholdMember
		if err := rows.Scan(&id, &m.Username, &m.DisplayName, &m.Role, &m.Policy, &m.Panel); err != nil {
			return nil, err
		}
		m.ID = id.String()
		out = append(out, m)
	}
	return out, rows.Err()
}

func translate(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrAccountNotFound
	}
	return err
}

func account(id pgtype.UUID, username, displayName, hash, role string) Account {
	defaultHID := itemstore.DefaultHouseholdID
	return Account{
		ID:            apiUUID(id),
		Username:      username,
		DisplayName:   displayName,
		PasswordHash:  hash,
		Role:          role,
		HouseholdID:   &defaultHID,
		HouseholdName: "默认示例家庭",
	}
}

func apiUUID(p pgtype.UUID) openapi_types.UUID {
	var u openapi_types.UUID
	if p.Valid {
		copy(u[:], p.Bytes[:])
	}
	return u
}

func pgUUID(u openapi_types.UUID) pgtype.UUID {
	return pgtype.UUID{Bytes: [16]byte(u), Valid: true}
}
