package service

import (
	"encoding/json"
	"sync"
)

// LogRingBuffer 每个执行的内存环形日志缓冲区。
// 容量有限（默认每执行 1000 条），用于 SSE 断线重连时回放最近的日志，
// 避免每次重连都全量查询数据库。
type LogRingBuffer struct {
	mu      sync.RWMutex
	cap     int
	buffers map[int64][]map[string]interface{}
}

// NewLogRingBuffer 创建环形缓冲区，capPerExec 为每个执行保留的最大条数。
func NewLogRingBuffer(capPerExec int) *LogRingBuffer {
	if capPerExec <= 0 {
		capPerExec = 1000
	}
	return &LogRingBuffer{cap: capPerExec, buffers: make(map[int64][]map[string]interface{})}
}

// Append 追加一条日志到指定执行的缓冲区。
func (r *LogRingBuffer) Append(execID int64, entry map[string]interface{}) {
	r.mu.Lock()
	defer r.mu.Unlock()
	buf := append(r.buffers[execID], entry)
	if len(buf) > r.cap {
		buf = buf[len(buf)-r.cap:]
	}
	r.buffers[execID] = buf
}

// Recent 返回指定执行缓冲的日志副本（按追加顺序）。
func (r *LogRingBuffer) Recent(execID int64) []map[string]interface{} {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	buf := r.buffers[execID]
	out := make([]map[string]interface{}, len(buf))
	copy(out, buf)
	return out
}

// Since 返回指定执行缓冲中 id 大于 afterID 的日志副本（按追加顺序）。
// afterID <= 0 等价于 Recent（客户端未带游标）。用于单执行 SSE 流断线重连时
// 只回放缺口，避免每次重连都把最近 1000 条重复推送一遍。
// 条目里没有可用 id（旧数据未带 id 字段）时按「無法判定」处理，保守保留——
// 宁可重复也不能漏（前端按 id 去重）。
func (r *LogRingBuffer) Since(execID int64, afterID int64) []map[string]interface{} {
	if r == nil {
		return nil
	}
	all := r.Recent(execID)
	if afterID <= 0 {
		return all
	}
	out := make([]map[string]interface{}, 0, len(all))
	for _, entry := range all {
		if id, ok := ringEntryID(entry); ok && id <= afterID {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// ringEntryID 从缓冲区条目中取日志 id（可能为 int64/int/int32/float64，
// 或 json 反序列化后的 float64）
func ringEntryID(entry map[string]interface{}) (int64, bool) {
	if entry == nil {
		return 0, false
	}
	switch v := entry["id"].(type) {
	case int64:
		return v, true
	case int:
		return int64(v), true
	case int32:
		return int64(v), true
	case float64:
		return int64(v), true
	case json.Number:
		n, err := v.Int64()
		return n, err == nil
	}
	return 0, false
}

// Remove 删除指定执行的缓冲区（执行结束时调用；幂等，未创建过缓冲也安全）。
func (r *LogRingBuffer) Remove(execID int64) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.buffers, execID)
}
