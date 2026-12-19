//go:build !windows

package singleton

import (
	"fmt"
	"os"
	"strings"
	"syscall"
)

// processMatches 通过 /proc 校验 PID 对应的可执行文件与命令行。
func processMatches(pid int, commandName string) bool {
	// 优先通过 /proc/<pid>/exe 与当前可执行文件比对，对二进制重命名（如测试构建）健壮
	if self, err := os.Executable(); err == nil {
		if exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); err == nil {
			if !exePathMatches(self, exe) {
				return false
			}
		}
	}
	cmdline, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return false
	}
	cmd := strings.ReplaceAll(string(cmdline), "\x00", " ")
	if commandName != "" && !strings.Contains(cmd, commandName) {
		return false
	}
	return true
}

func terminateProcess(pid int) error {
	p, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return p.Signal(syscall.SIGTERM)
}

func forceKillProcess(pid int) error {
	p, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return p.Signal(syscall.SIGKILL)
}
