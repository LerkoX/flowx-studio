package handler

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// SSE 事件白名单的契约测试：后端发布的事件类型，前端 `KNOWN_EVENTS` 必须全部注册。
//
// 为什么需要这条测试：EventSource 的命名事件必须显式 addEventListener 才会被投递，
// 前端漏注册的事件**永远不会到达**（历史上 `execution_cancelled` 就是这样失联的：
// 后端照常发布，前端有处理分支却收不到，取消后的状态只能等执行结束兜底）。
// 这个失败模式在两端都不报错，只能靠契约测试拦。
//
// 依赖 web 源码：`go test ./internal/...` 在单仓内运行时才校验；只发布 Go 二进制
// （web/ 目录不存在）时自动跳过。
func TestSSEEventWhitelist_CoversPublishedEvents(t *testing.T) {
	webFile := filepath.Join("..", "..", "web", "src", "services", "eventService.ts")
	raw, err := os.ReadFile(webFile)
	if err != nil {
		t.Skipf("前端源码不可读（%v），跳过契约校验", err)
	}

	// 前端白名单：KNOWN_EVENTS 数组里的字符串字面量
	whitelist := map[string]bool{}
	block := regexp.MustCompile(`(?s)KNOWN_EVENTS\s*=\s*\[(.*?)\]`).FindStringSubmatch(string(raw))
	if block == nil {
		t.Fatalf("未在 %s 中找到 KNOWN_EVENTS 数组", webFile)
	}
	for _, m := range regexp.MustCompile(`'([^']+)'`).FindAllStringSubmatch(block[1], -1) {
		whitelist[m[1]] = true
	}
	if len(whitelist) == 0 {
		t.Fatalf("KNOWN_EVENTS 解析为空")
	}

	published := publishedEventTypes(t)
	if len(published) == 0 {
		t.Fatalf("未从 Go 源码中解析到任何事件类型（正则应已失效，需更新测试）")
	}

	var missing []string
	for _, evt := range published {
		if !whitelist[evt] {
			missing = append(missing, evt)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		t.Fatalf("后端发布但前端 KNOWN_EVENTS 未注册的事件（EventSource 永远不会投递）: %v", missing)
	}
}

// publishedEventTypes 扫描 internal/ 下的 Go 源码，提取事件总线发布的事件类型。
// 事件名约定：含 '.' 或 '_' 的 snake/dot 形式（借此排除 "docker" / "local" /
// "codec-block" 这类同形但非事件的字面量）。
func publishedEventTypes(t *testing.T) []string {
	t.Helper()
	typeLiteral := regexp.MustCompile(`Type:\s*"([A-Za-z0-9_.\-]+)"`)
	publishCall := regexp.MustCompile(`\bpublish\("([A-Za-z0-9_.\-]+)"`)

	seen := map[string]bool{}
	err := filepath.Walk("..", func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return nil
		}
		for _, re := range []*regexp.Regexp{typeLiteral, publishCall} {
			for _, m := range re.FindAllStringSubmatch(string(data), -1) {
				name := m[1]
				if !strings.ContainsAny(name, "._") {
					continue
				}
				seen[name] = true
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("遍历 Go 源码失败: %v", err)
	}

	out := make([]string, 0, len(seen))
	for name := range seen {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}
