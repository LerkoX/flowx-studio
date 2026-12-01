package handler

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/gin-gonic/gin"
)

// 全局 /events 心跳：反向代理/NAT 会把长时间无字节的连接当空闲连接切断，
// 而断线期间的事件不会补发——所以必须定期发 ping 帧（data §3.4 缺口 b）。

func TestEventStream_HeartbeatPing(t *testing.T) {
	gin.SetMode(gin.TestMode)
	old := sseHeartbeatInterval
	sseHeartbeatInterval = 10 * time.Millisecond
	t.Cleanup(func() { sseHeartbeatInterval = old })

	bus := event.NewBus()
	router := gin.New()
	NewEventHandler(bus).RegisterRoutes(router.Group("/api/v1"))
	srv := httptest.NewServer(router)
	t.Cleanup(srv.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer resp.Body.Close()

	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q", ct)
	}

	reader := bufio.NewReader(resp.Body)
	// 建连即有首帧心跳，随后每条 tick 一次：连读 2 帧证明周期心跳在工作
	for i := 0; i < 2; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("读第 %d 帧失败: %v", i+1, err)
		}
		if strings.TrimSpace(line) != "event: ping" {
			t.Fatalf("第 %d 帧应为 ping, got %q", i+1, line)
		}
		if data, err := reader.ReadString('\n'); err != nil || strings.TrimSpace(data) != "data: {}" {
			t.Fatalf("第 %d 帧 data 行异常: %q (%v)", i+1, data, err)
		}
		// 跳过帧间空行
		if blank, err := reader.ReadString('\n'); err != nil || strings.TrimSpace(blank) != "" {
			t.Fatalf("第 %d 帧缺少结束空行: %q (%v)", i+1, blank, err)
		}
	}
}

// 心跳不能顶掉业务事件：publish 之后仍应收到命名事件帧
func TestEventStream_DeliversNamedEvents(t *testing.T) {
	gin.SetMode(gin.TestMode)
	old := sseHeartbeatInterval
	sseHeartbeatInterval = 5 * time.Second // 本用例只关心业务事件
	t.Cleanup(func() { sseHeartbeatInterval = old })

	bus := event.NewBus()
	router := gin.New()
	NewEventHandler(bus).RegisterRoutes(router.Group("/api/v1"))
	srv := httptest.NewServer(router)
	t.Cleanup(srv.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/v1/events", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer resp.Body.Close()

	reader := bufio.NewReader(resp.Body)
	// 首帧是心跳
	if line, err := reader.ReadString('\n'); err != nil || strings.TrimSpace(line) != "event: ping" {
		t.Fatalf("首帧应为 ping, got %q (%v)", line, err)
	}
	reader.ReadString('\n')
	reader.ReadString('\n')

	// 等订阅建立（Subscribe 在 handler 里同步执行，首帧后即已订阅）
	bus.Publish(event.Event{Type: "execution_cancelled", Data: map[string]interface{}{"execution_id": 7}})

	deadline := time.Now().Add(2 * time.Second)
	var gotType, gotData string
	for time.Now().Before(deadline) {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("读帧失败: %v", err)
		}
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "event: ") {
			gotType = strings.TrimSpace(strings.TrimPrefix(line, "event: "))
			gotData, _ = reader.ReadString('\n')
			gotData = strings.TrimSpace(gotData)
			if gotType == "ping" {
				reader.ReadString('\n')
				continue
			}
			break
		}
	}
	if gotType != "execution_cancelled" {
		t.Fatalf("事件类型 = %q, want execution_cancelled", gotType)
	}
	if !strings.Contains(gotData, `"execution_id":7`) {
		t.Fatalf("事件 data = %q", gotData)
	}
}
