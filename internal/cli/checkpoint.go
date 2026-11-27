package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// checkpoint 命令组：推理服务端的显式存档管理（P1）。
// 注意：存档在【推理服务】上（不在 Studio），所以地址/令牌直接指向推理服务
// （默认读 FLOWX_INFER_URL / FLOWX_INFER_TOKEN 环境变量，或 --url/--token）。

type ckptMeta struct {
	Name       string  `json:"name"`
	Kind       string  `json:"kind"`
	SizeBytes  int64   `json:"size_bytes"`
	Note       string  `json:"note"`
	ProducerOp string  `json:"producer_op"`
	Created    float64 `json:"created"`
}

func NewCheckpointCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "checkpoint",
		Short: "Manage inference-server checkpoints (named object archives)",
	}
	cmd.PersistentFlags().String("url", "", "inference server URL (env FLOWX_INFER_URL)")
	cmd.PersistentFlags().String("token", "", "inference server token (env FLOWX_INFER_TOKEN)")
	cmd.AddCommand(
		newCheckpointListCmd(),
		newCheckpointDeleteCmd(),
	)
	return cmd
}

func ckptConn(cmd *cobra.Command) (string, string, error) {
	url, _ := cmd.Flags().GetString("url")
	tok, _ := cmd.Flags().GetString("token")
	if url == "" {
		url = os.Getenv("FLOWX_INFER_URL")
	}
	if tok == "" {
		tok = os.Getenv("FLOWX_INFER_TOKEN")
	}
	if url == "" || tok == "" {
		return "", "", fmt.Errorf("需要 --url/--token 或环境变量 FLOWX_INFER_URL/FLOWX_INFER_TOKEN（推理服务地址与令牌）")
	}
	return strings.TrimRight(url, "/"), tok, nil
}

func ckptReq(method, url, tok, path string) ([]byte, int, error) {
	req, err := http.NewRequest(method, url+path, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return body, resp.StatusCode, nil
}

func newCheckpointListCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List checkpoints on the inference server",
		RunE: func(cmd *cobra.Command, args []string) error {
			url, tok, err := ckptConn(cmd)
			if err != nil {
				return err
			}
			body, code, err := ckptReq(http.MethodGet, url, tok, "/checkpoints")
			if err != nil {
				return err
			}
			if code != 200 {
				return fmt.Errorf("GET /checkpoints -> %d: %s", code, body)
			}
			var resp struct {
				Checkpoints []ckptMeta `json:"checkpoints"`
			}
			if err := json.Unmarshal(body, &resp); err != nil {
				return err
			}
			fmt.Printf("%-24s %-6s %-10s %-28s %s\n", "NAME", "KIND", "SIZE", "PRODUCER", "NOTE")
			for _, c := range resp.Checkpoints {
				fmt.Printf("%-24s %-6s %-10s %-28s %s\n",
					c.Name, c.Kind, humanBytes(c.SizeBytes), c.ProducerOp, c.Note)
			}
			fmt.Printf("\nTotal: %d\n", len(resp.Checkpoints))
			return nil
		},
	}
}

func newCheckpointDeleteCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "delete <name>",
		Short: "Delete a checkpoint",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			url, tok, err := ckptConn(cmd)
			if err != nil {
				return err
			}
			body, code, err := ckptReq(http.MethodDelete, url, tok,
				"/checkpoints/"+args[0])
			if err != nil {
				return err
			}
			if code != 200 {
				return fmt.Errorf("DELETE /checkpoints/%s -> %d: %s", args[0], code, body)
			}
			fmt.Printf("Deleted checkpoint %s\n", args[0])
			return nil
		},
	}
}

func humanBytes(n int64) string {
	switch {
	case n >= 1 << 30:
		return fmt.Sprintf("%.1fG", float64(n)/float64(uint64(1)<<30))
	case n >= 1 << 20:
		return fmt.Sprintf("%.1fM", float64(n)/float64(uint64(1)<<20))
	default:
		return fmt.Sprintf("%dB", n)
	}
}
