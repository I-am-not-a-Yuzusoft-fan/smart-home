package api

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// serveStaticSPA 托管构建后的前端静态产物，并对客户端路由回退到 index.html。
// 仅在设置了 STATIC_DIR 时挂载，不影响本地 Vite 开发模式。
func (s *Server) serveStaticSPA(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api" ||
		strings.HasPrefix(r.URL.Path, "/ws/") || r.URL.Path == "/ws" {
		http.NotFound(w, r)
		return
	}
	cleaned := path.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(cleaned, "/")
	if rel != "" {
		candidate := filepath.Join(s.staticDir, filepath.FromSlash(rel))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			if strings.HasPrefix(cleaned, "/assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			http.ServeFile(w, r, candidate)
			return
		}
		if path.Ext(cleaned) != "" {
			http.NotFound(w, r)
			return
		}
	}
	indexPath := filepath.Join(s.staticDir, "index.html")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, indexPath)
}
