package server

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
)

// API 响应 gzip 协商压缩。
//
// 与静态资源（staticAssets，预压缩后常驻内存）不同，API 响应是每次现算的
// 短期对象：压缩结果不值得缓存，只需在写出的瞬间压一遍。收益最大的就是
// JSON 列表接口——/api/v1/nodes?page_size=100 单页 ~930KB，节点定义里带着
// 整份 code/flowx.json 文本，gzip 后通常只剩 10%~15%。
//
// 只对「一次性」响应生效：
//   - 只处理 /api/ 前缀（静态资源有自己的预压缩路径，不能重复压缩）；
//   - 跳过 SSE 与文件下载路径（/stream、/events、/download）：这类响应必须
//     逐帧下发，任何缓冲都会让前端看不到实时日志；
//   - Content-Type 必须是可压缩的文本类，且显式排除 text/event-stream；
//   - 一旦处理器在压不压还没定之前调用了 Flush（典型的流式写法），直接放弃
//     压缩走透传，保证「先写后 flush」的响应不会被憋在缓冲区里。
const apiGzipMinSize = 1024

// gzipMiddleware 挂载在路由根上：非 /api/ 请求（静态资源）直接放行，
// 静态侧继续使用 staticAssets 的预压缩结果。
func gzipMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !acceptsGzip(c.Request.Header.Get("Accept-Encoding")) || !gzipEligiblePath(c.Request.URL.Path) {
			c.Next()
			return
		}

		original := c.Writer
		gw := &gzipResponseWriter{ResponseWriter: original, status: http.StatusOK}
		c.Writer = gw
		defer func() {
			gw.finish()
			c.Writer = original
		}()

		c.Next()
	}
}

// gzipEligiblePath 判断请求路径是否进入压缩流程（只做粗筛，精细判定在写响应时）。
func gzipEligiblePath(path string) bool {
	if !strings.HasPrefix(path, "/api/") {
		return false
	}
	return !isStreamingPath(path)
}

// isStreamingPath 识别必须逐帧下发的端点：SSE 事件流与文件下载。
// 这类端点即便 Content-Type 看似可压缩也不能缓冲，直接排除。
func isStreamingPath(path string) bool {
	switch {
	case path == "/api/v1/events":
		return true
	case strings.HasSuffix(path, "/stream"):
		return true
	case strings.HasSuffix(path, "/events"):
		return true
	case strings.HasSuffix(path, "/download"):
		return true
	}
	return false
}

// gzipResponseWriter 是延迟决策的响应写入器：
//
// 写入的头 apiGzipMinSize 字节先攒在缓冲区里。超过阈值且 Content-Type 可压缩
// 时才切换到 gzip 流（此时才写响应头），否则在收尾时原样透传。这样小响应
// （错误信息、单条记录）不会白白多出 gzip 头与解压开销，而大响应依旧是流式
// 压缩——缓冲区上限就是阈值，不存在无界内存。
type gzipResponseWriter struct {
	gin.ResponseWriter

	status  int
	buf     bytes.Buffer
	started bool // 已写响应头（透传或压缩）
	gzipped bool // 已切换到 gzip 流
	gz      *gzip.Writer
}

var _ gin.ResponseWriter = (*gzipResponseWriter)(nil)

// WriteHeader 只记录状态码，具体下发时机由缓冲区决定。
func (w *gzipResponseWriter) WriteHeader(code int) {
	if code <= 0 || w.started {
		return
	}
	w.status = code
	// 保持 gin 侧的 status 记账一致（gin 的 WriteHeader 不写底层，仅记录）
	w.ResponseWriter.WriteHeader(code)
}

func (w *gzipResponseWriter) WriteHeaderNow() {
	// 决策未定时不做任何事：响应头必须等到「压/不压」确定后再发，
	// 否则会出现 Content-Encoding 与真实编码体不一致。
	if w.started {
		w.ResponseWriter.WriteHeaderNow()
	}
}

func (w *gzipResponseWriter) Write(p []byte) (int, error) {
	if w.gzipped {
		return w.gz.Write(p)
	}
	if w.started {
		return w.ResponseWriter.Write(p)
	}

	// 决策未定：先攒着，攒过阈值就切 gzip（内容类型不合适的提前透传）
	if !w.compressible() {
		w.passthrough()
		return w.ResponseWriter.Write(p)
	}
	// 可压缩的响应无论本次是否真压，都要声明 Vary（缓存不能把两种表示混用）
	appendVaryAcceptEncoding(w.Header())
	w.buf.Write(p)
	if w.buf.Len() > apiGzipMinSize {
		if err := w.startGzip(); err != nil {
			// gzip 初始化失败：降级透传（缓冲里已包含本次数据，不能再写一遍）
			w.passthrough()
		}
	}
	return len(p), nil
}

func (w *gzipResponseWriter) WriteString(s string) (int, error) {
	return w.Write([]byte(s))
}

// Flush 是流式响应的分水岭：一旦处理器要求 flush，说明它在边写边推，
// 此时必须立刻透传（含已缓冲的部分），不能再等体积阈值。
func (w *gzipResponseWriter) Flush() {
	if w.gzipped {
		_ = w.gz.Flush()
		w.ResponseWriter.Flush()
		return
	}
	if !w.started {
		w.passthrough()
	}
	w.ResponseWriter.Flush()
}

func (w *gzipResponseWriter) Status() int {
	if w.started {
		return w.ResponseWriter.Status()
	}
	return w.status
}

func (w *gzipResponseWriter) Size() int { return w.ResponseWriter.Size() }

func (w *gzipResponseWriter) Written() bool {
	return w.started || w.ResponseWriter.Written()
}

func (w *gzipResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if w.gzipped {
		_ = w.gz.Close()
	}
	if !w.started {
		w.passthrough()
	}
	return w.ResponseWriter.Hijack()
}

func (w *gzipResponseWriter) CloseNotify() <-chan bool { return w.ResponseWriter.CloseNotify() }

func (w *gzipResponseWriter) Pusher() http.Pusher { return w.ResponseWriter.Pusher() }

// compressible 判断当前响应是否值得压缩：状态码要带体、Content-Type 是文本类、
// 且没有其它组件已经压过（避免双重编码）。
func (w *gzipResponseWriter) compressible() bool {
	switch {
	case w.status < 200, w.status == http.StatusNoContent, w.status == http.StatusNotModified:
		return false
	}
	h := w.Header()
	if h.Get("Content-Encoding") != "" {
		return false
	}
	ct := h.Get("Content-Type")
	if isEventStream(ct) {
		return false
	}
	if !compressibleContentType(ct) {
		return false
	}
	// 声明体长但本来就小：直接透传，省一次压缩
	if cl := h.Get("Content-Length"); cl != "" {
		if n, err := strconv.Atoi(cl); err == nil && n <= apiGzipMinSize {
			return false
		}
	}
	return true
}

// isEventStream 显式排除 SSE：text/event-stream 落进 text/* 前缀判定里会被
// 误认为可压缩，但流式响应一旦压缩+缓冲就失去实时性。
func isEventStream(contentType string) bool {
	mediaType := contentType
	if idx := strings.IndexByte(mediaType, ';'); idx >= 0 {
		mediaType = mediaType[:idx]
	}
	return strings.EqualFold(strings.TrimSpace(mediaType), "text/event-stream")
}

// passthrough 立即把已缓冲的内容按原样发出（不再压缩）。
func (w *gzipResponseWriter) passthrough() {
	h := w.Header()
	h.Del("Content-Encoding")
	w.started = true
	w.ResponseWriter.WriteHeader(w.status)
	// gin 的 WriteHeader 只记账，真正下发在这里（后续 Write 也能保证顺序）
	w.ResponseWriter.WriteHeaderNow()
	if w.buf.Len() > 0 {
		_, _ = w.ResponseWriter.Write(w.buf.Bytes())
		w.buf.Reset()
	}
}

// startGzip 切换到 gzip 流：设置协商头、丢弃原始 Content-Length，
// 然后把缓冲区里的内容压进流里。
func (w *gzipResponseWriter) startGzip() error {
	zw, err := gzip.NewWriterLevel(w.ResponseWriter, gzip.DefaultCompression)
	if err != nil {
		return err
	}
	h := w.Header()
	appendVaryAcceptEncoding(h)
	h.Set("Content-Encoding", "gzip")
	// 压缩后长度与原始长度不同（且是流式写出的），必须删掉上游声明的长度
	h.Del("Content-Length")
	w.started = true
	w.gzipped = true
	w.gz = zw
	w.ResponseWriter.WriteHeader(w.status)
	if w.buf.Len() > 0 {
		if _, err := zw.Write(w.buf.Bytes()); err != nil {
			return err
		}
		w.buf.Reset()
	}
	return nil
}

// finish 收尾：缓冲未达阈值（或处理器什么都没写）时按原样发出，
// 已开 gzip 流则关闭它（写入 gzip 尾部的 CRC/长度）。
func (w *gzipResponseWriter) finish() {
	if w.gzipped {
		_ = w.gz.Close()
		return
	}
	if w.started {
		return
	}
	if w.buf.Len() == 0 && !w.ResponseWriter.Written() && w.status == http.StatusOK {
		// 处理器既没写头也没写体：交给 gin 的默认行为（隐式 200 + 空体）
		return
	}
	w.passthrough()
}

// appendVaryAcceptEncoding 追加 Vary，保留已有维度（幂等）。
func appendVaryAcceptEncoding(h http.Header) {
	for _, existing := range h.Values("Vary") {
		for _, part := range strings.Split(existing, ",") {
			if strings.EqualFold(strings.TrimSpace(part), "Accept-Encoding") {
				return
			}
		}
	}
	h.Add("Vary", "Accept-Encoding")
}
