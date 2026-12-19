//go:build windows

package singleton

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// processMatches 校验 PID 仍存活且其可执行文件就是当前 flowx-studio。
// Windows 不使用 /proc；通过进程句柄等待状态与完整映像路径判断，避免 PID 复用误判。
// PID 文件只由 server 写入，因此按可执行文件判定即可；commandName 仅 Unix 侧用于
// 区分同一二进制的不同子命令，在 Windows 不读取其他进程的命令行。
func processMatches(pid int, _ string) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)

	// 有信号表示进程已退出；仍在运行则等待超时。
	event, err := windows.WaitForSingleObject(h, 0)
	if err != nil || event != uint32(windows.WAIT_TIMEOUT) {
		return false
	}

	self, err := os.Executable()
	if err != nil {
		return false
	}
	exe, err := queryProcessImage(h)
	if err != nil {
		return false
	}
	return exePathMatchesWindows(self, exe)
}

func queryProcessImage(h windows.Handle) (string, error) {
	// 足够容纳常规路径及扩展长度路径。
	buf := make([]uint16, 32768)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return "", err
	}
	return windows.UTF16ToString(buf[:size]), nil
}

// exePathMatchesWindows 按 Windows 语义比较路径：大小写不敏感，统一分隔符与清理路径；
// 路径文本不一致时再用文件身份比较兜底（短路径、符号链接等）。
func exePathMatchesWindows(self, exe string) bool {
	normalize := func(p string) string {
		return filepath.Clean(strings.TrimPrefix(p, `\\?\`))
	}
	a, b := normalize(self), normalize(exe)
	if strings.EqualFold(a, b) {
		return true
	}
	sa, errA := os.Stat(a)
	sb, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(sa, sb)
}

func terminateProcess(pid int) error {
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	return windows.TerminateProcess(h, 1)
}

// Windows 没有 SIGKILL；TerminateProcess 即系统提供的强制终止方式。
func forceKillProcess(pid int) error {
	return terminateProcess(pid)
}
