package handler

import (
	"image"

	"github.com/gin-gonic/gin"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// setupThumbRouter 带缩略图缓存目录的测试路由
func setupThumbRouter(t *testing.T, root string) (*gin.Engine, string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	thumbDir := filepath.Join(t.TempDir(), "thumb-cache")
	r := gin.New()
	NewMediaHandler([]string{root}, "", thumbDir).RegisterRoutes(r.Group("/api/v1"))
	return r, thumbDir
}

// writeTestPNG 生成 w×h 纯色 PNG
func writeTestPNG(t *testing.T, path string, w, h int) {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	c := color.NRGBA{R: 200, G: 100, B: 50, A: 255}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, c)
		}
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := png.Encode(f, img); err != nil {
		t.Fatal(err)
	}
}

func decodeResp(t *testing.T, w *httptest.ResponseRecorder) image.Image {
	t.Helper()
	img, _, err := image.Decode(w.Body)
	if err != nil {
		t.Fatalf("响应不是合法图片: %v", err)
	}
	return img
}

func TestMediaThumbScaleDown(t *testing.T) {
	root := t.TempDir()
	fp := filepath.Join(root, "big.png")
	writeTestPNG(t, fp, 1024, 512)
	r, thumbDir := setupThumbRouter(t, root)

	w := httptest.NewRecorder()
	req, _ := http.NewRequest("GET", mediaURL(fp)+"&w=256", nil)
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expect 200, got %d", w.Code)
	}
	img := decodeResp(t, w)
	if got := img.Bounds().Dx(); got != 256 {
		t.Fatalf("期望宽度 256，实际 %d", got)
	}
	if got := img.Bounds().Dy(); got != 128 {
		t.Fatalf("期望等比高度 128，实际 %d", got)
	}
	// 缓存落盘
	entries, err := os.ReadDir(thumbDir)
	if err != nil || len(entries) == 0 {
		t.Fatalf("缩略图未落盘: %v", err)
	}
	// 长缓存头（内容对 key 不可变）
	if cc := w.Header().Get("Cache-Control"); cc != "private, max-age=86400" {
		t.Fatalf("缩略图应带长缓存头，实际 %q", cc)
	}

	// 二次请求命中缓存（结果一致）
	w2 := httptest.NewRecorder()
	req2, _ := http.NewRequest("GET", mediaURL(fp)+"&w=256", nil)
	r.ServeHTTP(w2, req2)
	if w2.Code != http.StatusOK {
		t.Fatalf("缓存命中期望 200，实际 %d", w2.Code)
	}
	img2 := decodeResp(t, w2)
	if img2.Bounds().Dx() != 256 {
		t.Fatalf("缓存命中宽度异常: %d", img2.Bounds().Dx())
	}
}

func TestMediaThumbNoUpscale(t *testing.T) {
	root := t.TempDir()
	fp := filepath.Join(root, "small.png")
	writeTestPNG(t, fp, 100, 50)
	r, _ := setupThumbRouter(t, root)

	w := httptest.NewRecorder()
	// w 大于原图宽度 → 回退原图（no-cache 原图端点特征）
	req, _ := http.NewRequest("GET", mediaURL(fp)+"&w=768", nil)
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expect 200, got %d", w.Code)
	}
	img := decodeResp(t, w)
	if img.Bounds().Dx() != 100 {
		t.Fatalf("只缩不放：期望原宽度 100，实际 %d", img.Bounds().Dx())
	}
	if cc := w.Header().Get("Cache-Control"); cc != "private, no-cache" {
		t.Fatalf("回退原图应走 no-cache，实际 %q", cc)
	}
}

func TestMediaThumbPassthrough(t *testing.T) {
	root := t.TempDir()
	// 非图片带 w 参数 → 原样透传
	fp := filepath.Join(root, "demo.txt")
	content := []byte("hello-thumb")
	if err := os.WriteFile(fp, content, 0644); err != nil {
		t.Fatal(err)
	}
	r, _ := setupThumbRouter(t, root)

	w := httptest.NewRecorder()
	req, _ := http.NewRequest("GET", mediaURL(fp)+"&w=100", nil)
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK || w.Body.String() != string(content) {
		t.Fatalf("非图片应原样透传，got %d %q", w.Code, w.Body.String())
	}
}

func TestMediaThumbNoWParam(t *testing.T) {
	root := t.TempDir()
	fp := filepath.Join(root, "big.png")
	writeTestPNG(t, fp, 1024, 512)
	r, thumbDir := setupThumbRouter(t, root)

	w := httptest.NewRecorder()
	req, _ := http.NewRequest("GET", mediaURL(fp), nil)
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expect 200, got %d", w.Code)
	}
	img := decodeResp(t, w)
	if img.Bounds().Dx() != 1024 {
		t.Fatalf("无 w 参数应输出原图，实际宽度 %d", img.Bounds().Dx())
	}
	// 未走缩略路径 → 缓存目录不应生成
	if entries, _ := os.ReadDir(thumbDir); len(entries) != 0 {
		t.Fatalf("无 w 参数不应生成缩略图缓存")
	}
}

func TestMediaThumbSourceChangeNewKey(t *testing.T) {
	root := t.TempDir()
	fp := filepath.Join(root, "big.png")
	writeTestPNG(t, fp, 1024, 512)
	r, thumbDir := setupThumbRouter(t, root)

	get := func() {
		w := httptest.NewRecorder()
		req, _ := http.NewRequest("GET", mediaURL(fp)+"&w=128", nil)
		r.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("expect 200, got %d", w.Code)
		}
	}
	get()
	// 源文件变更（尺寸变化 → size 变 → 新缓存 key，两份缩略图共存不串）
	writeTestPNG(t, fp, 2048, 1024)
	get()
	entries, _ := os.ReadDir(thumbDir)
	if len(entries) != 2 {
		t.Fatalf("源变更应生成新 key（共 2 份缓存），实际 %d", len(entries))
	}
}
