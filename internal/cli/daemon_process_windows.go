//go:build windows

package cli

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// detachDaemonProcess 让后台服务不依赖启动它的终端或控制台窗口。
// Windows 没有 setsid：使用独立进程组 + 分离控制台，并隐藏子进程窗口。
func detachDaemonProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS,
	}
}
