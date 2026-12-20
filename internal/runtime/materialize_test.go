package runtime

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/model"
)

func TestPickScriptDialect(t *testing.T) {
	cases := []struct {
		name  string
		exec  string
		shell string
		want  scriptDialect
	}{
		{name: "local pwsh", exec: "local", shell: "pwsh", want: dialectPowerShell},
		{name: "local powershell", exec: "local", shell: "powershell", want: dialectPowerShell},
		{name: "local pwsh 大小写/空白", exec: "local", shell: " PWSH ", want: dialectPowerShell},
		{name: "local 未配置 shell → bash（历史行为）", exec: "local", shell: "", want: dialectBash},
		{name: "local cmd → bash（历史行为）", exec: "local", shell: "cmd", want: dialectBash},
		{name: "local 绝对路径 → bash（执行器只认字面量）", exec: "local", shell: `C:\Program Files\PowerShell\7\pwsh.exe`, want: dialectBash},
		{name: "docker 容器内恒为 bash", exec: "docker", shell: "", want: dialectBash},
		{name: "docker + pwsh 仍是 bash（容器里是 bash）", exec: "docker", shell: "pwsh", want: dialectBash},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := pickScriptDialect(tc.exec, tc.shell); got != tc.want {
				t.Errorf("dialect = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestExpandNode_PowerShellDialectAssetBootstrap(t *testing.T) {
	assetDir := filepath.Join("C:", "data", "assets", "nodes", "asset-node@1.0.0")
	pkg := &model.NodePackage{
		Name:     "asset-node",
		Language: "python",
		Entry:    "main.py",
	}
	node := newTestNode(pkg)
	node.AssetDir = assetDir
	node.FileAssets = map[string]model.NodeFileAsset{
		"main.py":           {SHA256: "a", Size: 10, Kind: "runtime"},
		"lib/helper.py":     {SHA256: "b", Size: 10, Kind: "runtime"},
		"ui/node-widget.js": {SHA256: "c", Size: 999999, Kind: "ui"},
	}

	cfg, err := expandNodeWithDialect(node, "local", dialectPowerShell)
	if err != nil {
		t.Fatalf("expand failed: %v", err)
	}
	run := cfg.Steps[0].Run

	workRoot := nodeWorkRoot(node)
	if workRoot == "" {
		t.Fatalf("nodeWorkRoot should derive the data dir from the asset dir")
	}
	wants := []string{
		"$flowxWorkRoot = " + psQuote(workRoot),
		"$flowxWorkDir = Join-Path $flowxWorkRoot ('flowx-node-' + [guid]::NewGuid().ToString('N'))",
		"try {",
		"New-Item -ItemType Directory -Force -Path $flowxWorkRoot -ErrorAction Stop",
		"New-Item -ItemType Directory -Force -Path $flowxWorkDir -ErrorAction Stop",
		"Set-Location -LiteralPath $flowxWorkDir -ErrorAction Stop",
		"$env:FLOWX_ASSETS_DIR = " + psQuote(assetDir),
		"New-Item -ItemType Directory -Force -Path 'lib' -ErrorAction Stop",
		"Copy-Item -LiteralPath (Join-Path $env:FLOWX_ASSETS_DIR 'main.py') -Destination 'main.py' -ErrorAction Stop",
		"Copy-Item -LiteralPath (Join-Path $env:FLOWX_ASSETS_DIR 'lib/helper.py') -Destination 'lib/helper.py' -ErrorAction Stop",
		"Get-Command python3 -CommandType Application",
		"& $flowxPython 'main.py'",
		"$flowxExit = $LASTEXITCODE",
		"} finally {",
		"Set-Location -LiteralPath $flowxWorkRoot -ErrorAction SilentlyContinue",
		"Remove-Item -LiteralPath $flowxWorkDir -Recurse -Force -ErrorAction SilentlyContinue",
		"exit $flowxExit",
	}
	for _, want := range wants {
		if !strings.Contains(run, want) {
			t.Errorf("missing %q in run:\n%s", want, run)
		}
	}

	// bash 构件不得出现在 PowerShell 方言里
	for _, forbidden := range []string{"mktemp", "trap 'rm -rf", "FLOWX_FILE_EOF", "cp \"$FLOWX_ASSETS_DIR", "mkdir -p"} {
		if strings.Contains(run, forbidden) {
			t.Errorf("bash construct %q must not appear in PowerShell dialect, run:\n%s", forbidden, run)
		}
	}
	// ui 资产不进执行链路
	if strings.Contains(run, "node-widget.js") {
		t.Errorf("ui asset must not be materialized, run:\n%s", run)
	}
	// here-string 终止符必须在行首（PowerShell 语法要求）
	for _, line := range strings.Split(run, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "'@") && line != "'@" {
			t.Errorf("here-string terminator must start the line, got %q", line)
		}
	}
}

func TestExpandNode_PowerShellDialectInlineEntry(t *testing.T) {
	pkg := &model.NodePackage{
		Name:     "inline-node",
		Language: "python",
		Entry:    "main.py",
	}
	node := newTestNode(pkg)
	node.Code = "print('hi')\n"

	cfg, err := expandNodeWithDialect(node, "local", dialectPowerShell)
	if err != nil {
		t.Fatalf("expand failed: %v", err)
	}
	run := cfg.Steps[0].Run
	if !strings.Contains(run, "Set-Content -LiteralPath 'main.py' -Value @'") {
		t.Errorf("expected here-string entry write, run:\n%s", run)
	}
	if !strings.Contains(run, "print('hi')") {
		t.Errorf("expected entry content, run:\n%s", run)
	}
	if strings.Contains(run, "FLOWX_FILE_EOF") {
		t.Errorf("bash heredoc must not appear, run:\n%s", run)
	}
}

func TestExpandNode_BashDialectUnchanged(t *testing.T) {
	pkg := &model.NodePackage{
		Name:     "asset-node",
		Language: "python",
		Entry:    "main.py",
	}
	node := newTestNode(pkg)
	node.AssetDir = "/data/assets/nodes/asset-node@1.0.0"
	node.FileAssets = map[string]model.NodeFileAsset{
		"main.py": {SHA256: "a", Size: 10, Kind: "runtime"},
	}

	cfg, err := expandNodeWithDialect(node, "local", dialectBash)
	if err != nil {
		t.Fatalf("expand failed: %v", err)
	}
	run := cfg.Steps[0].Run

	// 历史 bash 输出逐字保持
	wants := []string{
		`FLOWX_WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/flowx-node-XXXXXX") || exit 1`,
		`trap 'rm -rf "$FLOWX_WORK_DIR"' EXIT`,
		`cd "$FLOWX_WORK_DIR" || exit 1`,
		`FLOWX_ASSETS_DIR='/data/assets/nodes/asset-node@1.0.0'`,
		`cp "$FLOWX_ASSETS_DIR/main.py" 'main.py'`,
		"python3 main.py",
	}
	for _, want := range wants {
		if !strings.Contains(run, want) {
			t.Errorf("missing %q in run:\n%s", want, run)
		}
	}
	// PowerShell 构件不得污染 bash 输出
	for _, forbidden := range []string{"flowxWorkDir", "Copy-Item", "exit $flowxExit", "$LASTEXITCODE"} {
		if strings.Contains(run, forbidden) {
			t.Errorf("PowerShell construct %q must not appear in bash dialect, run:\n%s", forbidden, run)
		}
	}
}
