package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestConcurrentColdStartAndUpgrade(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("需要专用测试库")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal("数据库配置错误")
	}
	schema := "cold_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if _, err := pool.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, e := pool.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE"); e != nil {
			t.Error(e)
		}
	}()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	finish := make(chan error, 6)
	for i := 0; i < cap(finish); i++ {
		go func() { finish <- runAutoMigrations(ctx, pool, "../../../sql", false, log) }()
	}
	for i := 0; i < cap(finish); i++ {
		if err := <-finish; err != nil {
			t.Error(err)
		}
	}
	if t.Failed() {
		return
	}
	var users, types int
	if err := pool.QueryRow(ctx, "SELECT (SELECT count(*) FROM app_user),(SELECT count(*) FROM item_type)").Scan(&users, &types); err != nil || users != 0 || types != 24 {
		t.Fatalf("cold start users=%d types=%d err=%v", users, types, err)
	}
	if _, err := pool.Exec(ctx, "UPDATE schema_migrations SET checksum='drift' WHERE filename='0013_access.sql'"); err != nil {
		t.Fatal(err)
	}
	if err := runAutoMigrations(ctx, pool, "../../../sql", false, log); err == nil {
		t.Fatal("ignored modified migration")
	}
}
