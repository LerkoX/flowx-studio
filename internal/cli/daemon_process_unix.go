//go:build !windows

package cli

import (
	"os/exec"
	"syscall"
)

// detachDaemonProcess 让后台服务脱离启动它的终端会话。
func detachDaemonProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
