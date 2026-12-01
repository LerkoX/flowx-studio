package handler

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/gin-gonic/gin"
)

// sseHeartbeatInterval 全局事件流的心跳间隔。
// 反向代理 / NAT 会把「一段时间没有任何字节」的连接当作空闲连接切断，
// 断线重连期间错过的事件不会补发（前端只能靠重连后的主动对账兜底）。
// 定期发 comment/ping 帧可让连接保持活跃，也便于前端判定连接仍健康。
// 变量形式是为了让测试用极短间隔验证帧格式。
var sseHeartbeatInterval = 30 * time.Second

// ssePingFrame 心跳帧：命名事件 ping（未注册该事件的客户端会忽略，向后兼容）
const ssePingFrame = "event: ping\ndata: {}\n\n"

// EventHandler SSE 事件处理器
type EventHandler struct {
	bus *event.Bus
}

// NewEventHandler 创建事件处理器
func NewEventHandler(bus *event.Bus) *EventHandler {
	return &EventHandler{bus: bus}
}

// RegisterRoutes 注册路由
func (h *EventHandler) RegisterRoutes(r *gin.RouterGroup) {
	r.GET("/events", h.StreamEvents)
}

// StreamEvents SSE 实时事件流
func (h *EventHandler) StreamEvents(c *gin.Context) {
	c.Writer.Header().Set("Content-Type", "text/event-stream")
	c.Writer.Header().Set("Cache-Control", "no-cache")
	c.Writer.Header().Set("Connection", "keep-alive")

	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		Error(c, http.StatusInternalServerError, "streaming not supported")
		return
	}

	ch, unsubscribe := h.bus.Subscribe()
	defer unsubscribe()

	interval := sseHeartbeatInterval
	if interval <= 0 {
		interval = 30 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	// 建连后立即发一次心跳：让客户端（以及中间的代理）立刻拿到首个字节，
	// 不必等到第一条业务事件或 30s 后的第一次 tick
	c.Writer.Write([]byte(ssePingFrame))
	flusher.Flush()

	for {
		select {
		case evt := <-ch:
			payload, _ := json.Marshal(evt)
			c.Writer.Write([]byte("event: "))
			c.Writer.Write([]byte(evt.Type))
			c.Writer.Write([]byte("\ndata: "))
			c.Writer.Write(payload)
			c.Writer.Write([]byte("\n\n"))
			flusher.Flush()

		case <-ticker.C:
			c.Writer.Write([]byte(ssePingFrame))
			flusher.Flush()

		case <-c.Request.Context().Done():
			return
		}
	}
}
