package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

//go:embed all:web/dist
var webDist embed.FS

// 静态资源缓存与压缩策略
const (
	// 内容哈希产物（/assets/*）：文件名里的 hash 即内容指纹，可以永久缓存
	immutableCacheControl = "public, max-age=31536000, immutable"
	// 入口文档（index.html 及 SPA fallback）：必须每次校验，否则版本切换不生效。
	// 只发 no-cache（允许 304 复用），不发 no-store——后者会让 ETag/Last-Modified
	// 校验失去意义，等于每次全量重下。
	revalidateCacheControl = "no-cache"

	// 小于该体积的文件不压缩：gzip 头（约 20 字节）与 CPU 都不划算
	gzipMinSize = 512
	// 预压缩结果的常驻内存上限（dist 全量 gzip 后约 6MB，留足余量）
	gzipCacheLimit = 64 << 20
)

// staticAssets 服务内嵌前端产物：缓存头分档 + 按 Accept-Encoding 协商 gzip。
// 压缩结果整体缓存（每个文件只压一次），内存占用由 gzipCacheLimit 兜底。
type staticAssets struct {
	fsys fs.FS

	mu      sync.Mutex
	gzipped map[string][]byte
	gzBytes int
	etags   map[string]string
}

func newStaticAssets(fsys fs.FS) *staticAssets {
	return &staticAssets{
		fsys:    fsys,
		gzipped: make(map[string][]byte),
		etags:   make(map[string]string),
	}
}

// serve 输出单个静态文件：内容哈希产物（assets/）永久缓存，其余（入口文档等）
// 走 no-cache 重校验；命中 Accept-Encoding 时下发预压缩的 gzip 变体。
// 返回 false 表示文件读不出来（调用方回退 SPA fallback 或 404）。
func (s *staticAssets) serve(c *gin.Context, name string) bool {
	data, err := fs.ReadFile(s.fsys, name)
	if err != nil {
		return false
	}

	contentType := contentTypeOf(name)
	// 所有静态资源都可能因 Accept-Encoding 而变体，缓存必须带上 Vary
	c.Header("Vary", "Accept-Encoding")
	c.Header("Content-Type", contentType)
	if isImmutableAsset(name) {
		c.Header("Cache-Control", immutableCacheControl)
	} else {
		c.Header("Cache-Control", revalidateCacheControl)
	}

	etag := s.etagOf(name, data)
	if s.compressionWanted(c.Request, contentType, len(data)) {
		if body, err := s.gzipOf(name, data); err == nil {
			// 压缩变体必须用独立的 ETag 强校验值，否则缓存会把两种表示混为一谈。
			// 这里不走 http.ServeContent：它一旦看到 Content-Encoding 就不写
			// Content-Length（退化成 chunked），下载无进度也不便计量。
			c.Header("Content-Encoding", "gzip")
			c.Header("ETag", quoteETag(etag+"-gzip"))
			if etagMatches(c.Request.Header.Get("If-None-Match"), quoteETag(etag+"-gzip")) {
				c.Status(http.StatusNotModified)
				return true
			}
			c.Header("Content-Length", strconv.Itoa(len(body)))
			c.Status(http.StatusOK)
			if c.Request.Method != http.MethodHead {
				_, _ = c.Writer.Write(body)
			}
			return true
		}
	}

	c.Header("ETag", quoteETag(etag))
	http.ServeContent(c.Writer, c.Request, name, time.Time{}, bytes.NewReader(data))
	return true
}

// gzipOf 返回文件内容的 gzip 表示，首次压缩后常驻内存。
func (s *staticAssets) gzipOf(name string, raw []byte) ([]byte, error) {
	s.mu.Lock()
	if cached, ok := s.gzipped[name]; ok {
		s.mu.Unlock()
		return cached, nil
	}
	s.mu.Unlock()

	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.DefaultCompression)
	if err != nil {
		return nil, err
	}
	if _, err := zw.Write(raw); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	compressed := buf.Bytes()

	s.mu.Lock()
	// 允许并发请求重复压缩同一文件（结果一致），只在预算内入缓存
	if _, ok := s.gzipped[name]; !ok && s.gzBytes+len(compressed) <= gzipCacheLimit {
		s.gzipped[name] = compressed
		s.gzBytes += len(compressed)
	}
	s.mu.Unlock()
	return compressed, nil
}

// etagOf 计算（并缓存）内容强校验值。内嵌 FS 的 ModTime 恒为零，
// 不能用时间戳做校验，必须用内容哈希——否则重建同名文件后浏览器会一直拿 304。
func (s *staticAssets) etagOf(name string, data []byte) string {
	s.mu.Lock()
	if tag, ok := s.etags[name]; ok {
		s.mu.Unlock()
		return tag
	}
	s.mu.Unlock()

	sum := sha256.Sum256(data)
	tag := hex.EncodeToString(sum[:8])

	s.mu.Lock()
	s.etags[name] = tag
	s.mu.Unlock()
	return tag
}

func quoteETag(tag string) string { return `"` + tag + `"` }

// etagMatches 按 RFC 9110 的 If-None-Match 语义比较（支持 "*" 与 W/ 弱标记）。
func etagMatches(header, etag string) bool {
	if header == "" {
		return false
	}
	trimmed := strings.TrimSpace(header)
	if trimmed == "*" {
		return true
	}
	want := strings.TrimPrefix(etag, "W/")
	for _, part := range strings.Split(trimmed, ",") {
		candidate := strings.TrimPrefix(strings.TrimSpace(part), "W/")
		if candidate == want {
			return true
		}
	}
	return false
}

// isImmutableAsset 判断是否为内容哈希命名的构建产物（可永久缓存）。
func isImmutableAsset(name string) bool {
	return strings.HasPrefix(name, "assets/")
}

// contentTypeOf 按扩展名推断 Content-Type，未知类型回退二进制流。
func contentTypeOf(name string) string {
	if ct := mime.TypeByExtension(path.Ext(name)); ct != "" {
		return ct
	}
	switch path.Ext(name) {
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".html":
		return "text/html; charset=utf-8"
	case ".json", ".map":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".ico":
		return "image/x-icon"
	}
	return "application/octet-stream"
}

// compressibleContentType 判断类型是否值得压缩（文本类性价比最高）。
func compressibleContentType(ct string) bool {
	mediaType := ct
	if idx := strings.IndexByte(mediaType, ';'); idx >= 0 {
		mediaType = mediaType[:idx]
	}
	mediaType = strings.TrimSpace(strings.ToLower(mediaType))
	if strings.HasPrefix(mediaType, "text/") {
		return true
	}
	switch mediaType {
	case "application/javascript", "application/json", "application/manifest+json",
		"application/xml", "application/xhtml+xml", "image/svg+xml",
		"application/wasm":
		return true
	}
	return false
}

func (s *staticAssets) compressionWanted(r *http.Request, contentType string, size int) bool {
	if size < gzipMinSize || !compressibleContentType(contentType) {
		return false
	}
	return acceptsGzip(r.Header.Get("Accept-Encoding"))
}

// acceptsGzip 解析 Accept-Encoding，识别 q=0 的显式拒绝与 "*" 通配。
func acceptsGzip(header string) bool {
	if header == "" {
		return false
	}
	wildcard := false
	for _, part := range strings.Split(header, ",") {
		fields := strings.Split(part, ";")
		enc := strings.ToLower(strings.TrimSpace(fields[0]))
		q := 1.0
		for _, param := range fields[1:] {
			param = strings.TrimSpace(param)
			if !strings.HasPrefix(param, "q=") {
				continue
			}
			if v, err := strconv.ParseFloat(strings.TrimSpace(param[2:]), 64); err == nil {
				q = v
			}
		}
		switch enc {
		case "gzip", "x-gzip":
			return q > 0
		case "*":
			wildcard = q > 0
		}
	}
	return wildcard
}

// Server HTTP 服务器
type Server struct {
	router     *gin.Engine
	httpServer *http.Server
	port       int
	host       string
	authToken  string
}

// New 创建服务器
func New() *Server {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(gin.Recovery())
	r.Use(corsMiddleware())
	// API 响应 gzip 协商压缩（只作用于 /api/ 的一次性文本响应，
	// 静态资源走 staticAssets 自己的预压缩路径）
	r.Use(gzipMiddleware())

	return &Server{
		router: r,
		port:   8080,
		host:   "0.0.0.0",
	}
}

// SetPort 设置端口
func (s *Server) SetPort(port int) {
	s.port = port
}

// SetHost 设置监听地址
func (s *Server) SetHost(host string) {
	s.host = host
}

// SetAuthToken 设置认证 token（空字符串表示关闭认证）
func (s *Server) SetAuthToken(token string) {
	s.authToken = token
}

// Router 获取 gin 引擎
func (s *Server) Router() *gin.Engine {
	return s.router
}

// RegisterStatic 注册静态资源
func (s *Server) RegisterStatic() {
	distFS, err := fs.Sub(webDist, "web/dist")
	if err != nil {
		panic(fmt.Sprintf("failed to create sub fs: %v", err))
	}

	assets := newStaticAssets(distFS)

	s.router.NoRoute(func(c *gin.Context) {
		path := c.Request.URL.Path
		// API 请求不处理
		if strings.HasPrefix(path, "/api/") {
			c.JSON(404, gin.H{"code": 404, "message": "not found"})
			return
		}
		cleanPath := strings.TrimPrefix(path, "/")
		if cleanPath == "" {
			cleanPath = "index.html"
		}
		// 命中真实文件时直出（/assets/* 带内容哈希 → 永久缓存 + gzip）
		if info, statErr := fs.Stat(distFS, cleanPath); statErr == nil && !info.IsDir() && cleanPath != "index.html" {
			if assets.serve(c, cleanPath) {
				return
			}
		}
		// 文件不存在（或就是 index.html）时返回 index.html（SPA fallback）。
		// 注意：不能改写 URL.Path 后交给 http.FileServer——它会把
		// "/index.html" 301 重定向到 "/"，导致浏览器刷新 /canvas 等
		// 前端路由时被跳回列表页。此处直接输出文件内容。
		//
		// 返回 SPA 页面时种下认证 cookie，Web UI 后续 API 请求自动携带
		SetAuthCookie(c, s.authToken)
		if !assets.serve(c, "index.html") {
			c.Status(http.StatusNotFound)
		}
	})
}

// Start 启动服务器
func (s *Server) Start() error {
	addr := fmt.Sprintf("%s:%d", s.host, s.port)
	s.httpServer = &http.Server{
		Addr:    addr,
		Handler: s.router,
	}
	return s.httpServer.ListenAndServe()
}

// Shutdown 优雅关闭
func (s *Server) Shutdown(ctx context.Context) error {
	if s.httpServer == nil {
		return nil
	}
	return s.httpServer.Shutdown(ctx)
}

func corsMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		origin := c.Request.Header.Get("Origin")
		if origin == "" || strings.HasPrefix(origin, "http://localhost") || strings.HasPrefix(origin, "http://127.0.0.1") {
			c.Writer.Header().Set("Access-Control-Allow-Origin", origin)
		}
		c.Writer.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		c.Writer.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		c.Writer.Header().Set("Access-Control-Allow-Credentials", "true")

		if c.Request.Method == "OPTIONS" {
			c.AbortWithStatus(204)
			return
		}

		c.Next()
	}
}
