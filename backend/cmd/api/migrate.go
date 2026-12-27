package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

// runAutoMigrations 在开启 AUTO_MIGRATE=true 时幂等执行 sqlDir 下的 0*.sql 迁移；
// 若数据库为全新空库（app_user 无记录）且存在 seed.sql 且未关闭 AUTO_SEED，则一并写入演示数据。
func runAutoMigrations(ctx context.Context, pool *pgxpool.Pool, sqlDir string, autoSeed bool, log *slog.Logger) error {
	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			filename TEXT PRIMARY KEY,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)
	`); err != nil {
		return fmt.Errorf("创建 schema_migrations 失败: %w", err)
	}

	entries, err := os.ReadDir(sqlDir)
	if err != nil {
		return fmt.Errorf("读取 SQL 目录 %s 失败: %w", sqlDir, err)
	}
	var migrations []string
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() && strings.HasPrefix(name, "0") && strings.HasSuffix(name, ".sql") {
			migrations = append(migrations, name)
		}
	}
	sort.Strings(migrations)

	for _, name := range migrations {
		var already bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE filename = $1)`, name).Scan(&already); err != nil {
			return fmt.Errorf("检查迁移 %s 状态失败: %w", name, err)
		}
		if already {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(sqlDir, name))
		if err != nil {
			return fmt.Errorf("读取迁移 %s 失败: %w", name, err)
		}
		if _, err := pool.Exec(ctx, string(raw)); err != nil {
			return fmt.Errorf("执行迁移 %s 失败: %w", name, err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING`, name); err != nil {
			return fmt.Errorf("记录迁移 %s 失败: %w", name, err)
		}
		log.Info("已应用数据库迁移", "file", name)
	}

	if autoSeed {
		seedPath := filepath.Join(sqlDir, "seed.sql")
		if _, err := os.Stat(seedPath); err == nil {
			var userCount int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM app_user`).Scan(&userCount); err == nil && userCount == 0 {
				raw, err := os.ReadFile(seedPath)
				if err != nil {
					return fmt.Errorf("读取 seed.sql 失败: %w", err)
				}
				if _, err := pool.Exec(ctx, string(raw)); err != nil {
					return fmt.Errorf("执行 seed.sql 失败: %w", err)
				}
				log.Info("已写入初始演示数据", "file", seedPath)
			}
		}
	}
	return nil
}
