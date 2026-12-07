package handler

// 媒体缩略图（perf：画布缩放卡顿治理，2026-12-07）。
//
// 背景：画布回放态经 /api/v1/media/file 原图直出——exec 2237 实测 195 张 PNG
// 共 111MB，缩小画布时全部进入视口同时解码，位图内存数百 MB，缩放每帧重光栅化。
//
// 方案：/media/file 增加 ?w=<px> 查询参数（仅对图片生效）——服务端等比缩放到
// 目标宽度并落盘缓存，前端 widgetProps 出口统一给图片 URL 追加 w=768。
//
// 关键性质：
//   - 缓存 key = sha1(真实路径|大小|mtime|宽度)，源文件变更必换 key，永不脏；
//   - 缩略图内容对 key 不可变 → 长 Cache-Control（原图端点是 no-cache + 条件请求）；
//   - 原子写（tmp + rename），并发同一 key 由 per-key 锁串行；
//   - 只缩不放（w >= 原图宽度直接回源）、gif 不动（动图会丢帧）、非图片透传；
//   - 缓存 LRU 上限 thumbCacheMaxBytes，写前清最旧。

import (
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // image.Decode 注册 webp 解码器
)

const (
	thumbCacheMaxBytes = 512 << 20 // 512MB
	thumbMinW          = 16
	thumbMaxW          = 2048
	thumbJPEGQuality   = 82
)

// thumbLocks 按缓存 key 串行化生成（防并发重复解码/写盘）
var thumbLocks sync.Map // map[string]*sync.Mutex

func thumbLockFor(key string) *sync.Mutex {
	v, _ := thumbLocks.LoadOrStore(key, &sync.Mutex{})
	return v.(*sync.Mutex)
}

// isThumbnailableImage 仅对静态位图做缩略；gif 可能是动图（缩放会丢帧）直接放行原图
func isThumbnailableImage(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png", ".jpg", ".jpeg", ".webp":
		return true
	}
	return false
}

// serveThumb 尝试以宽度 w 输出缩略图。返回 false = 不适用（调用方回退原图输出）。
func (h *MediaHandler) serveThumb(c *gin.Context, real string, info os.FileInfo, w int) bool {
	if h.thumbDir == "" || w <= 0 {
		return false
	}
	if w < thumbMinW {
		w = thumbMinW
	}
	if w > thumbMaxW {
		w = thumbMaxW
	}

	sum := sha1.Sum([]byte(fmt.Sprintf("%s|%d|%d|%d", real, info.Size(), info.ModTime().UnixNano(), w)))
	key := hex.EncodeToString(sum[:])

	lock := thumbLockFor(key)
	lock.Lock()
	defer lock.Unlock()

	// 缓存命中（jpg/png 两种可能扩展名）
	for _, ext := range []string{".jpg", ".png"} {
		cached := filepath.Join(h.thumbDir, key+ext)
		if st, err := os.Stat(cached); err == nil && !st.IsDir() {
			h.serveThumbFile(c, cached, st)
			return true
		}
	}

	// 解码源图
	f, err := os.Open(real)
	if err != nil {
		return false
	}
	src, _, err := image.Decode(f)
	f.Close()
	if err != nil {
		return false
	}
	srcW := src.Bounds().Dx()
	if srcW <= w {
		return false // 只缩不放
	}
	srcH := src.Bounds().Dy()
	dstH := srcH * w / srcW
	if dstH < 1 {
		dstH = 1
	}
	dst := image.NewNRGBA(image.Rect(0, 0, w, dstH))
	draw.CatmullRom.Scale(dst, dst.Bounds(), src, src.Bounds(), draw.Over, nil)

	if err := os.MkdirAll(h.thumbDir, 0o755); err != nil {
		return false
	}

	// 无透明通道出 JPEG（比 PNG 小 3~5 倍——推理帧/照片类 PNG 无 alpha，
	// 若按来源格式一刀切，195 张缩略图仍有 ~97MB，失去缩略意义）；
	// 带透明通道出 PNG 保 alpha。Opaque() 对 NRGBA 是一次性全图扫描（仅缓存未命中时）。
	opaque := false
	if o, ok := src.(interface{ Opaque() bool }); ok {
		opaque = o.Opaque()
	}
	ext := ".png"
	if opaque {
		ext = ".jpg"
	}
	finalPath := filepath.Join(h.thumbDir, key+ext)
	tmpPath := finalPath + ".tmp"
	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return false
	}
	if ext == ".jpg" {
		err = jpeg.Encode(out, dst, &jpeg.Options{Quality: thumbJPEGQuality})
	} else {
		err = png.Encode(out, dst)
	}
	cerr := out.Close()
	if err != nil || cerr != nil {
		os.Remove(tmpPath)
		return false
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		os.Remove(tmpPath)
		return false
	}
	h.evictThumbCache()
	if st, err := os.Stat(finalPath); err == nil {
		h.serveThumbFile(c, finalPath, st)
		return true
	}
	return false
}

// serveThumbFile 输出缓存的缩略图。内容对 key 不可变（key 含源 mtime/size），
// 用长缓存头——浏览器二次访问零请求（原图端点每次都要条件请求 304 往返）。
func (h *MediaHandler) serveThumbFile(c *gin.Context, path string, st os.FileInfo) {
	f, err := os.Open(path)
	if err != nil {
		Error(c, http.StatusNotFound, "file not found")
		return
	}
	defer f.Close()
	c.Header("Cache-Control", "private, max-age=86400")
	c.Header("ETag", fmt.Sprintf("\"%x-%x\"", st.Size(), st.ModTime().UnixNano()))
	http.ServeContent(c.Writer, c.Request, filepath.Base(path), st.ModTime(), f)
}

// evictThumbCache 简单 LRU：总量超上限时按修改时间清最旧，直到回到 3/4 上限
func (h *MediaHandler) evictThumbCache() {
	entries, err := os.ReadDir(h.thumbDir)
	if err != nil {
		return
	}
	type item struct {
		path    string
		size    int64
		modTime int64
	}
	var items []item
	var total int64
	for _, e := range entries {
		info, err := e.Info()
		if err != nil || e.IsDir() {
			continue
		}
		items = append(items, item{filepath.Join(h.thumbDir, e.Name()), info.Size(), info.ModTime().UnixNano()})
		total += info.Size()
	}
	if total <= thumbCacheMaxBytes {
		return
	}
	sort.Slice(items, func(i, j int) bool { return items[i].modTime < items[j].modTime })
	target := int64(thumbCacheMaxBytes) * 3 / 4
	for _, it := range items {
		if total <= target {
			break
		}
		if err := os.Remove(it.path); err == nil {
			total -= it.size
		}
	}
}
