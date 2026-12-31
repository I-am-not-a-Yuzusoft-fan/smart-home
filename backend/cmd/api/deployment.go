package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Compiled into the branch. A variable alone cannot turn a stable binary
// into an experimental one.
const releaseChannel = "latest"

func deploymentOptions() api.DeploymentOptions {
	local := os.Getenv("K_SERVICE") == "" && os.Getenv("MICRO_GROUP") == ""
	demo := env("DEMO_MODE", strconv.FormatBool(local)) == "true"
	return api.DeploymentOptions{BuildID: env("BUILD_ID", os.Getenv("K_REVISION")), Group: os.Getenv("MICRO_GROUP"), Demo: demo, Channel: releaseChannel, RegistrationCode: os.Getenv("HOUSEHOLD_REGISTRATION_CODE"), AllowCloudDevices: os.Getenv("MIJIA_TRANSPORT") == "cloud"}
}

func (c config) validate() error {
	if c.deployment.BuildID != "" && !regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`).MatchString(c.deployment.BuildID) {
		return errors.New("BUILD_ID 只能使用公开版本号")
	}
	if env("RELEASE_CHANNEL", releaseChannel) != releaseChannel {
		return errors.New("RELEASE_CHANNEL 与构建分支不符")
	}
	if c.maxConns < 4 || c.maxConns > 32 {
		return errors.New("DB_MAX_CONNS 必须在 4 至 32 之间")
	}
	if c.simulatorDelay < 0 || c.simulatorFailureRate < 0 || c.simulatorFailureRate > 1 || c.commandTimeout <= 0 || c.commandTimeout > 15*time.Second || c.devicePollInterval < 0 || c.configTTL <= 0 {
		return errors.New("模拟参数、控制超时、轮询或留存时间配置无效")
	}
	if wake := os.Getenv("DOT_WAKE_SECRET"); wake != "" {
		if !regexp.MustCompile("^[0-9a-f]{64}$").MatchString(wake) || wake == c.sessionSecret || wake == c.deployment.RegistrationCode || c.deployment.Demo || os.Getenv("AGENT_ENABLED") != "true" {
			return errors.New("定时唤醒只用于已启用 Agent 的正式组，需独立的 32 字节随机密钥（64 位小写十六进制）")
		}
	}
	if c.deployment.Demo {
		if os.Getenv("K_SERVICE") != "" || c.deployment.Group != "" {
			return errors.New("云环境或正式组禁用演示模式")
		}
		return nil
	}
	if !regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{2,62}$`).MatchString(c.deployment.Group) {
		return errors.New("请设置独立的 MICRO_GROUP")
	}
	if len(strings.TrimSpace(c.sessionSecret)) < 32 || c.sessionSecret == defaultSessionSecret || len(strings.TrimSpace(c.deployment.RegistrationCode)) < 16 || c.sessionSecret == c.deployment.RegistrationCode {
		return errors.New("需分别配置至少 32 字符的 SESSION_SECRET 和至少 16 字符的 HOUSEHOLD_REGISTRATION_CODE")
	}
	if os.Getenv("DATABASE_URL") == "" || c.autoSeed {
		return errors.New("需指定专用 DATABASE_URL 并关闭 AUTO_SEED")
	}
	if c.transport != "disabled" && c.transport != "cloud" && c.transport != "test" {
		return errors.New("正式环境仅支持 disabled、test 或经明确授权的 cloud 传输")
	}
	if !c.cookieSecure && !strings.HasPrefix(c.addr, "127.0.0.1:") && !strings.HasPrefix(c.addr, "[::1]:") {
		return errors.New("正式环境必须启用安全 Cookie")
	}
	return nil
}

// Check an existing binding before applying any migration or retention job.
func checkDatabaseGroup(ctx context.Context, pool *pgxpool.Pool, o api.DeploymentOptions) error {
	var exists bool
	if err := pool.QueryRow(ctx, "SELECT to_regclass('deployment_guard') IS NOT NULL").Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return nil
	}
	var conflict bool
	if err := pool.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM deployment_guard WHERE group_id<>$1)", o.Group).Scan(&conflict); err != nil {
		return err
	}
	if conflict {
		return errors.New("数据库已属于其他部署组")
	}
	return nil
}

// Take at most one tick across concurrent instances. Avoid holding any lock
// over a user command. Device-level receipts still protect their own writes.
func periodic(ctx context.Context, db *pgxpool.Pool, srv *api.Server, log *slog.Logger, job int64, interval time.Duration, work func(context.Context) error) {
	if interval <= 0 {
		return
	}
	tick := func() {
		if !srv.Active(ctx) {
			return
		}
		jobCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		tag, e := db.Exec(jobCtx, `INSERT INTO background_tick(job_id,next_at) VALUES($1,clock_timestamp()+$2::int*interval '1 millisecond')
 ON CONFLICT(job_id) DO UPDATE SET next_at=EXCLUDED.next_at WHERE background_tick.next_at<=clock_timestamp()`, job, max(1, interval.Milliseconds()))
		if e != nil || tag.RowsAffected() != 1 {
			return
		}
		if !srv.Active(jobCtx) {
			return
		}
		if err := work(jobCtx); err != nil && ctx.Err() == nil {
			log.Warn("后台任务未完成", "task", job)
		}
	}
	tick()
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			tick()
		}
	}
}
