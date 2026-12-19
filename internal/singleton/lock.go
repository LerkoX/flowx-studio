package singleton

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// FindRunning 读取 pidFile 并校验对应进程是否为匹配 commandName 的存活进程。
// 供 daemon 管理命令（server stop/status）复用，不改变锁状态。
func FindRunning(pidFile string, commandName string) (pid int, running bool) {
	l := &Lock{pidFile: pidFile, commandName: commandName}
	return l.readExisting()
}

// TerminateProcess 请求终止指定进程。
// Unix 发送 SIGTERM；Windows 使用 TerminateProcess（Windows 无 POSIX SIGTERM）。
// 调用方负责等待进程退出；需要强制终止时由 Lock.kill 调用平台对应的强杀实现。
func TerminateProcess(pid int) error {
	if pid <= 0 {
		return fmt.Errorf("invalid pid %d", pid)
	}
	return terminateProcess(pid)
}

// Lock 进程级单例锁，通过 PID 文件实现
type Lock struct {
	pidFile     string
	commandName string
}

// New 创建单例锁
// commandName 用于匹配已有进程命令行中的子命令，避免误杀其他子命令进程
func New(pidFile string, commandName string) *Lock {
	return &Lock{pidFile: pidFile, commandName: commandName}
}

// Acquire 获取锁。如果已有同子命令实例在运行，会终止它。
func (l *Lock) Acquire() error {
	if err := os.MkdirAll(filepath.Dir(l.pidFile), 0755); err != nil {
		return fmt.Errorf("failed to create pid dir: %w", err)
	}

	if pid, running := l.readExisting(); running {
		if err := l.kill(pid); err != nil {
			return fmt.Errorf("failed to kill existing process %d: %w", pid, err)
		}
	}

	return os.WriteFile(l.pidFile, []byte(strconv.Itoa(os.Getpid())), 0644)
}

// Release 释放锁
func (l *Lock) Release() error {
	if _, err := os.Stat(l.pidFile); err != nil {
		return nil
	}
	return os.Remove(l.pidFile)
}

func (l *Lock) readExisting() (int, bool) {
	data, err := os.ReadFile(l.pidFile)
	if err != nil {
		return 0, false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		return 0, false
	}
	return pid, l.isRunning(pid)
}

func (l *Lock) isRunning(pid int) bool {
	return processMatches(pid, l.commandName)
}

// exePathMatches 比对进程 exe 路径与当前可执行文件路径（Unix 路径区分大小写）。
// 运行中二进制被替换（热升级，如 mv 新二进制覆盖旧文件）后，
// /proc/<pid>/exe 的 readlink 结果会带 " (deleted)" 后缀指向旧 inode，
// 剥除后缀后比较，否则升级后 server stop/status 会把存活进程误判为未运行。
func exePathMatches(self, exe string) bool {
	return exe == self || strings.TrimSuffix(exe, " (deleted)") == self
}

func (l *Lock) kill(pid int) error {
	if err := terminateProcess(pid); err != nil {
		return err
	}

	for i := 0; i < 50; i++ {
		if !l.isRunning(pid) {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}

	return forceKillProcess(pid)
}
