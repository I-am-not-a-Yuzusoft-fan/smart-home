// 命令 api 启动 HTTP 服务：读配置、连库、装配五层里的接口层与控制/数据适配器。
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/homekit"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

const (
	version              = "0.1.0"
	defaultSessionSecret = "dev-only-session-secret-change-me"
)

func main() {
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	cfg := loadConfig()
	if cfg.sessionSecret == defaultSessionSecret {
		log.Warn("正在使用默认会话密钥，仅限本地开发；部署前必须设置 SESSION_SECRET")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := pgxpool.New(ctx, cfg.databaseURL)
	if err != nil {
		log.Error("连接数据库失败", "err", err)
		os.Exit(1)
	}
	defer pool.Close()

	if err := pool.Ping(ctx); err != nil {
		log.Error("数据库不可达", "err", err, "hint", "先跑 scripts/reset.sh 或 docker compose up -d db")
		os.Exit(1)
	}

	if cfg.autoMigrate {
		if err := runAutoMigrations(ctx, pool, cfg.sqlDir, cfg.autoSeed, log); err != nil {
			log.Error("自动数据库迁移失败", "err", err)
			os.Exit(1)
		}
	}

	// 加密持久化运行期配置（个人外部 LLM API 配置、米家台灯 token 与云会话）：
	// 同一部署版本跨冷启动保留；超过 7 天未登录或重新部署（K_REVISION 变化）时自动清除。
	runtimeSecrets := itemstore.NewRuntimeConfigStore(pool, cfg.sessionSecret, cfg.deployEpoch, cfg.configTTL)
	if purged, err := runtimeSecrets.PurgeStale(ctx); err != nil {
		log.Warn("清理过期/旧部署运行期配置失败（若表尚未迁移可忽略）", "err", err)
	} else if purged > 0 {
		log.Info("已清理旧部署或超期未登录的运行期配置", "deleted", purged, "deployEpoch", cfg.deployEpoch)
	}

	// 驱动注册表：模拟器是内置驱动；米家等插件在各自包里注册，控制层不感知。
	simAdapter := device.NewSimulatorAdapter(cfg.simulatorDelay, cfg.simulatorFailureRate)
	registry := device.NewRegistry()
	if err := registry.Register(device.NewSimulatorDriver(simAdapter)); err != nil {
		log.Error("注册内置模拟器驱动失败", "err", err)
		os.Exit(1)
	}
	// 米家台灯插件：
	// - 默认 miio：真实局域网 miIO UDP 54321 加密传输（本地开发默认）；
	// - cloud：通过小米云 RC4 RPC 远程控制真实米家设备（适合云端部署）；
	// - test：进程内测试设备。
	// token 与云会话加密持久化到运行期配置表（7 天未登录或重部署自动失效），不写日志、不进前端。
	tokenFile := env("MIJIA_CREDENTIALS_FILE", filepath.Join(".cache", "mijia-credentials.json"))
	tokenStore := &persistentMijiaTokenStore{
		file:   mijialan.NewFileTokenStore(tokenFile),
		remote: runtimeSecrets,
	}
	cloudSessionFile := env("MIJIA_CLOUD_SESSION_FILE", filepath.Join(".cache", "mijia-cloud-sessions.json"))
	cloudSessions := &persistentMijiaCloudSessionStore{
		file:   mijialan.NewFileCloudSessionStore(cloudSessionFile),
		remote: runtimeSecrets,
	}
	xiaomiCloud := mijialan.NewXiaomiCloudClient()
	log.Info("米家凭据文件", "path", tokenFile)
	mijiaMode := env("MIJIA_TRANSPORT", "miio")
	mijiaOpts := mijialan.Options{Tokens: tokenStore}
	switch mijiaMode {
	case "test":
		// 使用默认进程内测试传输
	case "cloud":
		mijiaOpts.NewTransport = func(binding device.Binding) mijialan.Transport {
			return mijialan.NewCloudTransport(binding, xiaomiCloud, cloudSessions)
		}
	default:
		mijiaOpts.NewTransport = func(binding device.Binding) mijialan.Transport {
			return mijialan.NewMiIOTransport(binding, tokenStore, mijialan.MiIOConfig{})
		}
	}
	log.Info("米家驱动传输模式", "mode", mijiaMode)
	if err := registry.Register(mijialan.NewDriverWithOptions(mijiaOpts)); err != nil {
		log.Error("注册 mijia-lan 驱动失败", "err", err)
		os.Exit(1)
	}
	// HomeKit 插件：配对密钥只存本地未入库 store；设置码只在配对请求中一次性使用。
	homekitStore := env("HOMEKIT_PAIRING_STORE", filepath.Join(".cache", "homekit-pairings"))
	if hkClient, err := homekit.NewHkClient(homekitStore); err != nil {
		log.Warn("HomeKit 插件未启用（pairing store 初始化失败）", "err", err)
	} else {
		log.Info("HomeKit pairing store", "path", homekitStore)
		if err := registry.Register(homekit.NewDriver(hkClient)); err != nil {
			log.Error("注册 homekit-lan 驱动失败", "err", err)
			os.Exit(1)
		}
	}
	log.Info("已注册设备驱动", "drivers", registry.Names())
	adapter := device.NewMultiAdapter(registry)
	defer func() {
		if err := adapter.Close(); err != nil {
			log.Warn("关闭设备适配器失败", "err", err)
		}
		if err := registry.Close(); err != nil {
			log.Warn("关闭驱动失败", "err", err)
		}
	}()
	commandHandler := control.NewCommandHandler(
		pool,
		adapter,
		cfg.commandTimeout,
	)
	hub := api.NewHub(storegen.New(pool))
	hub.SetPool(pool)
	commandHandler.SetBroadcaster(hub)

	srv := api.New(
		api.NewPGAccountsWithPool(pool),
		api.NewPGPlan(pool),
		api.NewPGItemTypes(pool),
		itemstore.NewItems(pool),
		commandHandler,
		api.NewSessionCodec(cfg.sessionSecret, cfg.sessionTTL),
		cfg.cookieSecure,
		version,
		log,
	)
	srv.SetRuntimeSecrets(runtimeSecrets)
	if cfg.staticDir != "" {
		srv.SetStaticDir(cfg.staticDir)
		log.Info("已启用前端静态托管", "dir", cfg.staticDir)
	}
	simEnv := control.NewSimEnvStore()
	modeRunner := control.NewModeRunner(pool, commandHandler, hub)
	modeRunner.SetSimEnv(simEnv)
	modeRunner.SetYields(commandHandler.Yields())
	srv.SetHub(hub)
	srv.SetSimEnv(simEnv)
	srv.SetModeRunner(modeRunner)
	llmClient := policy.NewLLMClient(policy.LoadLLMConfigFromEnv())
	srv.SetButler(itemstore.NewButlerStore(pool), llmClient)
	srv.StartButlerSessionCleanup(ctx)
	srv.SetMijiaQR(mijialan.NewQRSessionManager(xiaomiCloud), tokenStore)
	srv.SetMijiaCloudSessions(cloudSessions)
	if llmClient.Configured() {
		log.Info("智能管家已启用外部 LLM", "model", llmClient.Model())
	} else {
		log.Info("智能管家未配置外部 LLM 密钥，将使用本地关键词降级解析器")
	}

	// NFR-16: 每日定时清理超过 30 天的 state_history、90 天的 command_log 与超过 7 天未登录的运行期配置
	go func() {
		if hist, cmd, err := commandHandler.CleanupRetention(ctx); err == nil && (hist > 0 || cmd > 0) {
			log.Info("已执行历史与日志留存清理", "stateHistoryDeleted", hist, "commandLogDeleted", cmd)
		}
		ticker := time.NewTicker(24 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if hist, cmd, err := commandHandler.CleanupRetention(ctx); err == nil && (hist > 0 || cmd > 0) {
					log.Info("已执行历史与日志留存清理", "stateHistoryDeleted", hist, "commandLogDeleted", cmd)
				}
				if purged, err := runtimeSecrets.PurgeStale(ctx); err == nil && purged > 0 {
					log.Info("已清理超期未登录的运行期配置", "deleted", purged)
				}
			}
		}
	}()

	sensorReporter := control.NewSensorReporter(pool, hub)
	srv.SetSensorReporter(sensorReporter)
	go func() {
		_ = sensorReporter.Report(ctx)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_ = sensorReporter.Report(ctx)
			}
		}
	}()

	// 定时轮询支持 StatePoller 的真实设备（如米家智能台灯），
	// 仅在有前端 WebSocket 在线或新页面接入时同步物理开关/外部 App 变化。
	if cfg.devicePollInterval > 0 {
		devicePoller := control.NewDevicePoller(pool, registry, hub, log)
		hub.SetOnConnect(func() {
			_ = devicePoller.Poll(ctx)
		})
		go func() {
			ticker := time.NewTicker(cfg.devicePollInterval)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if hub.HasSubscribers() {
						_ = devicePoller.Poll(ctx)
					}
				}
			}
		}()
		log.Info("已启用真实设备状态轮询", "interval", cfg.devicePollInterval.String())
	}

	httpServer := &http.Server{
		Addr:              cfg.addr,
		Handler:           srv.Router(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Info("接口层已启动", "addr", cfg.addr, "version", version)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("监听失败", "err", err)
			stop()
		}
	}()

	<-ctx.Done()
	log.Info("收到退出信号，正在关闭")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		log.Error("关闭超时", "err", err)
	}
}

type config struct {
	addr                 string
	databaseURL          string
	sessionSecret        string
	sessionTTL           time.Duration
	cookieSecure         bool
	simulatorDelay       time.Duration
	simulatorFailureRate float64
	commandTimeout       time.Duration
	devicePollInterval   time.Duration
	deployEpoch          string
	configTTL            time.Duration
	staticDir            string
	autoMigrate          bool
	autoSeed             bool
	sqlDir               string
}

func loadConfig() config {
	addr := os.Getenv("ADDR")
	if addr == "" {
		if port := os.Getenv("PORT"); port != "" {
			addr = ":" + port
		} else {
			addr = ":8081"
		}
	}
	return config{
		addr:                 addr,
		databaseURL:          env("DATABASE_URL", "postgres://postgres:spike@127.0.0.1:5433/smarthome?sslmode=disable"),
		sessionSecret:        env("SESSION_SECRET", defaultSessionSecret),
		sessionTTL:           12 * time.Hour,
		cookieSecure:         os.Getenv("COOKIE_SECURE") == "true",
		simulatorDelay:       envDuration("SIMULATOR_DELAY", 100*time.Millisecond),
		simulatorFailureRate: envFloat("SIMULATOR_FAILURE_RATE", 0),
		commandTimeout:       envDuration("COMMAND_TIMEOUT", 3*time.Second),
		devicePollInterval:   envDuration("DEVICE_POLL_INTERVAL", 5*time.Second),
		deployEpoch:          env("DEPLOY_EPOCH", env("K_REVISION", "local")),
		configTTL:            envDuration("RUNTIME_CONFIG_TTL", itemstore.DefaultRuntimeConfigTTL),
		staticDir:            os.Getenv("STATIC_DIR"),
		autoMigrate:          os.Getenv("AUTO_MIGRATE") == "true",
		autoSeed:             os.Getenv("AUTO_SEED") != "false",
		sqlDir:               env("SQL_DIR", "sql"),
	}
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envDuration(key string, fallback time.Duration) time.Duration {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err != nil || parsed < 0 {
		return fallback
	}
	return parsed
}

func envFloat(key string, fallback float64) float64 {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseFloat(value, 64)
	if err != nil || parsed < 0 || parsed > 1 {
		return fallback
	}
	return parsed
}
