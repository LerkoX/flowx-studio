package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/LerkoX/flowx-studio/internal/assets"
	"github.com/LerkoX/flowx-studio/internal/cli"
	"github.com/LerkoX/flowx-studio/internal/config"
	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/handler"
	"github.com/LerkoX/flowx-studio/internal/runtime"
	"github.com/LerkoX/flowx-studio/internal/server"
	"github.com/LerkoX/flowx-studio/internal/service"
	"github.com/LerkoX/flowx-studio/internal/singleton"
	"github.com/spf13/cobra"
)

// 构建信息，由 -ldflags "-X main.version=..." 注入
var (
	version   = "dev"
	commit    = "unknown"
	buildDate = "unknown"
)

type appServices struct {
	database      *db.DB
	bus           *event.Bus
	rt            *runtime.Adapter
	nodeSvc       *service.NodeService
	nodeImportSvc *service.NodeImportService
	workflowSvc   *service.WorkflowService
	auditSvc      *service.AuditService
	backupSvc     *service.BackupService
	executorSvc   *service.ExecutorService
	sysCfgSvc     *service.SystemConfigService
	assetStore    *assets.Store
	mediaStore    *service.MediaStore
}

func main() {
	rootCmd := &cobra.Command{
		Use:   "flowx-studio",
		Short: "FlowX Studio - FlowX runtime viewer with CLI client",
		// 业务错误不刷 usage、不重复打印，由 main 统一输出到 stderr
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	// 用法错误（flag 解析失败）退出码 2，并打印该命令的用法
	rootCmd.SetFlagErrorFunc(func(cmd *cobra.Command, err error) error {
		fmt.Fprintf(os.Stderr, "Error: %v\n\n%s\n", err, cmd.UsageString())
		return &usageError{err: err}
	})
	// 全局 flag：客户端子命令通过 --server / FLOWX_STUDIO_SERVER_URL 定位 server；
	// --json 输出机器可读结果；--schema 输出命令参数 JSON Schema 后退出。
	rootCmd.PersistentFlags().StringVar(&cli.ServerURL, "server", "", "HTTP server address (env: FLOWX_STUDIO_SERVER_URL, default http://127.0.0.1:8080)")
	rootCmd.PersistentFlags().BoolVar(&cli.JSONOutput, "json", false, "output result as JSON")
	rootCmd.PersistentFlags().BoolVar(&cli.ShowSchema, "schema", false, "print JSON Schema of this command's parameters and exit")

	serverCmd := &cobra.Command{
		Use:   "server",
		Short: "Start the HTTP server",
		RunE:  runServer,
	}
	serverCmd.Flags().Int("port", 8080, "HTTP server port")
	serverCmd.Flags().String("host", "0.0.0.0", "HTTP server host")
	serverCmd.Flags().Bool("no-open", false, "do not open browser on start")
	// 隐藏 flag：标识 daemon 子进程（由 server start 内部使用）
	serverCmd.Flags().Bool("daemon-child", false, "mark the process as a daemon child (internal use)")
	_ = serverCmd.Flags().MarkHidden("daemon-child")
	// daemon 管理子命令
	serverCmd.AddCommand(cli.NewServerStartCmd())
	serverCmd.AddCommand(cli.NewServerStopCmd())
	serverCmd.AddCommand(cli.NewServerStatusCmd())
	rootCmd.AddCommand(serverCmd)

	versionCmd := &cobra.Command{
		Use:   "version",
		Short: "Print version information",
		Run: func(cmd *cobra.Command, args []string) {
			fmt.Printf("flowx-studio %s (commit: %s, built: %s)\n", version, commit, buildDate)
		},
	}
	rootCmd.AddCommand(versionCmd)

	// 客户端子命令（HTTP client，实现见 internal/cli）
	rootCmd.AddCommand(cli.NewWorkflowCmd())   // workflow list/create/update/delete/run
	rootCmd.AddCommand(cli.NewNodeCmd())       // node list/create/delete/import/mock
	rootCmd.AddCommand(cli.NewAuditCmd())      // audit list（审计日志查询）
	rootCmd.AddCommand(cli.NewBackupCmd())     // backup create/list/download/restore
	rootCmd.AddCommand(cli.NewExecutorCmd())   // executor list/create/update/delete/set-default
	rootCmd.AddCommand(cli.NewExecutionCmd())  // execution list/get/nodes/logs/continue
	rootCmd.AddCommand(cli.NewCheckpointCmd()) // checkpoint list/delete（推理服务端存档）
	rootCmd.AddCommand(cli.NewYAMLCmd())       // yaml graph/nodes/get/add-node/add-edge/remove-edge（本地结构化编辑）

	if err := rootCmd.Execute(); err != nil {
		var uerr *usageError
		if errors.As(err, &uerr) {
			os.Exit(2)
		}
		// watch 等长任务用专用退出码表达结论（0 成功/2 失败/3 超时/4 卡死），
		// 且结论已打印在 stdout，这里不再重复打印 "Error: ..."
		var ece *cli.ExitCodeError
		if errors.As(err, &ece) {
			if ece.Msg != "" {
				fmt.Fprintf(os.Stderr, "%s\n", ece.Msg)
			}
			os.Exit(ece.Code)
		}
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	}
}

// usageError 包装 flag 解析错误，用于区分退出码 2。
type usageError struct{ err error }

func (e *usageError) Error() string { return e.err.Error() }
func (e *usageError) Unwrap() error { return e.err }

func newAppServices(cfg *config.Config) (*appServices, func(), error) {
	database, err := db.New(cfg.Data.DBPath)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to open database: %w", err)
	}

	bus := event.NewBus()
	rt := runtime.NewAdapter()
	assetStore := assets.NewStore(cfg.Data.Dir)
	nodeSvc := service.NewNodeService(database, bus)
	nodeSvc.SetAssetStore(assetStore)
	sysCfgSvc := service.NewSystemConfigService(database)
	nodeSvc.SetSystemConfig(sysCfgSvc)
	// P4：清理无引用的资产目录（删除节点遗留/版本变更/崩溃残留的临时目录）
	if removed, err := nodeSvc.GCAssets(); err != nil {
		log.Printf("asset GC failed: %v", err)
	} else if len(removed) > 0 {
		log.Printf("asset GC removed %d orphan dirs: %s", len(removed), strings.Join(removed, ", "))
	}
	nodeImportSvc := service.NewNodeImportService(nodeSvc)
	workflowSvc := service.NewWorkflowService(database, rt, bus, nodeSvc)
	workflowSvc.SetSystemConfig(sysCfgSvc)
	// 媒体产物物化缓存（路线 A）：节点 marker 声明的第三方媒体来源落盘，
	// 统一经 /api/v1/media/file 出口供给；缓存根目录追加进 media 白名单
	mediaStore := service.NewMediaStore(filepath.Join(cfg.Data.Dir, "media-cache"))
	if mediaStore != nil {
		workflowSvc.SetMediaStore(mediaStore)
		cfg.Media.Roots = append(cfg.Media.Roots, mediaStore.Root())
	}
	auditSvc := service.NewAuditService(database)
	nodeSvc.SetAudit(auditSvc)
	workflowSvc.SetAudit(auditSvc)
	executorSvc := service.NewExecutorService(database, bus)
	executorSvc.SetAudit(auditSvc)
	// Windows 上给 local 执行器补默认 shell=pwsh：节点包物化出的脚本方言必须
	// 匹配真正解释它的 shell（cmd /C 认不了 bash 的 $(...)）。只补未配置的，
	// 不覆盖用户显式设置。
	if err := executorSvc.EnsureLocalShell(); err != nil {
		fmt.Fprintf(os.Stderr, "warn: failed to set windows default shell for local executor: %v\n", err)
	}
	workflowSvc.SetExecutors(executorSvc)
	backupSvc := service.NewBackupService(database, cfg.Data.Dir, cfg.Data.DBPath)

	cleanup := func() {
		rt.Stop()
		database.Close()
	}

	return &appServices{
		database:      database,
		bus:           bus,
		rt:            rt,
		nodeSvc:       nodeSvc,
		nodeImportSvc: nodeImportSvc,
		workflowSvc:   workflowSvc,
		auditSvc:      auditSvc,
		backupSvc:     backupSvc,
		executorSvc:   executorSvc,
		sysCfgSvc:     sysCfgSvc,
		assetStore:    assetStore,
		mediaStore:    mediaStore,
	}, cleanup, nil
}

func runServer(cmd *cobra.Command, args []string) error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("failed to load config: %w", err)
	}

	if cmd.Flags().Changed("port") {
		cfg.Server.Port, _ = cmd.Flags().GetInt("port")
	}
	if cmd.Flags().Changed("host") {
		cfg.Server.Host, _ = cmd.Flags().GetString("host")
	}
	if noOpen, _ := cmd.Flags().GetBool("no-open"); noOpen {
		cfg.Server.NoOpen = true
	}

	if err := os.MkdirAll(cfg.Data.Dir, 0755); err != nil {
		return fmt.Errorf("failed to create data directory: %w", err)
	}

	// 单例锁：保证同一时刻只有一个 HTTP server 进程
	lock := singleton.New(filepath.Join(cfg.Data.Dir, "flowx-studio.pid"), "server")
	if err := lock.Acquire(); err != nil {
		return fmt.Errorf("failed to acquire singleton lock: %w", err)
	}
	defer lock.Release()

	// 记录实际监听地址，供 server status/stop 探测（进程可能以非默认端口启动）
	statePath := filepath.Join(cfg.Data.Dir, "server.json")
	state, _ := json.Marshal(map[string]interface{}{
		"pid": os.Getpid(), "host": cfg.Server.Host, "port": cfg.Server.Port,
	})
	_ = os.WriteFile(statePath, state, 0644)
	defer os.Remove(statePath)

	// 执行器可达的 server 地址（资产拉取 / 预览回调共用），整个进程只推导一次
	svcs, cleanup, err := newAppServices(cfg)
	if err != nil {
		return err
	}
	defer cleanup()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	svcs.workflowSvc.StartEventBridge(ctx)

	// 媒体产物缓存清理：启动即扫一遍 + 每小时一次（TTL 72h / LRU 5GB）
	if svcs.mediaStore != nil {
		svcs.mediaStore.Cleanup()
		go func() {
			ticker := time.NewTicker(time.Hour)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					svcs.mediaStore.Cleanup()
				}
			}
		}()
	}

	// 按保留天数自动清理历史日志：执行日志读系统配置 log_retention_days（设置页可改），
	// 审计日志读配置文件 retention.audit_days；0 表示不清理
	service.NewCleanupService(svcs.database, svcs.sysCfgSvc, cfg.Retention.AuditDays).Start(ctx)

	// 启动时自动备份（backup.on_startup，backup.keep 控制保留个数）
	if cfg.Backup.OnStartup {
		svcs.backupSvc.AutoOnStartup(cfg.Backup.Keep)
	}

	// 本地 token 认证：CLI 与 Web UI 均需提供；可用 FLOWX_STUDIO_SERVER_AUTH_TOKEN 覆盖
	token, err := server.LoadOrCreateToken(cfg.Data.Dir, os.Getenv("FLOWX_STUDIO_SERVER_AUTH_TOKEN"))
	if err != nil {
		return fmt.Errorf("failed to init auth token: %w", err)
	}

	srv := server.New()
	srv.SetPort(cfg.Server.Port)
	srv.SetHost(cfg.Server.Host)
	srv.SetAuthToken(token)

	api := srv.Router().Group("/api/v1")
	api.Use(server.AuthMiddleware(token))
	// 分档限流：普通接口/写操作 100 请求/分钟；重负载只读（媒体文件、节点 widget
	// bundle、service-proxy）走 1200/分钟——一次画布加载就是 41 个请求，同档会把
	// 正在加载的图片打成 429（画布表现为预览随机缺失，见 IsHeavyReadPath 注释）
	api.Use(server.RateLimitMiddlewareTiered(server.RateLimitOptions{
		Strict:     server.RateLimitTier{PerMinute: 100, Burst: 50},
		Loose:      server.RateLimitTier{PerMinute: 1200, Burst: 400},
		LooseMatch: server.IsHeavyReadPath,
	}))

	// 健康检查免认证（监控探针 / server status 探测用），不含敏感数据
	handler.NewHealthHandler(svcs.database, cfg.Data.DBPath, version).RegisterRoutes(srv.Router())
	configHandler := handler.NewConfigHandler(svcs.sysCfgSvc)
	configHandler.SetAudit(svcs.auditSvc)
	configHandler.RegisterRoutes(api)
	handler.NewWorkflowHandler(svcs.workflowSvc).RegisterRoutes(api)
	handler.NewNodeHandler(svcs.nodeSvc).RegisterRoutes(api)
	handler.NewEventHandler(svcs.bus).RegisterRoutes(api)
	handler.NewAuditHandler(svcs.auditSvc).RegisterRoutes(api)
	handler.NewBackupHandler(svcs.backupSvc).RegisterRoutes(api)
	handler.NewExecutorHandler(svcs.executorSvc).RegisterRoutes(api)
	// 本地多媒体文件服务（白名单目录，供画布 widget 直接播放，替代 base64 内嵌）；
	// 上传不限扩展名/大小，落点由 config.yaml 的 media.upload_dir 决定（缺省 ~/flowx-input/uploads）
	handler.NewMediaHandler(cfg.Media.Roots, cfg.Media.UploadDir, filepath.Join(cfg.Data.Dir, "thumb-cache")).RegisterRoutes(api)

	srv.RegisterStatic()

	go func() {
		addr := fmt.Sprintf("%s:%d", cfg.Server.Host, cfg.Server.Port)
		log.Printf("HTTP server listening on http://%s", addr)
		if err := srv.Start(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("HTTP server error: %v", err)
		}
		stop()
	}()

	// 自动打开浏览器：server 就绪后延迟 500ms，可通过 --no-open /
	// FLOWX_STUDIO_SERVER_NO_OPEN=true / 配置文件 server.no_open 禁用
	if cfg.Server.AutoOpenBrowser && !cfg.Server.NoOpen {
		go func() {
			time.Sleep(500 * time.Millisecond)
			host := cfg.Server.Host
			if host == "0.0.0.0" || host == "::" {
				host = "localhost"
			}
			url := fmt.Sprintf("http://%s:%d", host, cfg.Server.Port)
			if err := server.OpenBrowser(url); err != nil {
				log.Printf("failed to open browser: %v", err)
			}
		}()
	}

	<-ctx.Done()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Printf("HTTP server shutdown error: %v", err)
	}
	return nil
}
