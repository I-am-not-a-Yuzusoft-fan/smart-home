package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Only strip standalone outer transaction delimiters from our checked-in
// scripts. PL/pgSQL function bodies and DO blocks remain intact.
var outerTransaction = regexp.MustCompile(`(?im)^[ \t]*(?:BEGIN|COMMIT);[ \t]*$`)

func runAutoMigrations(ctx context.Context, pool *pgxpool.Pool, sqlDir string, autoSeed bool, log *slog.Logger) error {
	entries, err := os.ReadDir(sqlDir)
	if err != nil {
		return fmt.Errorf("读取迁移目录: %w", err)
	}
	var names []string
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() && strings.HasPrefix(name, "0") && strings.HasSuffix(name, ".sql") {
			names = append(names, name)
		}
	}
	if len(names) == 0 {
		return fmt.Errorf("迁移目录为空")
	}
	sort.Strings(names)
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	// Serialise concurrent cold starts across both channels. Transaction-scoped
	// locks cannot leak to the next request that borrows a pooled connection.
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7594271333421);
 CREATE TABLE IF NOT EXISTS schema_migrations(filename text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now());
 ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text`); err != nil {
		return err
	}
	var applied []string
	for _, name := range names {
		raw, err := os.ReadFile(filepath.Join(sqlDir, name))
		if err != nil {
			return err
		}
		script := strings.ReplaceAll(string(raw), "\r\n", "\n")
		sum := fmt.Sprintf("%x", sha256.Sum256([]byte(script)))
		var checksum string
		err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT COALESCE(checksum,'legacy') FROM schema_migrations WHERE filename=$1),'')`, name).Scan(&checksum)
		if err != nil {
			return err
		}
		switch checksum {
		case sum:
			continue
		case "legacy":
			// The #95 ledger recorded names only. Pin the checked out SQL once.
			if _, err := tx.Exec(ctx, "UPDATE schema_migrations SET checksum=$2 WHERE filename=$1", name, sum); err != nil {
				return err
			}
			continue
		case "":
		default:
			return fmt.Errorf("已发布迁移 %s 的校验值改变，请新增迁移文件", name)
		}
		if _, err := tx.Exec(ctx, outerTransaction.ReplaceAllString(script, "")); err != nil {
			return fmt.Errorf("执行 %s 失败: %w", name, err)
		}
		if _, err := tx.Exec(ctx, "INSERT INTO schema_migrations(filename,checksum) VALUES($1,$2)", name, sum); err != nil {
			return err
		}
		applied = append(applied, name)
	}
	if autoSeed {
		var empty bool
		if err = tx.QueryRow(ctx, "SELECT NOT EXISTS(SELECT 1 FROM app_user)").Scan(&empty); err != nil {
			return err
		}
		if empty {
			raw, err := os.ReadFile(filepath.Join(sqlDir, "seed.sql"))
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, outerTransaction.ReplaceAllString(strings.ReplaceAll(string(raw), "\r\n", "\n"), "")); err != nil {
				return fmt.Errorf("写入演示数据: %w", err)
			}
			applied = append(applied, "seed.sql")
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	if len(applied) > 0 {
		log.Info("数据库迁移已提交", "files", applied)
	}
	return nil
}
