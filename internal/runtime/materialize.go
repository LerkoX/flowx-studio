package runtime

import (
	"fmt"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// 物化脚本方言。
//
// 节点包在运行前会被「物化」成一条可直接交给执行器的脚本（见 node_expander.go）：
// 建工作目录 → 从资产库拷出节点文件 → 跑入口命令。脚本用哪种方言，取决于
// **脚本最终由谁解释**：
//
//   - docker / k8s：代码在 Linux 容器里跑 → bash（历史行为，保持不变）
//   - local + Windows：宿主机执行器只有 cmd / pwsh 两种 shell → PowerShell
//
// 历史上展开器只生成 bash（mktemp -d / trap / cp / heredoc），于是 Windows 上
// 节点包必然失败：cmd 把 `FLOWX_WORK_DIR=$(mktemp -d ...)` 当成「执行一个叫
// FLOWX_WORK_DIR 的命令」，报「'FLOWX_WORK_DIR' 不是内部或外部命令」——节点代码
// 一行都没跑到。PowerShell 方言补上这条路径（纯 stdlib 的节点包在 Windows 本机
// 即可运行；重依赖节点包仍需 docker 镜像）。
type scriptDialect int

const (
	dialectBash scriptDialect = iota
	dialectPowerShell
)

// pickScriptDialect 决定物化脚本方言：**脚本方言必须匹配真正解释它的那个 shell**。
//
// shell 来自解析出的执行器条目配置（注册实例的 config.shell，或 workflow 内联
// Executors 的 config.shell）。
//
//   - docker / k8s：脚本在 Linux 容器里由 bash 解释 → 恒为 bash（历史行为）
//   - local：看执行器的 shell —— flowx local 执行器只认**字面量** pwsh / powershell
//     （拿 shell 名与这两个字面量比较，决定用 pwsh -Command 还是 cmd /C），
//     命中就生成 PowerShell 脚本，否则生成 bash 脚本（历史行为）
//
// 写成绝对路径（如 C:\Program Files\PowerShell\7\pwsh.exe）不会被执行器识别成
// pwsh（它落到 cmd /C），因此这里也只认字面量。
func pickScriptDialect(executorType, shell string) scriptDialect {
	if executorType != "local" {
	return dialectBash
	}
	switch shellBaseName(effectiveShell(shell)) {
	case "pwsh", "powershell":
	return dialectPowerShell
	}
	return dialectBash
}

// effectiveShell 决定真正解释物化脚本的 shell：配置优先，没配置则按宿主系统探测。
func effectiveShell(configured string) string {
	if s := strings.TrimSpace(configured); s != "" {
		return s
	}
	return detectHostShell()
}

// detectHostShell 按宿主系统探测默认 shell（与 flowx local 执行器同规则）：
// Windows 优先 pwsh → powershell（都没有则 cmd），Unix 优先 bash → sh。
func detectHostShell() string {
	if runtime.GOOS == "windows" {
		for _, name := range []string{"pwsh", "powershell"} {
			if _, err := exec.LookPath(name); err == nil {
				return name
			}
		}
		return "cmd"
	}
	for _, name := range []string{"bash", "sh"} {
		if _, err := exec.LookPath(name); err == nil {
			return name
		}
	}
	return "/bin/sh"
}

// DetectHostShell 暴露给执行器服务：local 执行器的默认 shell 按**系统探测**
// （Windows：pwsh → powershell → cmd；Unix：bash → sh），
// 与物化方言的判定同源，避免「方言按 pwsh、执行器却用 cmd」的错配。
func DetectHostShell() string {
	return detectHostShell()
}

// WindowsLocalShell 返回 Windows 上应写进 local 执行器配置的 shell；
// 非 Windows 返回空串（Unix 保持不配：默认 /bin/sh 解释 bash 脚本）。
func WindowsLocalShell() string {
	if runtime.GOOS != "windows" {
		return ""
	}
	return detectHostShell()
}

// shellBaseName 取 shell 的可执行名（去目录、去 .exe），用于跨平台比较。
func shellBaseName(shell string) string {
	name := strings.ToLower(filepath.Base(strings.TrimSpace(shell)))
	return strings.TrimSuffix(name, ".exe")
}

// materializer 物化脚本生成器（方言相关）。
//
// 调用顺序固定：workspace / assetsDir+copyAsset 或 writeEntry 或 bundledDir
// → runCommand → finish。bash 方言保持历史输出逐字不变。
type materializer interface {
	// workspace 建工作目录并进入（local 执行器：每次执行独立目录，结束即清理）
	workspace()
	// assetsDir 设资产库根目录（FLOWX_ASSETS_DIR）
	assetsDir(dir string)
	// copyAsset 从资产库拷一个文件到工作目录
	copyAsset(rel string)
	// bundledDir 镜像节点：进入镜像内代码目录（docker/k8s）
	bundledDir(dir string)
	// writeEntry 写入口代码（legacy：入口不在资产库时的内联回退）
	writeEntry(name, content string)
	// runCommand 写运行命令（custom 非空时用节点包自定义命令）
	runCommand(language, entry, custom string)
	// finish 收尾（bash 无；PowerShell 补 catch/finally 与退出码）
	finish()
}

// newMaterializer 按方言创建生成器。bash 生成器**不写任何前缀**，
// 保证既有 bash 输出逐字不变（历史测试断言了具体子串）。
//
// workRoot 是节点工作目录的根（PowerShell 方言用；空串表示退回 %TEMP%）。
// 为什么不用 %TEMP%：宿主机可能对临时目录有额外限制（沙箱/ACL），节点物化
// 与执行器子进程都可能建不了目录；放在 Studio 自己的数据目录下最稳
//（执行器进程一定能写自己的数据目录）。
func newMaterializer(d scriptDialect, sb *strings.Builder, workRoot string) materializer {
	if d == dialectPowerShell {
		return newPowerShellMaterializer(sb, workRoot)
	}
	return &bashMaterializer{sb: sb}
}

// ---------------------------------------------------------------------------
// bash 方言（历史行为，逐字保持）
// ---------------------------------------------------------------------------

type bashMaterializer struct{ sb *strings.Builder }

func (m *bashMaterializer) workspace() {
	m.sb.WriteString("FLOWX_WORK_DIR=$(mktemp -d \"${TMPDIR:-/tmp}/flowx-node-XXXXXX\") || exit 1\n")
	m.sb.WriteString("trap 'rm -rf \"$FLOWX_WORK_DIR\"' EXIT\n")
	m.sb.WriteString("cd \"$FLOWX_WORK_DIR\" || exit 1\n")
}

func (m *bashMaterializer) assetsDir(dir string) {
	fmt.Fprintf(m.sb, "FLOWX_ASSETS_DIR=%s\n", shellQuote(dir))
}

func (m *bashMaterializer) copyAsset(rel string) {
	if dir := path.Dir(rel); dir != "." {
		fmt.Fprintf(m.sb, "mkdir -p %s\n", shellQuote(dir))
	}
	fmt.Fprintf(m.sb, "cp \"$FLOWX_ASSETS_DIR/%s\" %s\n", rel, shellQuote(rel))
}

func (m *bashMaterializer) bundledDir(dir string) {
	fmt.Fprintf(m.sb, "cd %s || exit 1\n", shellQuote(dir))
}

func (m *bashMaterializer) writeEntry(name, content string) {
	writeFileHeredoc(m.sb, name, content)
}

func (m *bashMaterializer) runCommand(language, entry, custom string) {
	cmd := custom
	if cmd == "" {
		cmd = defaultRunCommand(language, entry)
	}
	m.sb.WriteString(cmd)
	if !strings.HasSuffix(cmd, "\n") {
		m.sb.WriteString("\n")
	}
}

func (m *bashMaterializer) finish() {}

// ---------------------------------------------------------------------------
// PowerShell 方言（Windows local 执行器）
// ---------------------------------------------------------------------------

// psPythonResolver 解析可用的 Python 解释器。
//
// 顺序：python3 → python；两者都没有再试 py（Windows 的 Store 别名
// %LOCALAPPDATA%\Microsoft\WindowsApps\python*.exe 会被排除——它是打不开解释器的
// 应用执行别名，选中它只会让节点莫名其妙地不启动）。
const psPythonResolver = `$flowxPython = (Get-Command python3 -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike '*WindowsApps*' } | Select-Object -First 1).Source
if (-not $flowxPython) { $flowxPython = (Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike '*WindowsApps*' } | Select-Object -First 1).Source }
if (-not $flowxPython) { Write-Output '[flowx] python interpreter not found in PATH'; exit 127 }
`

type powerShellMaterializer struct {
	sb       *strings.Builder
	workRoot string
}

// newPowerShellMaterializer 写出脚本前缀：兜底退出码 + 工作目录变量 + try 块开头。
//
// 兜底退出码 1：物化中途失败（找不到解释器、拷贝失败等）时不会误报成功。
// 退出码用变量承载，结尾统一 `exit $flowxExit`——`pwsh -Command` 只认**最后一条
// 语句**的结果，finally 块在末尾会把退出码抹成 0，必须显式 exit。
func newPowerShellMaterializer(sb *strings.Builder, workRoot string) *powerShellMaterializer {
	m := &powerShellMaterializer{sb: sb, workRoot: workRoot}
	m.sb.WriteString("$flowxExit = 1\n")
	if workRoot == "" {
		m.sb.WriteString("$flowxWorkRoot = $env:TEMP\n")
	} else {
		m.sb.WriteString(fmt.Sprintf("$flowxWorkRoot = %s\n", psQuote(workRoot)))
	}
	m.sb.WriteString("$flowxWorkDir = Join-Path $flowxWorkRoot ('flowx-node-' + [guid]::NewGuid().ToString('N'))\n")
	m.sb.WriteString("try {\n")
	return m
}

func (m *powerShellMaterializer) workspace() {
	m.sb.WriteString("New-Item -ItemType Directory -Force -Path $flowxWorkRoot -ErrorAction Stop | Out-Null\n")
	m.sb.WriteString("New-Item -ItemType Directory -Force -Path $flowxWorkDir -ErrorAction Stop | Out-Null\n")
	m.sb.WriteString("Set-Location -LiteralPath $flowxWorkDir -ErrorAction Stop\n")
	m.sb.WriteString("$env:FLOWX_WORK_DIR = $flowxWorkDir\n")
}

func (m *powerShellMaterializer) assetsDir(dir string) {
	fmt.Fprintf(m.sb, "$env:FLOWX_ASSETS_DIR = %s\n", psQuote(dir))
}

func (m *powerShellMaterializer) copyAsset(rel string) {
	if dir := path.Dir(rel); dir != "." {
		fmt.Fprintf(m.sb, "New-Item -ItemType Directory -Force -Path %s -ErrorAction Stop | Out-Null\n", psQuote(dir))
	}
	fmt.Fprintf(m.sb, "Copy-Item -LiteralPath (Join-Path $env:FLOWX_ASSETS_DIR %s) -Destination %s -ErrorAction Stop\n",
		psQuote(rel), psQuote(rel))
}

func (m *powerShellMaterializer) bundledDir(dir string) {
	fmt.Fprintf(m.sb, "Set-Location -LiteralPath %s -ErrorAction Stop\n", psQuote(dir))
}

// writeEntry 用 here-string 写入口代码。
//
// here-string 的终止符 '@ 必须位于**行首**，所以本方言脚本一律不缩进。
// 代价：入口代码里出现「以 '@ 开头的行」会提前终止（与 bash heredoc 的
// FLOWX_FILE_EOF 同类风险，节点入口是 Python，命中概率极低）。
func (m *powerShellMaterializer) writeEntry(name, content string) {
	fmt.Fprintf(m.sb, "Set-Content -LiteralPath %s -Value @'\n", psQuote(name))
	m.sb.WriteString(content)
	if !strings.HasSuffix(content, "\n") {
		m.sb.WriteString("\n")
	}
	m.sb.WriteString("'@\n")
}

// runCommand 写运行命令并记录退出码。
//
// custom（节点包自定义 run）原样保留——里面的 {{ Param.x }} 模板由 dag 运行时渲染。
// 默认命令按语言给 Windows 上可用的形态：python 走解释器解析（Windows 上
// python3 未必存在），其余语言沿用同名命令（go / node / ts-node 在 Windows 可用）。
func (m *powerShellMaterializer) runCommand(language, entry, custom string) {
	if custom != "" {
		m.sb.WriteString(custom)
		if !strings.HasSuffix(custom, "\n") {
			m.sb.WriteString("\n")
		}
		m.sb.WriteString("$flowxExit = $LASTEXITCODE\n")
		return
	}
	switch strings.ToLower(language) {
	case "python":
		m.sb.WriteString(psPythonResolver)
		fmt.Fprintf(m.sb, "& $flowxPython %s\n", psQuote(entry))
	case "go":
		fmt.Fprintf(m.sb, "go run %s\n", psQuote(entry))
	case "node", "javascript", "js":
		fmt.Fprintf(m.sb, "node %s\n", psQuote(entry))
	case "typescript", "ts":
		fmt.Fprintf(m.sb, "ts-node %s\n", psQuote(entry))
	case "bash", "sh":
		fmt.Fprintf(m.sb, "bash %s\n", psQuote(entry))
	case "ruby":
		fmt.Fprintf(m.sb, "ruby %s\n", psQuote(entry))
	case "php":
		fmt.Fprintf(m.sb, "php %s\n", psQuote(entry))
	default:
		cmd := defaultRunCommand(language, entry)
		m.sb.WriteString(cmd)
		if !strings.HasSuffix(cmd, "\n") {
			m.sb.WriteString("\n")
		}
	}
	m.sb.WriteString("$flowxExit = $LASTEXITCODE\n")
}

// finish 补 catch/finally 并显式退出。
//
// catch：物化/运行期异常 → 打印原因 + 退出码 1。
// finally：清理工作目录（异常与 exit 都会经过；进程被强杀时不经过，
// 此时残留目录由下次运行的同名目录覆盖，不会无限堆积）。
func (m *powerShellMaterializer) finish() {
	m.sb.WriteString("} catch {\n")
	// 带上行号与出错语句：物化失败时只看「Access denied」很难定位到具体哪一步
	m.sb.WriteString("Write-Output ('[flowx] node materialization failed: ' + $_.Exception.Message + ' (line ' + $_.InvocationInfo.ScriptLineNumber + ': ' + $_.InvocationInfo.Line.Trim() + ')')\n")
	m.sb.WriteString("$flowxExit = 1\n")
	m.sb.WriteString("} finally {\n")
	// 先离开工作目录再删：进程的当前目录就在里面时，Windows 不允许删除该目录
	// （「进程无法访问该文件，因为正被另一进程使用」）——不先离开就会留下垃圾目录。
	m.sb.WriteString("Set-Location -LiteralPath $flowxWorkRoot -ErrorAction SilentlyContinue\n")
	m.sb.WriteString("if ($flowxWorkDir -and (Test-Path -LiteralPath $flowxWorkDir)) {\n")
	m.sb.WriteString("Remove-Item -LiteralPath $flowxWorkDir -Recurse -Force -ErrorAction SilentlyContinue\n")
	m.sb.WriteString("}\n")
	m.sb.WriteString("}\n")
	m.sb.WriteString("exit $flowxExit\n")
}

// psQuote PowerShell 单引号串：内部单引号写成两个（''）。
func psQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}
