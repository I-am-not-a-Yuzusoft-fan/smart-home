package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// RuntimeSecretStore 抽象加密持久化运行期配置存储（支持跨冷启动保留、7 天未登录过期与重部署自动失效）。
type RuntimeSecretStore interface {
	Get(ctx context.Context, namespace, configKey string) ([]byte, bool, error)
	Put(ctx context.Context, namespace, configKey string, ownerUserID *uuid.UUID, plaintext []byte) error
	Delete(ctx context.Context, namespace, configKey string) error
	TouchUserActivity(ctx context.Context, userID uuid.UUID) error
}

// 每个登录账号独立保存。接口地址固定，个人密钥永远不发往环境变量指定的代理。
type modelSettings struct {
	mu  sync.Mutex
	dir string
}

type personalModel struct {
	Model  string
	APIKey string
}

func (m *modelSettings) path(r *http.Request) string {
	acct, _ := AccountFrom(r.Context()) // requireSession 已验证登录
	return filepath.Join(m.dir, acct.ID.String()+".dat")
}

func (m *modelSettings) read(path string) (*personalModel, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	data, err = unprotectSettings(data)
	if err != nil {
		return nil, err
	}
	var cfg personalModel
	if json.Unmarshal(data, &cfg) != nil || cfg.APIKey == "" || cfg.Model == "" {
		return nil, errors.New("invalid model settings")
	}
	return &cfg, nil
}

func (m *modelSettings) save(path string, cfg personalModel) error {
	data, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	data, err = protectSettings(data)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(m.dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(m.dir, "model-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

// Blue and earlier green binaries always send the legacy slot to DeepSeek.
// Isolate new credentials even when both revisions share a database and epoch.
const providerSlot = ".providers"

func (s *Server) readPersonalModel(r *http.Request) (*personalModel, error) {
	cfg, err := s.readModelSlot(r, providerSlot)
	if err != nil || cfg != nil {
		return cfg, err
	}
	return s.readModelSlot(r, "")
}

func (s *Server) readModelSlot(r *http.Request, slot string) (*personalModel, error) {
	if s.runtimeSecrets != nil {
		acct, ok := AccountFrom(r.Context())
		if !ok {
			return nil, nil
		}
		raw, found, err := s.runtimeSecrets.Get(r.Context(), itemstore.NamespaceButlerModel, acct.ID.String()+slot)
		if err != nil {
			return nil, err
		}
		if !found {
			return nil, nil
		}
		var cfg personalModel
		if json.Unmarshal(raw, &cfg) != nil || cfg.APIKey == "" || cfg.Model == "" {
			return nil, errors.New("invalid model settings")
		}
		return &cfg, nil
	}
	return s.models.read(s.models.path(r) + slot)
}

func (s *Server) savePersonalModel(r *http.Request, cfg personalModel) error {
	slot, previous := "", providerSlot
	if policy.ModelProvider(cfg.Model) != "deepseek" {
		slot, previous = previous, slot
	}
	if err := s.writeModelSlot(r, cfg, slot); err != nil {
		return err
	}
	return s.clearModelSlot(r, previous)
}

func (s *Server) writeModelSlot(r *http.Request, cfg personalModel, slot string) error {
	if s.runtimeSecrets != nil {
		acct, ok := AccountFrom(r.Context())
		if !ok {
			return errors.New("未登录")
		}
		raw, err := json.Marshal(cfg)
		if err != nil {
			return err
		}
		uid := uuid.UUID(acct.ID)
		return s.runtimeSecrets.Put(r.Context(), itemstore.NamespaceButlerModel, acct.ID.String()+slot, &uid, raw)
	}
	return s.models.save(s.models.path(r)+slot, cfg)
}

func (s *Server) clearPersonalModel(r *http.Request) error {
	return errors.Join(s.clearModelSlot(r, ""), s.clearModelSlot(r, providerSlot))
}
func (s *Server) clearModelSlot(r *http.Request, slot string) error {
	if s.runtimeSecrets != nil {
		acct, ok := AccountFrom(r.Context())
		if !ok {
			return nil
		}
		return s.runtimeSecrets.Delete(r.Context(), itemstore.NamespaceButlerModel, acct.ID.String()+slot)
	}
	err := os.Remove(s.models.path(r) + slot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (s *Server) modelFor(r *http.Request) (*policy.LLMClient, bool, error) {
	cfg, err := s.readPersonalModel(r)
	if err != nil {
		return nil, false, err
	}
	if cfg == nil {
		return s.llm, false, nil
	}
	return policy.NewLLMClient(policy.OfficialModel(cfg.Model, cfg.APIKey)), true, nil
}

func (s *Server) GetButlerModel(w http.ResponseWriter, r *http.Request) {
	client, personal, err := s.modelFor(r)
	if err != nil {
		writeError(w, 500, gen.INTERNAL, "无法读取模型配置，请重新保存或清除")
		return
	}
	model := client.Model()
	if model == "" {
		model = policy.DefaultLLMModel
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, gen.ButlerModelStatus{Model: model, Personal: personal, Configured: client.Configured(), Provider: client.Provider(), Vision: client.Vision()})
}

func (s *Server) SaveButlerModel(w http.ResponseWriter, r *http.Request) {
	var body gen.SaveButlerModelJSONBody
	if !decodeJSONBody(w, r, &body) {
		return
	}
	model := string(body.Model)
	if policy.ModelProvider(model) == "" {
		writeError(w, 400, gen.VALIDATIONFAILED, "请选择支持的模型")
		return
	}
	s.models.mu.Lock()
	defer s.models.mu.Unlock()
	key := ""
	if body.ApiKey != nil {
		key = strings.TrimSpace(*body.ApiKey)
	} else if old, err := s.readPersonalModel(r); err == nil && old != nil && policy.ModelProvider(old.Model) == policy.ModelProvider(model) {
		key = old.APIKey
	}
	if len(key) == 0 || len(key) > 512 || strings.IndexFunc(key, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		writeError(w, 400, gen.VALIDATIONFAILED, "请输入当前供应商的 API Key，切换供应商后需重新填写")
		return
	}
	if err := s.savePersonalModel(r, personalModel{Model: model, APIKey: key}); err != nil {
		writeError(w, 500, gen.INTERNAL, "模型配置保存失败")
		return
	}
	s.GetButlerModel(w, r)
}

func (s *Server) ClearButlerModel(w http.ResponseWriter, r *http.Request) {
	s.models.mu.Lock()
	defer s.models.mu.Unlock()
	if err := s.clearPersonalModel(r); err != nil {
		writeError(w, 500, gen.INTERNAL, "模型配置清除失败")
		return
	}
	s.GetButlerModel(w, r)
}
