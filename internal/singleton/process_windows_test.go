//go:build windows

package singleton

import (
	"os"
	"os/exec"
	"testing"
)

func TestProcessMatchesCurrentProcess(t *testing.T) {
	if !processMatches(os.Getpid(), "") {
		t.Fatal("current process should match itself")
	}
	if processMatches(0, "") || processMatches(-1, "") {
		t.Fatal("invalid pid must not match")
	}
}

func TestProcessMatchesExitedProcess(t *testing.T) {
	cmd := exec.Command("cmd", "/c", "exit", "0")
	if err := cmd.Run(); err != nil {
		t.Fatalf("run short-lived child: %v", err)
	}
	if processMatches(cmd.Process.Pid, "") {
		t.Fatal("exited process must not match")
	}
	if processMatches(0x7ffffff0, "") {
		t.Fatal("nonexistent process must not match")
	}
}

func TestExePathMatchesWindows(t *testing.T) {
	cases := []struct {
		name string
		self string
		exe  string
		want bool
	}{
		{"case insensitive", `C:\Apps\FlowX\flowx-studio.exe`, `c:\apps\flowx\FLOWX-STUDIO.EXE`, true},
		{"extended prefix", `\\?\C:\Apps\flowx-studio.exe`, `C:\Apps\flowx-studio.exe`, true},
		{"mixed separators", `C:\Apps\flowx\flowx-studio.exe`, `C:/Apps/flowx/flowx-studio.exe`, true},
		{"different binary", `C:\Apps\flowx-studio.exe`, `C:\Apps\flowx-studio-old.exe`, false},
	}
	for _, c := range cases {
		if got := exePathMatchesWindows(c.self, c.exe); got != c.want {
			t.Errorf("%s: exePathMatchesWindows(%q, %q) = %v, want %v", c.name, c.self, c.exe, got, c.want)
		}
	}
}
