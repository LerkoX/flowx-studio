package cli

// snapshot_test.go 覆盖快照历史命令的参数解析、HTTP 请求构造与输出格式。
// 服务端用 httptest mock（CLI 走 HTTP，不依赖后端实现顺序），响应壳与
// handler.Response 对齐：{"code":0,"data":...,"message":""}。

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/spf13/cobra"
)

// snapRequest 记录一次 CLI → mock server 的 HTTP 请求。
type snapRequest struct {
	method string
	path   string
	query  url.Values
	body   string
}

// writeSnapOK 输出业务成功壳。
func writeSnapOK(w http.ResponseWriter, data string) {
	w.Header().Set("Content-Type", "application/json")
	fmt.Fprintf(w, `{"code":0,"data":%s,"message":""}`, data)
}

// writeSnapErr 输出业务失败壳（HTTP 状态码 + message，契约 §5.3 错误口径）。
func writeSnapErr(w http.ResponseWriter, status int, msg string) {
	mb, _ := json.Marshal(msg)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"code":%d,"data":null,"message":%s}`, status, mb)
}

// newSnapMock 起一个 mock server：handle 按 (method, path) 分派响应；
// 返回 server 与请求记录读取函数。cli 全局 ServerURL 指向它并在测试结束后恢复。
func newSnapMock(t *testing.T, handle func(w http.ResponseWriter, r snapRequest)) (*httptest.Server, func() []snapRequest) {
	t.Helper()
	var mu sync.Mutex
	var reqs []snapRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		// do() 统一加 /api/v1 前缀，mock 分派时剥掉以保持路径可读
		p := strings.TrimPrefix(r.URL.Path, "/api/v1")
		mu.Lock()
		reqs = append(reqs, snapRequest{
			method: r.Method,
			path:   p,
			query:  r.URL.Query(),
			body:   string(body),
		})
		mu.Unlock()
		handle(w, snapRequest{method: r.Method, path: p, query: r.URL.Query(), body: string(body)})
	}))
	t.Cleanup(srv.Close)

	oldURL := ServerURL
	ServerURL = srv.URL
	t.Cleanup(func() { ServerURL = oldURL })
	return srv, func() []snapRequest {
		mu.Lock()
		defer mu.Unlock()
		return append([]snapRequest(nil), reqs...)
	}
}

// captureStdoutStderr 捕获 fn 期间的标准输出与标准错误。
func captureStdoutStderr(t *testing.T, fn func()) (string, string) {
	t.Helper()
	oldOut, oldErr := os.Stdout, os.Stderr
	rOut, wOut, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	rErr, wErr, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	os.Stdout, os.Stderr = wOut, wErr
	var outBuf, errBuf strings.Builder
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); _, _ = io.Copy(&outBuf, rOut) }()
	go func() { defer wg.Done(); _, _ = io.Copy(&errBuf, rErr) }()
	func() {
		defer func() { os.Stdout, os.Stderr = oldOut, oldErr }()
		fn()
	}()
	_ = wOut.Close()
	_ = wErr.Close()
	wg.Wait()
	return outBuf.String(), errBuf.String()
}

// runSnapCmd 构造并执行子命令（args 形如 ["--id","12"]），返回 stdout/stderr/error。
func runSnapCmd(t *testing.T, cmd *cobra.Command, args ...string) (string, string, error) {
	t.Helper()
	cmd.SetArgs(args)
	var stdout, stderr string
	execErr := func() error {
		var e error
		stdout, stderr = captureStdoutStderr(t, func() { e = cmd.Execute() })
		return e
	}()
	return stdout, stderr, execErr
}

// withJSONOutput 临时设置全局 --json 开关。
func withJSONOutput(t *testing.T, v bool) {
	t.Helper()
	old := JSONOutput
	JSONOutput = v
	t.Cleanup(func() { JSONOutput = old })
}

// mockListData 构造契约 §5.1 list 响应 data。
func mockListData() string {
	return `{"items":[` +
		`{"revision":3,"source":"restore","sha256":"3f9a01b2c3d4ef560718293a4b5c6d7e","note":"restored from rev 1","size":8123,"createdAt":"2026-12-01T09:30:02Z","diffStat":{"added":12,"removed":3}},` +
		`{"revision":2,"source":"edit","sha256":"91cc4d0e56780123456789abcdef0123","note":"","size":7980,"createdAt":"2026-12-01T09:12:40Z","diffStat":{"added":1,"removed":1}},` +
		`{"revision":1,"source":"create","sha256":"0be3c6a789ab0102030405060708090a","note":"","size":7951,"createdAt":"2026-12-01T09:00:11Z","diffStat":{"added":210,"removed":0}}` +
		`],"total":3,"page":1,"pageSize":50}`
}

func TestSnapHistoryHuman(t *testing.T) {
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.method == http.MethodGet && r.path == "/workflows/12/snapshots" {
			writeSnapOK(w, mockListData())
			return
		}
		writeSnapErr(w, http.StatusNotFound, "unexpected path")
	})
	out, _, err := runSnapCmd(t, newSnapHistoryCmd(snapKindWorkflow), "--id", "12")
	if err != nil {
		t.Fatalf("history: %v", err)
	}

	// 请求契约：GET /workflows/12/snapshots?page=1&page_size=50&with_stat=true
	got := reqs()
	if len(got) != 1 {
		t.Fatalf("expected 1 request, got %d", len(got))
	}
	if got[0].query.Get("with_stat") != "true" || got[0].query.Get("page") != "1" || got[0].query.Get("page_size") != "50" {
		t.Fatalf("unexpected query: %v", got[0].query)
	}

	// 人读输出：标题 + 表格行（rev/source/sha 截断/size/created/stat/note）
	for _, want := range []string{
		"Snapshots of workflow 12 (total 3):",
		"3", "restore", "3f9a01b2c3d4…", "8123", "2026-12-01 09:30:02", "+12/-3", "restored from rev 1",
		"2", "edit", "91cc4d0e5678…", "+1/-1",
		"1", "create", "0be3c6a789ab…", "+210/-0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("history output missing %q:\n%s", want, out)
		}
	}
	// sha256 截断到 12 字符 + 省略号，不应出现完整 32 位哈希
	if strings.Contains(out, "3f9a01b2c3d4ef560718293a4b5c6d7e") {
		t.Errorf("sha256 not abbreviated:\n%s", out)
	}
}

func TestSnapHistoryExecutionPathAndLimitClamp(t *testing.T) {
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.method == http.MethodGet && r.path == "/executions/98/snapshots" {
			writeSnapOK(w, `{"items":[],"total":0,"page":1,"pageSize":100}`)
			return
		}
		writeSnapErr(w, http.StatusNotFound, "unexpected")
	})
	if _, _, err := runSnapCmd(t, newSnapHistoryCmd(snapKindExecution), "--id", "98", "--limit", "500"); err != nil {
		t.Fatalf("history --limit 500: %v", err)
	}
	got := reqs()
	if got[0].query.Get("page_size") != "100" {
		t.Fatalf("--limit 500 should clamp to server cap 100, got %s", got[0].query.Get("page_size"))
	}
	if _, _, err := runSnapCmd(t, newSnapHistoryCmd(snapKindExecution), "--id", "98", "--limit", "0"); err == nil {
		t.Fatal("--limit 0 should be rejected")
	}
	if _, _, err := runSnapCmd(t, newSnapHistoryCmd(snapKindExecution), "--id", "0"); err == nil {
		t.Fatal("--id 0 should be rejected")
	}
}

func TestSnapHistoryJSON(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapOK(w, mockListData())
	})
	withJSONOutput(t, true)
	out, _, err := runSnapCmd(t, newSnapHistoryCmd(snapKindWorkflow), "--id", "12")
	if err != nil {
		t.Fatalf("history --json: %v", err)
	}
	// --json 透传服务端 data，结构与契约 §5.1 一致
	var p struct {
		Items []struct {
			Revision  int64  `json:"revision"`
			Source    string `json:"source"`
			Sha256    string `json:"sha256"`
			Note      string `json:"note"`
			Size      int    `json:"size"`
			CreatedAt string `json:"createdAt"`
			DiffStat  *struct {
				Added   int `json:"added"`
				Removed int `json:"removed"`
			} `json:"diffStat"`
		} `json:"items"`
		Total    int `json:"total"`
		Page     int `json:"page"`
		PageSize int `json:"pageSize"`
	}
	if err := json.Unmarshal([]byte(out), &p); err != nil {
		t.Fatalf("output not valid JSON: %v\n%s", err, out)
	}
	if p.Total != 3 || p.Page != 1 || p.PageSize != 50 || len(p.Items) != 3 {
		t.Fatalf("unexpected envelope: total=%d page=%d pageSize=%d items=%d", p.Total, p.Page, p.PageSize, len(p.Items))
	}
	it := p.Items[0]
	if it.Revision != 3 || it.Source != "restore" || it.Note != "restored from rev 1" || it.Size != 8123 {
		t.Errorf("unexpected first item: %+v", it)
	}
	if it.DiffStat == nil || it.DiffStat.Added != 12 || it.DiffStat.Removed != 3 {
		t.Errorf("unexpected diffStat: %+v", it.DiffStat)
	}
}

func TestSnapShowHuman(t *testing.T) {
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.method == http.MethodGet && r.path == "/workflows/12/snapshots/3" {
			writeSnapOK(w, `{"revision":3,"source":"restore","sha256":"3f9a01b2c3d4ef56","note":"restored from rev 1","size":26,"createdAt":"2026-12-01T09:30:02Z","yaml":"Name: demo\nGraph: |\n  stateDiagram-v2\n"}`)
			return
		}
		writeSnapErr(w, http.StatusNotFound, "unexpected")
	})
	out, errOut, err := runSnapCmd(t, newSnapShowCmd(snapKindWorkflow), "--id", "12", "--rev", "3")
	if err != nil {
		t.Fatalf("show-snap: %v", err)
	}
	// YAML 原文直出 stdout（可重定向），元信息走 stderr
	if out != "Name: demo\nGraph: |\n  stateDiagram-v2\n" {
		t.Errorf("stdout should be raw YAML, got %q", out)
	}
	for _, want := range []string{"snapshot rev 3 of workflow 12", "source=restore", "sha256=3f9a01b2c3d4", "note=restored from rev 1"} {
		if !strings.Contains(errOut, want) {
			t.Errorf("stderr missing %q, got %q", want, errOut)
		}
	}
	if got := reqs(); len(got) != 1 || got[0].path != "/workflows/12/snapshots/3" {
		t.Errorf("unexpected request: %+v", got)
	}
	if _, _, err := runSnapCmd(t, newSnapShowCmd(snapKindWorkflow), "--id", "12", "--rev", "0"); err == nil {
		t.Fatal("--rev 0 should be rejected")
	}
	if _, _, err := runSnapCmd(t, newSnapShowCmd(snapKindWorkflow), "--id", "12"); err == nil {
		t.Fatal("missing --rev should be rejected")
	}
}

func TestSnapShowJSON(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapOK(w, `{"revision":2,"source":"continue","sha256":"aa","note":"","size":10,"createdAt":"2026-12-01T09:20:00Z","yaml":"Name: x\n"}`)
	})
	withJSONOutput(t, true)
	out, _, err := runSnapCmd(t, newSnapShowCmd(snapKindExecution), "--id", "98", "--rev", "2")
	if err != nil {
		t.Fatalf("show-snap --json: %v", err)
	}
	var d struct {
		Revision int64  `json:"revision"`
		Source   string `json:"source"`
		YAML     string `json:"yaml"`
	}
	if err := json.Unmarshal([]byte(out), &d); err != nil {
		t.Fatalf("not JSON: %v\n%s", err, out)
	}
	if d.Revision != 2 || d.Source != "continue" || d.YAML != "Name: x\n" {
		t.Errorf("unexpected detail: %+v", d)
	}
}

func TestSnapDiffHumanAndAgainst(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.path == "/workflows/12/snapshots/3/diff" {
			if r.query.Get("against") != "5" {
				writeSnapErr(w, http.StatusBadRequest, "expected against=5")
				return
			}
			if r.query.Get("context") != "3" {
				writeSnapErr(w, http.StatusBadRequest, "expected context=3")
				return
			}
			writeSnapOK(w, `{"fromRevision":3,"toRevision":5,"fromSha256":"a","toSha256":"b","diffStat":{"added":2,"removed":1},"diff":"--- rev 3\n+++ rev 5\n@@ -1,3 +1,4 @@\n","truncated":false}`)
			return
		}
		writeSnapErr(w, http.StatusNotFound, "unexpected")
	})
	out, _, err := runSnapCmd(t, newSnapDiffCmd(snapKindWorkflow), "--id", "12", "--rev", "3", "--against", "5")
	if err != nil {
		t.Fatalf("diff: %v", err)
	}
	if !strings.HasPrefix(out, "--- rev 3\n+++ rev 5") {
		t.Errorf("unidiff not printed raw, got %q", out)
	}

	// 无 --against：不带 against query（缺省 = 与当前活内容比）
	_, reqs2 := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if _, ok := r.query["against"]; ok {
			writeSnapErr(w, http.StatusBadRequest, "against should be absent")
			return
		}
		writeSnapOK(w, `{"fromRevision":3,"toRevision":0,"fromSha256":"a","toSha256":"b","diffStat":{"added":0,"removed":0},"diff":"","truncated":false}`)
	})
	out2, _, err := runSnapCmd(t, newSnapDiffCmd(snapKindWorkflow), "--id", "12", "--rev", "3")
	if err != nil {
		t.Fatalf("diff default: %v", err)
	}
	if _ = reqs2; !strings.Contains(out2, "No differences") {
		t.Errorf("empty diff should print 'No differences', got %q", out2)
	}

	// 用法校验
	if _, _, err := runSnapCmd(t, newSnapDiffCmd(snapKindWorkflow), "--id", "12", "--rev", "3", "--against", "0"); err == nil {
		t.Error("--against 0 should be rejected (contract: against=0 invalid)")
	}
	if _, _, err := runSnapCmd(t, newSnapDiffCmd(snapKindWorkflow), "--id", "12", "--rev", "3", "--context", "11"); err == nil {
		t.Error("--context 11 should be rejected (contract: 0..10)")
	}
	if _, _, err := runSnapCmd(t, newSnapDiffCmd(snapKindWorkflow), "--id", "12"); err == nil {
		t.Error("missing --rev should be rejected")
	}
}

func TestSnapDiffTruncated(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapOK(w, `{"fromRevision":3,"toRevision":0,"fromSha256":"a","toSha256":"b","diffStat":{"added":900,"removed":800},"diff":"","truncated":true}`)
	})
	out, _, err := runSnapCmd(t, newSnapDiffCmd(snapKindExecution), "--id", "98", "--rev", "3")
	if err != nil {
		t.Fatalf("diff truncated: %v", err)
	}
	if !strings.Contains(out, "truncated") || !strings.Contains(out, "+900/-800") {
		t.Errorf("truncated diff should show stats only, got %q", out)
	}
}

func TestSnapRestoreRequiresYesInNonTTY(t *testing.T) {
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapErr(w, http.StatusInternalServerError, "should not be called")
	})
	oldTTY := snapStdinIsTTY
	snapStdinIsTTY = func() bool { return false }
	t.Cleanup(func() { snapStdinIsTTY = oldTTY })

	_, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindWorkflow), "--id", "12", "--rev", "3")
	if err == nil || !strings.Contains(err.Error(), "--yes") {
		t.Fatalf("non-TTY without --yes must refuse, got err=%v", err)
	}
	if len(reqs()) != 0 {
		t.Fatalf("no request should be sent, got %+v", reqs())
	}
}

func TestSnapRestoreWorkflowHuman(t *testing.T) {
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.method == http.MethodPost && r.path == "/workflows/12/snapshots/3/restore" {
			if r.body == "" || !strings.Contains(r.body, `"note":"back to good"`) {
				writeSnapErr(w, http.StatusBadRequest, "note not forwarded: "+r.body)
				return
			}
			writeSnapOK(w, `{"id":12,"restored":true,"deduped":false,"revision":8}`)
			return
		}
		writeSnapErr(w, http.StatusNotFound, "unexpected")
	})
	out, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindWorkflow),
		"--id", "12", "--rev", "3", "--yes", "--note", "back to good")
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	if !strings.Contains(out, "Restored workflow 12 to rev 3 (new revision 8, source=restore)") {
		t.Errorf("unexpected human output: %q", out)
	}
	if got := reqs(); len(got) != 1 || got[0].method != http.MethodPost {
		t.Errorf("expected exactly one POST, got %+v", got)
	}
}

func TestSnapRestoreExecutionHuman(t *testing.T) {
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.method == http.MethodPost && r.path == "/executions/98/snapshots/3/restore" {
			if !strings.Contains(r.body, `"node":"B"`) {
				writeSnapErr(w, http.StatusBadRequest, "--node not forwarded: "+r.body)
				return
			}
			writeSnapOK(w, `{"executionId":98,"restored":true,"deduped":false,"revision":4,"resetNodes":["B","C","D"]}`)
			return
		}
		writeSnapErr(w, http.StatusNotFound, "unexpected")
	})
	out, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindExecution),
		"--id", "98", "--rev", "3", "--yes", "--node", "B")
	if err != nil {
		t.Fatalf("restore execution: %v", err)
	}
	if !strings.Contains(out, "Restored execution 98 to rev 3 (new revision 4); reset 3 nodes: B C D") {
		t.Errorf("unexpected human output: %q", out)
	}
	if got := reqs(); len(got) != 1 || got[0].method != http.MethodPost {
		t.Errorf("expected exactly one POST, got %+v", got)
	}

	// 无 resetNodes 的人读分支
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapOK(w, `{"executionId":98,"restored":true,"deduped":false,"revision":5}`)
	})
	out2, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindExecution), "--id", "98", "--rev", "4", "--yes")
	if err != nil {
		t.Fatalf("restore execution (no reset): %v", err)
	}
	if !strings.Contains(out2, "no nodes needed reset") {
		t.Errorf("expected 'no nodes needed reset', got %q", out2)
	}
}

func TestSnapRestoreDedupHuman(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapOK(w, `{"id":12,"restored":true,"deduped":true,"revision":0}`)
	})
	out, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindWorkflow), "--id", "12", "--rev", "3", "--yes")
	if err != nil {
		t.Fatalf("restore dedup: %v", err)
	}
	if !strings.Contains(out, "Content identical to rev 3; no new version recorded") {
		t.Errorf("unexpected dedup output: %q", out)
	}
}

func TestSnapRestoreErrorTranslation(t *testing.T) {
	// 404 → 人话提示"对象/版本不存在"
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapErr(w, http.StatusNotFound, "snapshot not found")
	})
	_, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindWorkflow), "--id", "12", "--rev", "999", "--yes")
	if err == nil || !strings.Contains(err.Error(), "404") || !strings.Contains(err.Error(), "predates snapshot support") {
		t.Fatalf("404 should be translated, got %v", err)
	}

	// 409 → running/paused 拒绝的人话提示
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapErr(w, http.StatusConflict, "paused executions use resume")
	})
	_, _, err = runSnapCmd(t, newSnapRestoreCmd(snapKindExecution), "--id", "98", "--rev", "3", "--yes")
	if err == nil || !strings.Contains(err.Error(), "409") || !strings.Contains(err.Error(), "running/pending/paused") {
		t.Fatalf("409 should be translated, got %v", err)
	}
}

func TestSnapUndoSelectsRevisionByPosition(t *testing.T) {
	// 时间线（新→旧）：5,3,2,1（revision 空洞）。steps=2 → 目标 = 第 3 项 = rev 2。
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		switch {
		case r.method == http.MethodGet && r.path == "/workflows/12/snapshots":
			// undo 只拉 current + steps 条，不需要 stat
			if r.query.Get("page_size") != "3" || r.query.Get("with_stat") != "" {
				writeSnapErr(w, http.StatusBadRequest, "unexpected list query: "+r.query.Encode())
				return
			}
			writeSnapOK(w, `{"items":[`+
				`{"revision":5,"source":"edit","sha256":"e","size":1,"createdAt":"2026-12-03T00:00:00Z"},`+
				`{"revision":3,"source":"restore","sha256":"d","size":1,"createdAt":"2026-12-02T00:00:00Z"},`+
				`{"revision":2,"source":"edit","sha256":"c","size":1,"createdAt":"2026-12-01T00:00:00Z"}`+
				`],"total":4,"page":1,"pageSize":3}`)
		case r.method == http.MethodPost && r.path == "/workflows/12/snapshots/2/restore":
			writeSnapOK(w, `{"id":12,"restored":true,"deduped":false,"revision":6}`)
		default:
			writeSnapErr(w, http.StatusNotFound, "unexpected "+r.method+" "+r.path)
		}
	})
	out, _, err := runSnapCmd(t, newSnapUndoCmd(snapKindWorkflow), "--id", "12", "--steps", "2", "--yes")
	if err != nil {
		t.Fatalf("undo --steps 2: %v", err)
	}
	posts := 0
	for _, r := range reqs() {
		if r.method == http.MethodPost {
			posts++
		}
	}
	if posts != 1 {
		t.Fatalf("expected exactly 1 restore POST, got %d", posts)
	}
	if !strings.Contains(out, "Restored workflow 12 to rev 2 (undo 2 step(s) from rev 5, new revision 6, source=restore)") {
		t.Errorf("unexpected undo output: %q", out)
	}
}

func TestSnapUndoDefaultOneStep(t *testing.T) {
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		switch {
		case r.method == http.MethodGet && r.path == "/executions/98/snapshots":
			writeSnapOK(w, `{"items":[`+
				`{"revision":4,"source":"continue","sha256":"d","size":1,"createdAt":"2026-12-03T00:00:00Z"},`+
				`{"revision":2,"source":"run","sha256":"c","size":1,"createdAt":"2026-12-01T00:00:00Z"}`+
				`],"total":2,"page":1,"pageSize":2}`)
		case r.method == http.MethodPost && r.path == "/executions/98/snapshots/2/restore":
			writeSnapOK(w, `{"executionId":98,"restored":true,"deduped":false,"revision":5,"resetNodes":[]}`)
		default:
			writeSnapErr(w, http.StatusNotFound, "unexpected "+r.method+" "+r.path)
		}
	})
	out, _, err := runSnapCmd(t, newSnapUndoCmd(snapKindExecution), "--id", "98", "--yes")
	if err != nil {
		t.Fatalf("undo default: %v", err)
	}
	for _, r := range reqs() {
		if r.method == http.MethodPost && r.path != "/executions/98/snapshots/2/restore" {
			t.Fatalf("default undo should target rev 2, posted to %s", r.path)
		}
	}
	if !strings.Contains(out, "undo 1 step(s) from rev 4") {
		t.Errorf("unexpected output: %q", out)
	}
}

func TestSnapUndoInsufficientHistory(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapOK(w, `{"items":[{"revision":1,"source":"create","sha256":"a","size":1,"createdAt":"2026-12-01T00:00:00Z"}],"total":1,"page":1,"pageSize":5}`)
	})
	if _, _, err := runSnapCmd(t, newSnapUndoCmd(snapKindWorkflow), "--id", "12", "--steps", "3", "--yes"); err == nil {
		t.Fatal("undo 3 steps with only 1 snapshot should fail")
	} else if !strings.Contains(err.Error(), "cannot undo 3 step(s)") {
		t.Fatalf("unexpected error: %v", err)
	}
	if _, _, err := runSnapCmd(t, newSnapUndoCmd(snapKindWorkflow), "--id", "12", "--steps", "0", "--yes"); err == nil {
		t.Fatal("--steps 0 should be rejected")
	}
}

func TestSnapUndoJSONPassthrough(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		switch {
		case r.method == http.MethodGet && strings.HasSuffix(r.path, "/snapshots"):
			writeSnapOK(w, `{"items":[{"revision":2,"source":"edit","sha256":"b","size":1,"createdAt":"2026-12-02T00:00:00Z"},{"revision":1,"source":"create","sha256":"a","size":1,"createdAt":"2026-12-01T00:00:00Z"}],"total":2,"page":1,"pageSize":2}`)
		case r.method == http.MethodPost && r.path == "/workflows/7/snapshots/1/restore":
			writeSnapOK(w, `{"id":7,"restored":true,"deduped":false,"revision":3}`)
		default:
			writeSnapErr(w, http.StatusNotFound, "unexpected "+r.method+" "+r.path)
		}
	})
	withJSONOutput(t, true)
	out, _, err := runSnapCmd(t, newSnapUndoCmd(snapKindWorkflow), "--id", "7", "--yes")
	if err != nil {
		t.Fatalf("undo --json: %v", err)
	}
	var r struct {
		ID       int64 `json:"id"`
		Restored bool  `json:"restored"`
		Deduped  bool  `json:"deduped"`
		Revision int64 `json:"revision"`
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatalf("not JSON: %v\n%s", err, out)
	}
	if r.ID != 7 || !r.Restored || r.Deduped || r.Revision != 3 {
		t.Errorf("unexpected restore payload: %+v", r)
	}
}

func TestSnapConfirmInteractiveAcceptAndCancel(t *testing.T) {
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapOK(w, `{"id":12,"restored":true,"deduped":false,"revision":4}`)
	})
	oldTTY, oldReader := snapStdinIsTTY, snapStdinReader
	t.Cleanup(func() { snapStdinIsTTY, snapStdinReader = oldTTY, oldReader })

	// 交互确认：输入 y → 放行
	snapStdinIsTTY = func() bool { return true }
	snapStdinReader = bufio.NewReader(strings.NewReader("y\n"))
	if _, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindWorkflow), "--id", "12", "--rev", "3"); err != nil {
		t.Fatalf("interactive y: %v", err)
	}

	// 交互拒绝：输入 n → 取消（无错误、无请求副作用）
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		writeSnapErr(w, http.StatusInternalServerError, "should not be called")
	})
	snapStdinReader = bufio.NewReader(strings.NewReader("n\n"))
	out, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindWorkflow), "--id", "12", "--rev", "3")
	if err != nil {
		t.Fatalf("interactive n should cancel without error, got %v", err)
	}
	_ = out

	// stdin 被判定为终端但读不到输入（cron/CI 把 stdin 指到 /dev/null 的情形）
	// → 必须报错要求 --yes，而不是静默取消让调用方误以为成功
	snapStdinIsTTY = func() bool { return true }
	snapStdinReader = bufio.NewReader(strings.NewReader(""))
	if _, _, err := runSnapCmd(t, newSnapRestoreCmd(snapKindWorkflow), "--id", "12", "--rev", "3"); err == nil || !strings.Contains(err.Error(), "--yes") {
		t.Fatalf("TTY with EOF stdin must demand --yes, got err=%v", err)
	}
}

func TestSnapCommandsRegistered(t *testing.T) {
	// workflow / execution 两组都要挂上五个快照子命令
	for _, tc := range []struct {
		root  *cobra.Command
		kind  string
		names []string
	}{
		{NewWorkflowCmd(), snapKindWorkflow, []string{"history", "show-snap", "diff", "restore", "undo"}},
		{NewExecutionCmd(), snapKindExecution, []string{"history", "show-snap", "diff", "restore", "undo"}},
	} {
		for _, n := range tc.names {
			_, _, err := tc.root.Find([]string{n})
			if err != nil {
				t.Errorf("%s %s not registered: %v", tc.kind, n, err)
			}
		}
	}
}

func TestSnapHelpDoesNotHitServer(t *testing.T) {
	// --help 由 cobra 本地处理，不需要 server（验收口径）
	for _, cmd := range []*cobra.Command{
		newSnapHistoryCmd(snapKindWorkflow), newSnapShowCmd(snapKindWorkflow),
		newSnapDiffCmd(snapKindWorkflow), newSnapRestoreCmd(snapKindWorkflow), newSnapUndoCmd(snapKindWorkflow),
		newSnapHistoryCmd(snapKindExecution), newSnapShowCmd(snapKindExecution),
		newSnapDiffCmd(snapKindExecution), newSnapRestoreCmd(snapKindExecution), newSnapUndoCmd(snapKindExecution),
	} {
		cmd.SetArgs([]string{"--help"})
		if _, _, err := runSnapCmd(t, cmd, "--help"); err != nil {
			t.Errorf("%s --help failed: %v", cmd.Name(), err)
		}
	}
}
