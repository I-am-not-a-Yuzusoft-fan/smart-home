// Package controltest isolates control and API tests which share seed devices.
package controltest

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func Open(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("CI 上必须设置 TEST_DATABASE_URL")
		}
		t.Skip("未设置 TEST_DATABASE_URL，跳过需要数据库的测试")
	}
	// API 和 control 接缝都会执行同一个 seed 场景。用独立 schema 隔离单测，
	// 避免其它包或上一个用例的接管、执行锁、历史记录影响本轮行为。
	ctx := context.Background()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	name := "control_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	quoted := pgx.Identifier{name}.Sanitize()
	cfg.ConnConfig.RuntimeParams["search_path"] = name
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("连接数据库失败: %v", err)
	}
	t.Cleanup(pool.Close)
	if _, err := pool.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	paths, err := filepath.Glob(filepath.Join("..", "..", "sql", "0*.sql"))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range append(paths, filepath.Join("..", "..", "sql", "seed.sql")) {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, string(raw)); err != nil {
			t.Fatalf("%s %v", path, err)
		}
	}
	return pool
}

// Scope the application's existing integration test helpers to the same schema.
// The caller must not use t.Parallel while the process environment is scoped.
func Scope(t *testing.T) {
	t.Helper()
	pool := Open(t)
	schema := pool.Config().ConnConfig.RuntimeParams["search_path"]
	raw := os.Getenv("TEST_DATABASE_URL")
	if strings.HasPrefix(raw, "postgresql://") || strings.HasPrefix(raw, "postgres://") {
		dsn, err := url.Parse(raw)
		if err != nil {
			t.Fatal("无法解析测试库连接")
		}
		q := dsn.Query()
		q.Set("search_path", schema)
		dsn.RawQuery = q.Encode()
		t.Setenv("TEST_DATABASE_URL", dsn.String())
	} else {
		t.Setenv("TEST_DATABASE_URL", raw+" search_path="+schema)
	}
}
