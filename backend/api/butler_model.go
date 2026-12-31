package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	Revision string `json:",omitempty"`
	Model    string
	APIKey   string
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

var providerDefaults = []string{policy.DefaultLLMModel, "gpt-4.1-mini", "gemini-3.1-flash-lite"}

func credentialSlot(provider string) (string, bool) {
	switch provider {
	case "deepseek":
		return "", true
	case "openai", "gemini":
		return ".key-" + provider, true
	default:
		return "", false
	}
}

func (s *Server) readProvider(r *http.Request, provider string) (*personalModel, error) {
	slot, ok := credentialSlot(provider)
	if !ok {
		return nil, nil
	}
	cfg, err := s.readModelSlot(r, slot)
	if err != nil {
		return nil, err
	}
	if cfg != nil {
		if policy.ModelProvider(cfg.Model) != provider {
			return nil, errors.New("credential scope mismatch")
		}
		return cfg, nil
	}
	if slot != "" {
		// Old green used a shared slot for OpenAI or Gemini.
		prev, err := s.readModelSlot(r, providerSlot)
		if err != nil || (prev != nil && policy.ModelProvider(prev.Model) == provider) {
			return prev, err
		}
	}
	return nil, nil
}

func (s *Server) readPersonalModel(r *http.Request) (*personalModel, error) {
	for _, model := range providerDefaults {
		if cfg, err := s.readProvider(r, policy.ModelProvider(model)); err != nil || cfg != nil {
			return cfg, err
		}
	}
	return nil, nil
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
	// A random revision, independent of the credential, is safe to return
	// to the same account. Older encrypted entries stay readable.
	cfg.Revision = uuid.NewString()
	provider := policy.ModelProvider(cfg.Model)
	slot, ok := credentialSlot(provider)
	if !ok {
		return errors.New("unknown model")
	}
	if err := s.writeModelSlot(r, cfg, slot); err != nil {
		return err
	}
	return s.clearLegacyProvider(r, provider)
}

func (s *Server) clearLegacyProvider(r *http.Request, provider string) error {
	if provider == "deepseek" {
		return nil
	}
	prev, err := s.readModelSlot(r, providerSlot)
	if err != nil || prev == nil || policy.ModelProvider(prev.Model) != provider {
		return err
	}
	return s.clearModelSlot(r, providerSlot)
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
	var err error
	for _, model := range providerDefaults {
		slot, _ := credentialSlot(policy.ModelProvider(model))
		err = errors.Join(err, s.clearModelSlot(r, slot))
	}
	return errors.Join(err, s.clearModelSlot(r, providerSlot))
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
	selection, err := s.selectedModel(r, "", "", nil, "")
	return selection.LLMClient, selection.revision != "", err
}

func (cfg *personalModel) version() string {
	if cfg == nil {
		return ""
	}
	if cfg.Revision == "" {
		return "prior"
	}
	return cfg.Revision
}

// Capture the actual revision even for an older client which did not send it.
// Keep the chosen client for the entire tool chain. A second request, tab or
// browser can rotate credentials while an upstream request is in flight.
type boundModel struct {
	*policy.LLMClient
	provider string
	revision string
}

func (m boundModel) current(s *Server, r *http.Request) bool {
	var cfg *personalModel
	var err error
	if m.provider == "" {
		cfg, err = s.readPersonalModel(r)
	} else {
		cfg, err = s.readProvider(r, m.provider)
	}
	return err == nil && cfg.version() == m.revision
}

func (s *Server) selectedModel(r *http.Request, provider, model string, personal *bool, expectedRevision string) (boundModel, error) {
	implicit := provider == "" && model == "" && personal == nil && expectedRevision == ""
	stale := errors.New("model selection no longer available")
	if !implicit && (provider == "" || model == "" || provider != "custom" && policy.ModelProvider(model) != provider) {
		return boundModel{}, stale
	}
	var cfg *personalModel
	var err error
	if implicit {
		cfg, err = s.readPersonalModel(r)
	} else {
		cfg, err = s.readProvider(r, provider)
	}
	if err != nil {
		return boundModel{}, err
	}
	if (expectedRevision != "" && expectedRevision != cfg.version()) || (personal != nil && *personal != (cfg != nil)) {
		return boundModel{}, stale
	}
	client := s.llm
	if cfg != nil {
		if implicit {
			model = cfg.Model
		}
		client = policy.NewLLMClient(policy.OfficialModel(model, cfg.APIKey))
	} else if !implicit {
		client = s.llm.SelectVersion(provider, model)
		if client == nil {
			return boundModel{}, stale
		}
	}
	return boundModel{client, provider, cfg.version()}, nil
}

func modelStatus(c *policy.LLMClient, personal bool) gen.ButlerModelStatus {
	models := policy.VisionModels(c.Provider())
	window, bytes := policy.ConversationBudget(c.Provider(), c.Model())
	status := gen.ButlerModelStatus{Model: c.Model(), Provider: c.Provider(), Configured: c.Configured(), Personal: personal, Vision: c.Vision(), VisionModels: &models, HistoryBytes: &bytes}
	if window > 0 {
		status.ContextTokens = &window
	}
	return status
}

func (s *Server) GetButlerModel(w http.ResponseWriter, r *http.Request) {
	var options []gen.ButlerModelStatus
	var active gen.ButlerModelStatus
	for _, model := range providerDefaults {
		p := policy.ModelProvider(model)
		cfg, err := s.readProvider(r, p)
		if err != nil {
			writeError(w, 500, gen.INTERNAL, "无法读取模型配置，请重新保存或清除")
			return
		}
		opt := modelStatus(policy.NewLLMClient(policy.OfficialModel(model, "")), false)
		if cfg != nil {
			opt = modelStatus(policy.NewLLMClient(policy.OfficialModel(cfg.Model, cfg.APIKey)), true)
			version := cfg.version()
			opt.KeyRevision = &version
			if !active.Personal {
				active = opt
			}
		} else if s.llm.Configured() && s.llm.Provider() == p {
			opt = modelStatus(s.llm, false)
		}
		options = append(options, opt)
	}
	if s.llm.Configured() && s.llm.Provider() == "custom" {
		options = append(options, modelStatus(s.llm, false))
	}
	if !active.Personal {
		active = options[0]
		if s.llm.Configured() {
			active = modelStatus(s.llm, false)
		}
	}
	active.Providers = &options
	// A non-credential namespace lets the same tab resume after a reload,
	// without ever exposing the login session ID or resurrecting a new login.
	if sid, _ := r.Context().Value(sessionKey{}).(string); sid != "" {
		sum := sha256.Sum256([]byte("butler-chat-v1/" + sid))
		scope := hex.EncodeToString(sum[:16])
		active.ChatScope = &scope
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, active)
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
	} else if old, err := s.readProvider(r, policy.ModelProvider(model)); err == nil && old != nil {
		key = old.APIKey
	}
	if len(key) == 0 || len(key) > 512 || strings.IndexFunc(key, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		writeError(w, 400, gen.VALIDATIONFAILED, "请输入该供应商有效的 API Key")
		return
	}
	if err := s.savePersonalModel(r, personalModel{Model: model, APIKey: key}); err != nil {
		writeError(w, 500, gen.INTERNAL, "模型配置保存失败")
		return
	}
	s.GetButlerModel(w, r)
}

func (s *Server) ClearButlerModel(w http.ResponseWriter, r *http.Request, params gen.ClearButlerModelParams) {
	s.models.mu.Lock()
	defer s.models.mu.Unlock()
	var err error
	if params.Provider == nil {
		if r.URL.RawQuery != "" {
			writeError(w, 400, gen.VALIDATIONFAILED, "清除密钥的参数无效")
			return
		}
		err = s.clearPersonalModel(r)
	} else {
		slot, ok := credentialSlot(*params.Provider)
		if !ok || len(r.URL.Query()["provider"]) != 1 {
			writeError(w, 400, gen.VALIDATIONFAILED, "请选择有效的供应商")
			return
		}
		if err = s.clearLegacyProvider(r, *params.Provider); err == nil {
			err = s.clearModelSlot(r, slot)
		}
	}
	if err != nil {
		writeError(w, 500, gen.INTERNAL, "模型配置清除失败")
		return
	}
	s.GetButlerModel(w, r)
}
