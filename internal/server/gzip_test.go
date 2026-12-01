package server

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// 大 JSON 响应（超过阈值）在客户端声明 gzip 时必须压缩，且能解回原文。
func TestGzipMiddlewareCompressesLargeJSON(t *testing.T) {
	payload := strings.Repeat("节点定义", 2000) // ~16KB UTF-8
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/nodes", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"code": 200, "data": payload})
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)
	resp := w.Result()
	defer resp.Body.Close()

	if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}
	if !strings.Contains(resp.Header.Get("Vary"), "Accept-Encoding") {
		t.Fatalf("Vary = %q, want contains Accept-Encoding", resp.Header.Get("Vary"))
	}
	if cl := resp.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("压缩响应不应带原始 Content-Length，得到 %q", cl)
	}

	zr, err := gzip.NewReader(resp.Body)
	if err != nil {
		t.Fatalf("响应体不是合法 gzip: %v", err)
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("解压失败: %v", err)
	}
	var decoded struct {
		Code int    `json:"code"`
		Data string `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("解压后不是合法 JSON: %v", err)
	}
	if decoded.Code != 200 || decoded.Data != payload {
		t.Fatalf("解压内容不匹配（len=%d）", len(decoded.Data))
	}
	if compressed := w.Body.Len(); compressed >= len(raw) {
		t.Fatalf("压缩后 %d 字节不小于原始 %d 字节", compressed, len(raw))
	}
}

// 小于阈值的小响应不压缩（省掉 gzip 头与解压开销），但仍需声明 Vary。
func TestGzipMiddlewareSkipsSmallJSON(t *testing.T) {
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/ping", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"code": 200, "message": "success"})
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/ping", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)

	if got := w.Result().Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("小响应不应压缩，Content-Encoding = %q", got)
	}
	if !strings.Contains(w.Result().Header.Get("Vary"), "Accept-Encoding") {
		t.Fatalf("Vary = %q, want contains Accept-Encoding", w.Result().Header.Get("Vary"))
	}
	if !strings.Contains(w.Body.String(), `"success"`) {
		t.Fatalf("小响应被破坏: %q", w.Body.String())
	}
}

// 客户端不支持 gzip（未声明 / 只声明 br / q=0）时一律不压缩。
func TestGzipMiddlewareRespectsAcceptEncoding(t *testing.T) {
	big := strings.Repeat("x", 8000)
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/big", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": big})
	})

	cases := []struct {
		name   string
		header string
	}{
		{"missing", ""},
		{"br only", "br"},
		{"gzip q=0", "gzip;q=0, identity"},
		{"identity", "identity"},
	}
	for _, tc := range cases {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/big", nil)
		if tc.header != "" {
			req.Header.Set("Accept-Encoding", tc.header)
		}
		r.ServeHTTP(w, req)
		if got := w.Result().Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("%s: 不应压缩，得到 Content-Encoding=%q", tc.name, got)
		}
		if !strings.Contains(w.Body.String(), big) {
			t.Fatalf("%s: 原文未下发", tc.name)
		}
	}

	// 反向确认：同一路径声明 gzip 时确实压缩
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/big", nil)
	req.Header.Set("Accept-Encoding", "deflate, gzip;q=0.8")
	r.ServeHTTP(w, req)
	if got := w.Result().Header.Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("gzip;q=0.8 应压缩，得到 %q", got)
	}
}

// SSE（text/event-stream）绝不能压缩：Content-Type 排除 + 路径排除双保险。
func TestGzipMiddlewareDoesNotCompressEventStream(t *testing.T) {
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/live", func(c *gin.Context) {
		c.Header("Content-Type", "text/event-stream")
		c.Header("Cache-Control", "no-cache")
		c.Writer.Write([]byte("event: ping\ndata: {}\n\n"))
		c.Writer.Write([]byte(strings.Repeat("a", 4000))) // 即使超过阈值也不能压
		c.Writer.(http.Flusher).Flush()
		c.Writer.Write([]byte("event: tail\ndata: {}\n\n"))
		c.Writer.(http.Flusher).Flush()
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/live", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)

	resp := w.Result()
	if got := resp.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("SSE 不应被压缩，Content-Encoding = %q", got)
	}
	if got := resp.Header.Get("Content-Type"); !strings.HasPrefix(got, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", got)
	}
	body, _ := io.ReadAll(resp.Body)
	if !strings.HasPrefix(string(body), "event: ping") || !strings.HasSuffix(string(body), "\n\n") {
		t.Fatalf("SSE 内容被破坏/截断: %q", string(body))
	}
}

// 流式路径（/stream、/events、/download）即便返回 JSON 也不进压缩流程。
func TestGzipMiddlewareSkipsStreamingPaths(t *testing.T) {
	big := strings.Repeat("x", 8000)
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/executions/:id/stream", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": big})
	})
	r.GET("/api/v1/events", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": big})
	})
	r.GET("/api/v1/backup/x/download", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"data": big})
	})

	for _, path := range []string{
		"/api/v1/executions/7/stream",
		"/api/v1/events",
		"/api/v1/backup/x/download",
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		r.ServeHTTP(w, req)
		if got := w.Result().Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("%s 不应压缩，Content-Encoding = %q", path, got)
		}
		if !strings.Contains(w.Body.String(), big) {
			t.Fatalf("%s 内容被破坏", path)
		}
	}
}

// 处理器在阈值前就 Flush（边写边推）时，必须立刻透传而不是攒着——缓冲流式响应
// 会让前端看不到进度。
func TestGzipMiddlewareFlushBeforeThresholdPassesThrough(t *testing.T) {
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/progress", func(c *gin.Context) {
		c.Header("Content-Type", "application/json")
		c.Writer.Write([]byte(`{"stage":"start"}`))
		c.Writer.(http.Flusher).Flush()
		c.Writer.Write([]byte(`{"stage":"end"}`))
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/progress", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)

	if got := w.Result().Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("flush 后的响应不应压缩，Content-Encoding = %q", got)
	}
	if got := w.Body.String(); got != `{"stage":"start"}{"stage":"end"}` {
		t.Fatalf("body = %q", got)
	}
}

// 静态资源（非 /api/ 路径）不经过 gzip 中间件：staticAssets 自带预压缩，
// 重复压缩会造成 Content-Encoding 折叠 / 白压一遍 CPU。
func TestGzipMiddlewareIgnoresNonAPIPaths(t *testing.T) {
	big := strings.Repeat("y", 8000)
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/assets/app.js", func(c *gin.Context) {
		c.Header("Content-Type", "text/javascript; charset=utf-8")
		c.String(http.StatusOK, big)
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)

	if got := w.Result().Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("非 /api/ 路径不应被压缩，Content-Encoding = %q", got)
	}
	if w.Body.Len() != len(big) {
		t.Fatalf("静态内容长度 = %d, want %d", w.Body.Len(), len(big))
	}
}

// 处理器显式声明了 Content-Length（c.DataFromReader 这类）时，压缩后必须丢弃它，
// 否则客户端会按原始长度截断。
func TestGzipMiddlewareDropsContentLength(t *testing.T) {
	big := []byte(strings.Repeat("z", 4000))
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/blob", func(c *gin.Context) {
		c.DataFromReader(http.StatusOK, int64(len(big)), "application/json", bytes.NewReader(big), nil)
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/blob", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)

	resp := w.Result()
	if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}
	if cl := resp.Header.Get("Content-Length"); cl == "4000" {
		t.Fatalf("压缩后仍带原始 Content-Length=4000")
	} else if cl != "" && cl != strconv.Itoa(w.Body.Len()) {
		t.Fatalf("Content-Length=%s 与压缩体长 %d 不一致", cl, w.Body.Len())
	}
	zr, err := gzip.NewReader(resp.Body)
	if err != nil {
		t.Fatalf("响应体不是合法 gzip: %v", err)
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("解压失败: %v", err)
	}
	if !bytes.Equal(raw, big) {
		t.Fatalf("解压内容长度 = %d, want %d", len(raw), len(big))
	}
}

// 错误响应（非 2xx 的 JSON）同样压缩——404/500 的 body 也可能很大。
func TestGzipMiddlewareCompressesErrorJSON(t *testing.T) {
	msg := strings.Repeat("失败原因", 1000)
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/boom", func(c *gin.Context) {
		c.JSON(http.StatusInternalServerError, gin.H{"code": 500, "message": msg})
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/boom", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)

	resp := w.Result()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}
}

// 不可压缩类型（图片/视频/二进制）保持原样：压缩它们纯亏 CPU。
func TestGzipMiddlewareSkipsBinaryContent(t *testing.T) {
	blob := bytes.Repeat([]byte{0x89, 0x50, 0x4e, 0x47}, 4000)
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/media/file", func(c *gin.Context) {
		c.Data(http.StatusOK, "image/png", blob)
	})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/media/file", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)

	if got := w.Result().Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("二进制内容不应压缩，Content-Encoding = %q", got)
	}
	if !bytes.Equal(w.Body.Bytes(), blob) {
		t.Fatalf("二进制内容被破坏")
	}
}

// 204 / 304 无体响应不能带 Content-Encoding 头。
func TestGzipMiddlewareSkipsBodylessStatus(t *testing.T) {
	r := gin.New()
	r.Use(gzipMiddleware())
	r.GET("/api/v1/nothing", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	r.GET("/api/v1/cached", func(c *gin.Context) {
		c.Header("Content-Type", "application/json")
		c.Status(http.StatusNotModified)
	})

	for _, path := range []string{"/api/v1/nothing", "/api/v1/cached"} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		r.ServeHTTP(w, req)
		if got := w.Result().Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("%s: Content-Encoding = %q, want empty", path, got)
		}
	}
}

func TestIsStreamingPath(t *testing.T) {
	cases := map[string]bool{
		"/api/v1/events":                  true,
		"/api/v1/executions/12/stream":    true,
		"/api/v1/backup/db.tar/download":  true,
		"/api/v1/nodes":                   false,
		"/api/v1/executions/12/nodes":     false,
		"/assets/index-abc.js":            false,
		"/api/v1/executions/12/yaml":      false,
		"/api/v1/nodes/3/ui/ui/entry.mjs": false,
	}
	for path, want := range cases {
		if got := isStreamingPath(path); got != want {
			t.Errorf("isStreamingPath(%q) = %v, want %v", path, got, want)
		}
	}
}
