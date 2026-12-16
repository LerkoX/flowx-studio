package cli

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func sampleExecutionSnapshot() string {
	return `Name: demo
Executors:
  local:
    type: local
    config:
      pty: true
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    name: 上游
    config:
      nodeRef: echo-node@1.0.0
      executor: local
      params:
        text: hello
  B:
    name: 下游
    config:
      nodeRef: echo-node@1.0.0
      executor: local
      params:
        text: world
Param:
  service_url: http://127.0.0.1:9999
  service_token: tok123
`
}

func TestApplyAddNodeSetParamConnect(t *testing.T) {
	doc, err := parseSnapshotDoc(sampleExecutionSnapshot())
	if err != nil {
		t.Fatal(err)
	}
	added, err := applyAddNodeToDoc(doc, struct {
		ID, Ref, Name, Executor string
		Params                  map[string]string
		After                   string
		EdgeFrom, EdgeTo        []string
	}{
		ID: "C", Ref: "echo-node@1.0.0", Name: "新节点", Executor: "",
		Params: map[string]string{"x": "1"}, After: "B",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(added) == 0 {
		t.Fatalf("expected edges added")
	}
	nodes := doc["Nodes"].(map[string]interface{})
	cn, ok := nodes["C"].(map[string]interface{})
	if !ok {
		t.Fatalf("node C missing")
	}
	cfg := cn["config"].(map[string]interface{})
	if cfg["executor"] != "local" {
		t.Fatalf("default executor = %v, want local", cfg["executor"])
	}
	if cfg["params"].(map[string]interface{})["x"] != "1" {
		t.Fatalf("param not set: %#v", cfg["params"])
	}
	if _, err := applyAddNodeToDoc(doc, struct {
		ID, Ref, Name, Executor string
		Params                  map[string]string
		After                   string
		EdgeFrom, EdgeTo        []string
	}{ID: "C", Ref: "echo-node@1.0.0"}); err == nil {
		t.Fatalf("duplicate node should fail")
	}

	if err := applySetParamsToDoc(doc, "B", map[string]string{"text": "changed", "n": "3"}); err != nil {
		t.Fatal(err)
	}
	bp := nodes["B"].(map[string]interface{})["config"].(map[string]interface{})["params"].(map[string]interface{})
	if bp["text"] != "changed" || bp["n"] != "3" {
		t.Fatalf("set-param failed: %#v", bp)
	}

	binding, err := applyConnectToDoc(doc, "A.image", "B.image")
	if err != nil {
		t.Fatal(err)
	}
	if binding != "{{ A.image }}" {
		t.Fatalf("binding=%q", binding)
	}
	if bp["image"] != "{{ A.image }}" {
		t.Fatalf("connect did not set param: %#v", bp)
	}
	g, _ := graphText(doc)
	if !strings.Contains(g, "A --> B") {
		t.Fatalf("connect missing graph edge:\n%s", g)
	}
}

func TestParseMetadataOutputsFlexible(t *testing.T) {
	rawJSON := json.RawMessage(`"{\"error\":\"x\",\"metadata\":{\"Gen.image\":\"abc\",\"Gen.seed\":\"42\"}}"`)
	m := parseMetadataOutputs(rawJSON)
	if m["Gen.image"] != "abc" || m["Gen.seed"] != "42" {
		t.Fatalf("parsed=%#v", m)
	}
	// direct nested object
	rawJSON2 := json.RawMessage(`{"metadata":{"A.video":"vid"}}`)
	if got := parseMetadataOutputs(rawJSON2); got["A.video"] != "vid" {
		t.Fatalf("direct object parse failed: %#v", got)
	}
	// empty / invalid
	if len(parseMetadataOutputs(json.RawMessage(`null`))) != 0 {
		t.Fatalf("null should be empty")
	}
}

func TestObjectKindFromMetadataKey(t *testing.T) {
	cases := map[string]string{
		"Gen.image": "image", "LoadBg.image": "image",
		"Gen.video": "video", "Gen.audio": "audio",
		"TelaLora.lora": "", "Gen.seed": "",
	}
	for k, want := range cases {
		got, ok := objectKindFromMetadataKey(k)
		if want == "" {
			if ok {
				t.Fatalf("%s should not be object kind, got %s", k, got)
			}
		} else if !ok || got != want {
			t.Fatalf("%s => (%q,%v), want %q", k, got, ok, want)
		}
	}
}

func TestPinCurrentUnpinCommands(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FLOWX_STUDIO_DATA_DIR", dir)
	_, reqs := newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.method == http.MethodGet && r.path == "/executions/12" {
			writeSnapOK(w, `{"id":12,"workflowId":5,"status":"success"}`)
			return
		}
		writeSnapErr(w, 404, "not found")
	})
	execCmd := NewExecutionCmd()

	out, _, err := runSnapCmd(t, execCmd, "pin", "--id", "12")
	if err != nil {
		t.Fatalf("pin: %v", err)
	}
	if !strings.Contains(out, "pinned execution 12") {
		t.Fatalf("unexpected pin output: %q", out)
	}
	if _, err := os.Stat(dir + "/pinned_execution.json"); err != nil {
		t.Fatalf("pin file missing: %v", err)
	}
	out, _, err = runSnapCmd(t, execCmd, "current")
	if err != nil {
		t.Fatalf("current: %v", err)
	}
	if !strings.Contains(out, "pinned execution 12") || !strings.Contains(out, "status=success") {
		t.Fatalf("unexpected current output: %q", out)
	}
	// pinned id used when --id omitted
	out, _, err = runSnapCmd(t, execCmd, "yaml")
	if err == nil {
		t.Fatalf("expected yaml missing snapshot error from mock, got output %q", out)
	}
	// yaml call should have hit /executions/12/yaml
	var sawYAML bool
	for _, r := range reqs() {
		if r.path == "/executions/12/yaml" {
			sawYAML = true
		}
	}
	if !sawYAML {
		t.Fatalf("yaml command did not resolve pinned execution id: %#v", reqs())
	}
	out, _, err = runSnapCmd(t, execCmd, "unpin")
	if err != nil {
		t.Fatalf("unpin: %v", err)
	}
	if !strings.Contains(out, "unpinned execution 12") {
		t.Fatalf("unexpected unpin output: %q", out)
	}
	if _, err := os.Stat(dir + "/pinned_execution.json"); !os.IsNotExist(err) {
		t.Fatalf("pin file still exists")
	}
}

func TestAddNodeAndSetParamSubmitSnapshot(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FLOWX_STUDIO_DATA_DIR", dir)
	var posted map[string]interface{}
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		switch {
		case r.method == http.MethodGet && r.path == "/executions/12":
			writeSnapOK(w, `{"id":12,"workflowId":5,"status":"success"}`)
		case r.method == http.MethodGet && r.path == "/executions/12/yaml":
			b, _ := json.Marshal(map[string]interface{}{"yaml": sampleExecutionSnapshot(), "hasSnapshot": true})
			writeSnapOK(w, string(b))
		case r.method == http.MethodGet && r.path == "/executions/12/nodes":
			writeSnapOK(w, `[{"nodeId":"A","status":"success"},{"nodeId":"B","status":"pending"}]`)
		case r.method == http.MethodPost && r.path == "/executions/12/continue":
			_ = json.Unmarshal([]byte(r.body), &posted)
			writeSnapOK(w, `{"executionId":12,"updated":true}`)
		default:
			writeSnapErr(w, 404, "not found: "+r.method+" "+r.path)
		}
	})
	execCmd := NewExecutionCmd()
	if _, _, err := runSnapCmd(t, execCmd, "pin", "--id", "12"); err != nil {
		t.Fatalf("pin: %v", err)
	}
	out, _, err := runSnapCmd(t, execCmd, "add-node",
		"--node", "C", "--ref", "echo-node@1.0.0", "--param", "x=1", "--edge-from", "A")
	if err != nil {
		t.Fatalf("add-node: %v", err)
	}
	if !strings.Contains(out, "added node C") {
		t.Fatalf("add-node output: %q", out)
	}
	if posted == nil || posted["run"] != false {
		t.Fatalf("POST body run flag missing/false: %#v", posted)
	}
	yamlText, _ := posted["yaml"].(string)
	var doc map[string]interface{}
	if err := yaml.Unmarshal([]byte(yamlText), &doc); err != nil {
		t.Fatalf("posted yaml invalid: %v", err)
	}
	if _, ok := doc["Nodes"].(map[string]interface{})["C"]; !ok {
		t.Fatalf("posted yaml missing node C")
	}
	if !strings.Contains(doc["Graph"].(string), "A --> C") {
		t.Fatalf("posted graph missing edge:\n%s", doc["Graph"])
	}

	// set-param on SUCCESS node should be refused before POST
	posted = nil
	_, _, err = runSnapCmd(t, execCmd, "set-param", "--id", "12", "--node", "A", "--param", "text=x")
	if err == nil || !strings.Contains(err.Error(), "reset it first") {
		t.Fatalf("expected success-node refusal, got %v", err)
	}
	if posted != nil {
		t.Fatalf("should not POST when node is success")
	}
	// set-param on pending node works
	posted = nil
	if _, _, err := runSnapCmd(t, execCmd, "set-param", "--id", "12", "--node", "B", "--param", "text=bye"); err != nil {
		t.Fatalf("set-param B: %v", err)
	}
	if posted == nil {
		t.Fatalf("set-param did not POST")
	}
	yamlText, _ = posted["yaml"].(string)
	if !strings.Contains(yamlText, "bye") {
		t.Fatalf("posted yaml missing new param value")
	}

	// connect
	posted = nil
	if _, _, err := runSnapCmd(t, execCmd, "connect", "--id", "12", "--from", "A.image", "--to", "B.image"); err != nil {
		t.Fatalf("connect: %v", err)
	}
	yamlText, _ = posted["yaml"].(string)
	if !strings.Contains(yamlText, "{{ A.image }}") {
		t.Fatalf("posted yaml missing binding:\n%s", yamlText)
	}

	// running execution refuses snapshot edit
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		if r.method == http.MethodGet && r.path == "/executions/99" {
			writeSnapOK(w, `{"id":99,"workflowId":5,"status":"running"}`)
			return
		}
		writeSnapErr(w, 404, "not found")
	})
	_, _, err = runSnapCmd(t, NewExecutionCmd(), "add-node", "--id", "99", "--node", "X", "--ref", "echo-node@1.0.0")
	if err == nil || !strings.Contains(err.Error(), "requires a finished execution") {
		t.Fatalf("expected running refusal, got %v", err)
	}
}

func TestDoctorFindsExpiredObject(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FLOWX_STUDIO_DATA_DIR", dir)
	objID := strings.Repeat("a", 32)
	_, _ = newSnapMock(t, func(w http.ResponseWriter, r snapRequest) {
		switch {
		case r.method == http.MethodGet && r.path == "/executions/12":
			meta := fmt.Sprintf(`{"metadata":{"Gen.image":"%s","Gen.seed":"42"}}`, objID)
			mb, _ := json.Marshal(meta)
			writeSnapOK(w, fmt.Sprintf(`{"id":12,"workflowId":5,"status":"success","metadata":%s}`, mb))
		case r.method == http.MethodGet && r.path == "/executions/12/yaml":
			b, _ := json.Marshal(map[string]interface{}{"yaml": sampleExecutionSnapshot(), "hasSnapshot": true})
			writeSnapOK(w, string(b))
		default:
			writeSnapErr(w, 404, "not found")
		}
	})
	infer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/images/") {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(200)
	}))
	defer infer.Close()

	out, _, err := runSnapCmd(t, NewExecutionCmd(), "doctor", "--id", "12",
		"--service-url", infer.URL, "--service-token", "t")
	if err == nil || !strings.Contains(err.Error(), "expired object") {
		t.Fatalf("expected expired object error, got %v out=%q", err, out)
	}
	if !strings.Contains(out, "expired") || !strings.Contains(out, "Gen.image") {
		t.Fatalf("doctor output missing expired detail: %q", out)
	}

	// alive object -> success
	alive := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		_, _ = w.Write([]byte("x"))
	}))
	defer alive.Close()
	out, _, err = runSnapCmd(t, NewExecutionCmd(), "doctor", "--id", "12",
		"--service-url", alive.URL, "--service-token", "t")
	if err != nil {
		t.Fatalf("doctor alive failed: %v out=%q", err, out)
	}
	if !strings.Contains(out, "[ok]") {
		t.Fatalf("doctor alive output: %q", out)
	}
}
