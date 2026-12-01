package server

import (
	"bytes"
	"compress/gzip"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

// 静态资源下发策略的回归测试：缓存头分档（内容哈希 immutable / index no-cache）、
// gzip 协商与 Vary、ETag 条件请求。构建产物按嵌入 FS 动态枚举，不硬编码文件名。

func newStaticTestServer(t *testing.T) http.Handler {
	t.Helper()
	srv := New()
	srv.RegisterStatic()
	return srv.Router()
}

// firstEmbeddedAsset 取一个体积足够大的 js 产物（确保会走 gzip 分支）。
func firstEmbeddedAsset(t *testing.T) (name string, raw []byte) {
	t.Helper()
	entries, err := fs.ReadDir(webDist, "web/dist/assets")
	if err != nil {
		t.Fatalf("read dist assets: %v", err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".js") {
			continue
		}
		info, err := e.Info()
		if err != nil || info.Size() < 8<<10 {
			continue
		}
		p := "web/dist/assets/" + e.Name()
		data, err := fs.ReadFile(webDist, p)
		if err != nil {
			continue
		}
		return "assets/" + e.Name(), data
	}
	t.Fatal("no js asset found in embedded dist (run `make build` or copy web/dist first)")
	return "", nil
}

func doRequest(t *testing.T, h http.Handler, method, target string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func gunzipAll(t *testing.T, body []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	defer zr.Close()
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("gunzip: %v", err)
	}
	return out
}

// TestStaticAssetImmutableAndGzip 内容哈希产物：永久缓存 + gzip 协商 + Vary。
func TestStaticAssetImmutableAndGzip(t *testing.T) {
	h := newStaticTestServer(t)
	name, raw := firstEmbeddedAsset(t)

	gzResp := doRequest(t, h, http.MethodGet, "/"+name, map[string]string{"Accept-Encoding": "gzip, deflate, br"})
	if gzResp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", gzResp.Code)
	}
	if got := gzResp.Header().Get("Cache-Control"); got != immutableCacheControl {
		t.Fatalf("Cache-Control = %q, want %q", got, immutableCacheControl)
	}
	if got := gzResp.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}
	if got := gzResp.Header().Get("Vary"); !strings.Contains(got, "Accept-Encoding") {
		t.Fatalf("Vary = %q, want to contain Accept-Encoding", got)
	}
	if gzResp.Body.Len() >= len(raw) {
		t.Fatalf("gzip body %d bytes not smaller than raw %d", gzResp.Body.Len(), len(raw))
	}
	if !bytes.Equal(gunzipAll(t, gzResp.Body.Bytes()), raw) {
		t.Fatal("gzip body does not round-trip to the original asset")
	}
	if cl := gzResp.Header().Get("Content-Length"); cl != strconv.Itoa(gzResp.Body.Len()) {
		t.Fatalf("gzip Content-Length = %q, want %d", cl, gzResp.Body.Len())
	}

	// 压缩变体的 ETag 必须能命中 304（且与 identity 的 ETag 不同）
	gzTag := gzResp.Header().Get("ETag")
	if again := doRequest(t, h, http.MethodGet, "/"+name, map[string]string{
		"Accept-Encoding": "gzip",
		"If-None-Match":   gzTag,
	}); again.Code != http.StatusNotModified {
		t.Fatalf("gzip conditional GET status = %d, want 304", again.Code)
	}

	plain := doRequest(t, h, http.MethodGet, "/"+name, nil)
	if got := plain.Header().Get("Content-Encoding"); got != "" {
		t.Fatalf("identity response must not be encoded, got %q", got)
	}
	if !bytes.Equal(plain.Body.Bytes(), raw) {
		t.Fatal("identity body differs from embedded asset")
	}
	if plain.Header().Get("ETag") == "" {
		t.Fatal("missing ETag on identity response")
	}
	if plain.Header().Get("ETag") == gzTag {
		t.Fatal("identity ETag must differ from gzip ETag (variant mixing)")
	}
}

// TestStaticIndexNoCacheWithETag index.html：no-cache（可 304 校验），不得 no-store。
func TestStaticIndexNoCacheWithETag(t *testing.T) {
	h := newStaticTestServer(t)

	resp := doRequest(t, h, http.MethodGet, "/", map[string]string{"Accept-Encoding": "gzip"})
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.Code)
	}
	cc := resp.Header().Get("Cache-Control")
	if cc != revalidateCacheControl {
		t.Fatalf("Cache-Control = %q, want %q", cc, revalidateCacheControl)
	}
	if strings.Contains(cc, "no-store") {
		t.Fatal("index.html must not be no-store: it would defeat ETag revalidation")
	}
	if !strings.HasPrefix(resp.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("Content-Type = %q, want text/html", resp.Header().Get("Content-Type"))
	}
	etag := resp.Header().Get("ETag")
	if etag == "" {
		t.Fatal("index.html response missing ETag")
	}

	// 携带 ETag 再请求（同样 gzip 协商）必须 304 且无响应体
	again := doRequest(t, h, http.MethodGet, "/", map[string]string{
		"Accept-Encoding": "gzip",
		"If-None-Match":   etag,
	})
	if again.Code != http.StatusNotModified {
		t.Fatalf("conditional GET status = %d, want 304", again.Code)
	}
	if again.Body.Len() != 0 {
		t.Fatalf("304 body should be empty, got %d bytes", again.Body.Len())
	}
}

// TestStaticSPAFallbackReturnsIndex 前端路由（无对应文件）回退 index.html 且同样是 no-cache。
func TestStaticSPAFallbackReturnsIndex(t *testing.T) {
	h := newStaticTestServer(t)

	indexData, err := fs.ReadFile(webDist, "web/dist/index.html")
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}

	for _, target := range []string{"/canvas", "/workflows/42", "/index.html"} {
		resp := doRequest(t, h, http.MethodGet, target, nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("%s status = %d, want 200", target, resp.Code)
		}
		if resp.Header().Get("Cache-Control") != revalidateCacheControl {
			t.Fatalf("%s Cache-Control = %q, want %q", target, resp.Header().Get("Cache-Control"), revalidateCacheControl)
		}
		if !bytes.Equal(resp.Body.Bytes(), indexData) {
			t.Fatalf("%s body is not index.html", target)
		}
	}
}

// TestStaticAPIStill404 API 路径不得被 SPA fallback 吞掉。
func TestStaticAPIStill404(t *testing.T) {
	h := newStaticTestServer(t)
	resp := doRequest(t, h, http.MethodGet, "/api/v1/nope", nil)
	if resp.Code != http.StatusNotFound {
		t.Fatalf("api status = %d, want 404", resp.Code)
	}
}

// TestCompressibleContentTypes 只压缩文本类，已压缩过的二进制（图片/字体）不压。
func TestCompressibleContentTypes(t *testing.T) {
	cases := map[string]bool{
		"text/javascript; charset=utf-8": true,
		"text/css; charset=utf-8":        true,
		"text/html; charset=utf-8":       true,
		"application/json":               true,
		"image/svg+xml":                  true,
		"application/wasm":               true,
		"application/octet-stream":       false,
		"image/png":                      false,
		"font/woff2":                     false,
	}
	for ct, want := range cases {
		if got := compressibleContentType(ct); got != want {
			t.Errorf("compressibleContentType(%q) = %v, want %v", ct, got, want)
		}
	}
}

// TestAcceptsGzip 覆盖 q=0 显式拒绝与通配符。
func TestAcceptsGzip(t *testing.T) {
	cases := map[string]bool{
		"":                       false,
		"gzip":                   true,
		"deflate, gzip;q=0.8":    true,
		"gzip;q=0":               false,
		"br":                     false,
		"*":                      true,
		"*;q=0":                  false,
		"identity":               false,
		"GZIP":                   true,
		"deflate, br;q=1, *;q=0": false,
	}
	for header, want := range cases {
		if got := acceptsGzip(header); got != want {
			t.Errorf("acceptsGzip(%q) = %v, want %v", header, got, want)
		}
	}
}
