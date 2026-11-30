package mijialan

import (
	"encoding/json"
	"os"
	"strings"
)

// TokenStore 是本地未入库凭据的读取入口。
//
// token 不进入 item.attrs、数据库、日志或前端；驱动只按 deviceId 从这里取。
type TokenStore interface {
	Token(deviceID string) (string, bool)
}

// FileTokenStore 从本地 JSON 文件读取 {"<deviceId>": "<token>"}。
//
// 每次读取都重新加载文件，方便演示前编辑而不重启；文件路径由调用方配置，
// 默认落在被 gitignore 的 .cache/ 下。读取失败一律当作“没有 token”，不记日志。
type FileTokenStore struct {
	Path string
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
