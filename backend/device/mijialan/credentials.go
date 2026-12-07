package mijialan

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// TokenStore 是本地未入库凭据的读取入口。
//
// token 不进入 item.attrs、数据库、日志或前端；驱动只按 deviceId 从这里取。
type TokenStore interface {
	Token(deviceID string) (string, bool)
}

// WritableTokenStore 允许在扫码绑定时安全地合并写入单台设备的 token。
type WritableTokenStore interface {
	TokenStore
	SetToken(deviceID, token string) error
}

// FileTokenStore 从本地 JSON 文件读取 {"<deviceId>": "<token>"}。
//
// 每次读取都重新加载文件，方便演示前编辑而不重启；文件路径由调用方配置，
// 默认落在被 gitignore 的 .cache/ 下。读取失败一律当作“没有 token”，不记日志。
type FileTokenStore struct {
	Path string
	mu   sync.Mutex
}

// NewFileTokenStore 指向一个本机未入库的凭据文件。
func NewFileTokenStore(path string) *FileTokenStore {
	return &FileTokenStore{Path: path}
}

func (s *FileTokenStore) Token(deviceID string) (string, bool) {
	if s == nil || strings.TrimSpace(s.Path) == "" {
		return "", false
	}
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.Path)
	if err != nil {
		return "", false
	}
	var tokens map[string]string
	if err := json.Unmarshal(raw, &tokens); err != nil {
		return "", false
	}
	token := strings.TrimSpace(tokens[deviceID])
	if token == "" {
		return "", false
	}
	return token, true
}

// SetToken 原子地把单台设备的 32 位十六进制 token 合并写入本地未入库凭据文件，保留已有其他条目并强制 0600 权限。
func (s *FileTokenStore) SetToken(deviceID, token string) error {
	if s == nil || strings.TrimSpace(s.Path) == "" {
		return errors.New("凭据文件路径为空")
	}
	deviceID = strings.TrimSpace(deviceID)
	token = strings.TrimSpace(token)
	if deviceID == "" || token == "" {
		return errors.New("deviceId 与 token 不能为空")
	}
	if decoded, err := hex.DecodeString(token); err != nil || len(decoded) != 16 {
		return errors.New("miIO token 必须是 32 位十六进制字符串")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	tokens := make(map[string]string)
	if raw, err := os.ReadFile(s.Path); err == nil {
		if len(strings.TrimSpace(string(raw))) > 0 {
			if err := json.Unmarshal(raw, &tokens); err != nil {
				return fmt.Errorf("现有凭据文件格式损坏，拒绝覆盖: %w", err)
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tokens[deviceID] = token

	dir := filepath.Dir(s.Path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := restrictCredentialPath(dir, 0o700); err != nil {
		return fmt.Errorf("限制凭据目录访问失败: %w", err)
	}
	encoded, err := json.MarshalIndent(tokens, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')

	tmp, err := os.CreateTemp(dir, ".mijia-cred-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	// Apply access controls before writing any secret bytes. On Windows, chmod
	// does not provide Unix-style owner-only permissions.
	if err := restrictCredentialPath(tmpName, 0o600); err != nil {
		cleanup()
		return fmt.Errorf("限制凭据文件访问失败: %w", err)
	}
	if _, err := tmp.Write(encoded); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, s.Path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return restrictCredentialPath(s.Path, 0o600)
}
