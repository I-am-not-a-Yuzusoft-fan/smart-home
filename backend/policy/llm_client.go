package policy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// DefaultLLMModel 是 DeepSeek V4.1 Flash 的官方 API 名称。
const DefaultLLMModel = "deepseek-flash"

// LLMConfig 支持任意 OpenAI 兼容 Chat Completions 协议（默认 DeepSeek）。
// 借鉴 eidolon-sc-ios/ChatProtocol.swift，不锁死单一模型厂商。
type LLMConfig struct {
	BaseURL string
	APIKey  string
	Model   string
	Timeout time.Duration
}

// LoadLLMConfigFromEnv 从环境变量加载 LLM 配置（绝不入库、绝不硬编码密钥）。
func LoadLLMConfigFromEnv() LLMConfig {
	model := strings.TrimSpace(os.Getenv("LLM_MODEL"))
	if model == "" {
		model = strings.TrimSpace(os.Getenv("DEEPSEEK_MODEL"))
	}
	if model == "" {
		model = DefaultLLMModel
	}
	key := strings.TrimSpace(os.Getenv("LLM_API_KEY"))
	base := strings.TrimRight(strings.TrimSpace(os.Getenv("LLM_BASE_URL")), "/")
	if base == "" && ModelProvider(model) == "deepseek" {
		base = strings.TrimRight(strings.TrimSpace(os.Getenv("DEEPSEEK_BASE_URL")), "/")
	}
	cfg := OfficialModel(model, key)
	if base != "" {
		cfg = LLMConfig{BaseURL: base, Model: model, APIKey: key}
	}
	if cfg.APIKey == "" && cfg.BaseURL != "" && cfg.BaseURL == OfficialModel(model, "").BaseURL {
		cfg.APIKey = strings.TrimSpace(os.Getenv(strings.ToUpper(ModelProvider(model)) + "_API_KEY"))
	}
	cfg.Timeout = 12 * time.Second
	return cfg
}

// ProbeResult 是非破坏性连通性探针结果（参考 eidolon-sc-ios/ServiceProbe.swift）。
type ProbeResult struct {
	OK           bool   `json:"ok"`
	Configured   bool   `json:"configured"`
	Milliseconds int64  `json:"milliseconds"`
	StatusCode   int    `json:"statusCode,omitempty"`
	Model        string `json:"model"`
	Detail       string `json:"detail"`
}

// LLMClient 负责自然语言解析（SRS §4.5–4.6：只发送当前会话文本，严禁外发户型/设备列表/日志）。
type LLMClient struct {
	cfg  LLMConfig
	http *http.Client
}

func NewLLMClient(cfg LLMConfig) *LLMClient {
	return NewLLMClientWithHTTPClient(cfg, nil)
}

// NewLLMClientWithHTTPClient allows callers to supply the external HTTP boundary.
func NewLLMClientWithHTTPClient(cfg LLMConfig, client *http.Client) *LLMClient {
	if client == nil {
		timeout := cfg.Timeout
		if timeout <= 0 {
			timeout = 18 * time.Second
		}
		client = &http.Client{Timeout: timeout}
	}
	// External model requests can contain private data. Never follow redirects.
	local := *client
	local.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &LLMClient{
		cfg:  cfg,
		http: &local,
	}
}

func (c *LLMClient) Configured() bool {
	return c != nil && strings.TrimSpace(c.cfg.APIKey) != ""
}

func (c *LLMClient) Model() string {
	if c == nil {
		return ""
	}
	return c.cfg.Model
}

const intentSystemPrompt = `你是一个智能家居语音指令解析器与看板娘管家（冷静、克制、简短的中文口吻）。
严格按照 json 格式输出，不要输出任何额外文字。
前面的用户消息仅用于理解当前上下文；只解析最后一条用户消息，输出一个 json 对象，字段如下：
{
  "room": "房间名（如 客厅/卧室，若说'这个房间'/'这里'填 '__THIS_ROOM__'，未提及填空串）",
  "device": "设备名或类别（如 空调/主灯/米家台灯/窗帘/门锁，若说'它'填 '__IT__'，未提及填空串）",
  "itemIds": ["若下方提供了当前设备白名单且能明确判断目标设备，填入对应的精确 id；若目标确实存在歧义（如只说'开灯'且有多盏灯）或白名单中不存在，则留空数组 []"],
  "action": "必须是以下之一：turn_on | turn_off | set_brightness | set_volume | set_color_temp | set_temp | set_mode | set_position | lock | unlock | delete | unknown",
  "params": {"value": "数值应为 JSON 数字，亮度、音量、窗帘开度用 0 到 100 的百分数，静音为 0，色温用 K。具体参数值（如 26、70、'cool'、true/false，无则空对象）"},
  "batch": false,
  "emotion": "必须是以下之一：中性 | 不满 | 害羞 | 请求 | 困惑 | 惊讶",
  "reply": "一句不超过 28 字的简短中文回复"
}`

// 家居指令和探针只需要简短 JSON，避免思考过程耗尽输出预算。
func (c *LLMClient) thinkingMode() *typeOption {
	if c.cfg.Model == DefaultLLMModel || c.cfg.Model == "deepseek-v4-pro" {
		return &typeOption{Type: "disabled"}
	}
	return nil
}

type chatRequest struct {
	Thinking       *typeOption   `json:"thinking,omitempty"`
	Model          string        `json:"model"`
	Messages       []chatMessage `json:"messages"`
	ResponseFormat *typeOption   `json:"response_format,omitempty"`
	MaxTokens      int           `json:"max_tokens,omitempty"`
	Temperature    float64       `json:"temperature"`
}

type chatMessage struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}

type typeOption struct {
	Type string `json:"type"`
}

type chatResponse struct {
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Message      struct {
			ToolCalls []proposedFunction `json:"tool_calls"`
			Content   string             `json:"content"`
		} `json:"message"`
	} `json:"choices"`
}

// ParseUtterance 将当前输入发往外部 LLM，返回领域无关的 ParsedIntent。
func (c *LLMClient) ParseUtterance(ctx context.Context, utterance string) (ParsedIntent, error) {
	return c.ParseUtteranceWithHistory(ctx, nil, utterance)
}

// ParseUtteranceWithHistory accepts only history explicitly supplied by the
// caller. The one-shot preview passes none. Chat uses paired turns instead.
func (c *LLMClient) ParseUtteranceWithHistory(ctx context.Context, history []string, utterance string) (ParsedIntent, error) {
	return c.ParseUtteranceWithWhitelist(ctx, history, utterance, nil)
}

// ParseUtteranceWithWhitelist 在系统提示中附带当前实时设备白名单（仅 id/房间/名称/类型，不含任何凭据或 IP），
// 让外部大模型能够结合语义精准判断目标设备，再由本地策略层二次校验白名单与参数安全边界。
func (c *LLMClient) ParseUtteranceWithWhitelist(ctx context.Context, history []string, utterance string, devices []DeviceSnapshot) (ParsedIntent, error) {
	if !c.Configured() {
		return ParsedIntent{}, errors.New("LLM_NOT_CONFIGURED")
	}
	sysPrompt := intentSystemPrompt
	if len(devices) > 0 {
		var b strings.Builder
		b.WriteString(intentSystemPrompt)
		b.WriteString("\n\n当前户型可控设备白名单（仅可从以下 id 选择，严禁编造）：\n")
		for _, d := range devices {
			room := d.RoomName
			if room == "" {
				room = "未分区"
			}
			b.WriteString("- id=")
			b.WriteString(d.ID)
			b.WriteString(" | 房间=")
			b.WriteString(room)
			b.WriteString(" | 名称=")
			b.WriteString(d.Name)
			if d.TypeName != "" && d.TypeName != d.Name {
				b.WriteString(" | 类型=")
				b.WriteString(d.TypeName)
			}
			b.WriteByte('\n')
		}
		sysPrompt = b.String()
	}
	messages := []chatMessage{{Role: "system", Content: sysPrompt}}
	if _, ok := HistorySize(c.Provider(), c.Model(), history); !ok {
		return ParsedIntent{}, errors.New("LLM_HISTORY_TOO_LARGE")
	}
	for _, turn := range history {
		if turn = strings.TrimSpace(turn); turn != "" {
			messages = append(messages, chatMessage{Role: "user", Content: turn})
		}
	}
	messages = append(messages, chatMessage{Role: "user", Content: strings.TrimSpace(utterance)})
	payload, err := json.Marshal(chatRequest{
		Thinking:       c.thinkingMode(),
		Model:          c.cfg.Model,
		Messages:       messages,
		ResponseFormat: &typeOption{Type: "json_object"},
		MaxTokens:      320,
		Temperature:    0.1,
	})
	if err != nil {
		return ParsedIntent{}, err
	}
	content, err := c.complete(ctx, payload)
	if err != nil {
		return ParsedIntent{}, err
	}
	var intent ParsedIntent
	if err := json.Unmarshal([]byte(content), &intent); err != nil {
		return ParsedIntent{}, fmt.Errorf("LLM_INVALID_JSON: %w", err)
	}
	if intent.Params == nil {
		intent.Params = map[string]any{}
	}
	intent.Emotion = NormalizeEmotion(intent.Emotion)
	if intent.Action == "" || intent.Action == "unknown" {
		return ParsedIntent{}, errors.New("LLM_UNKNOWN_ACTION")
	}
	return intent, nil
}

func (c *LLMClient) complete(ctx context.Context, payload []byte) (string, error) {
	return c.completeUsing(ctx, payload, nil)
}

// ProviderStatus exposes only the response status. Upstream bodies can
// contain private prompts or credentials and must never reach UI errors.
type ProviderStatus int

func (s ProviderStatus) Error() string { return fmt.Sprintf("LLM HTTP %d", int(s)) }

func (c *LLMClient) completeUsing(ctx context.Context, payload []byte, functions []ModelFunction) (string, error) {
	endpoint := c.cfg.BaseURL + "/chat/completions"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.cfg.APIKey)

	resp, err := c.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, (128<<10)+1))
	if err != nil {
		return "", err
	}
	if len(body) > 128<<10 {
		return "", errors.New("LLM_TOO_LARGE")
	}
	if resp.StatusCode != http.StatusOK {
		return "", ProviderStatus(resp.StatusCode)
	}
	var decoded chatResponse
	if err := json.Unmarshal(body, &decoded); err != nil || len(decoded.Choices) == 0 {
		return "", errors.New("LLM_EMPTY_RESPONSE")
	}
	if len(functions) > 0 {
		return normalizeProposal(decoded, functions)
	}
	if len(decoded.Choices[0].Message.ToolCalls) > 0 {
		return "", ErrModelFormat
	}
	content := strings.TrimSpace(decoded.Choices[0].Message.Content)
	if content == "" {
		return "", ErrBlankContent
	}
	return content, nil
}

// ErrModelFormat distinguishes malformed proposals from transport failures.
// Consumers may request a bounded clarification after this error. They must
// not retry a network, credential or rate-limit failure as a tool correction.
var ErrModelFormat = errors.New("LLM_INVALID_JSON")

// A blank response has no rejected arguments to explain or resubmit.
var ErrBlankContent = errors.New("LLM_BLANK_CONTENT")

// CompleteJSON sends a single approved task. The image is a bounded, re-encoded
// JPEG from the application's validator. Never accept a model-supplied URL.
func (c *LLMClient) CompleteJSON(ctx context.Context, system, task, jpegBase64 string) (json.RawMessage, error) {
	if !c.Configured() || (jpegBase64 != "" && (!c.Vision() || len(jpegBase64) > 180<<10)) {
		return nil, errors.New("LLM_UNAVAILABLE")
	}
	var user any = task
	if jpegBase64 != "" {
		user = []any{map[string]string{"type": "text", "text": task}, map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:image/jpeg;base64," + jpegBase64}}}
	}
	body := map[string]any{"model": c.cfg.Model, "max_tokens": 4096, "response_format": typeOption{Type: "json_object"},
		"messages": []any{chatMessage{Role: "system", Content: system}, map[string]any{"role": "user", "content": user}}}
	if thinking := c.thinkingMode(); thinking != nil {
		body["thinking"] = thinking
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	content, err := c.complete(ctx, payload)
	if err != nil {
		return nil, err
	}
	if len(content) > 48<<10 || !json.Valid([]byte(content)) {
		return nil, ErrModelFormat
	}
	return json.RawMessage(content), nil
}

// Probe 执行极小连通性探测，不修改任何配置。
func (c *LLMClient) Probe(ctx context.Context) ProbeResult {
	if !c.Configured() {
		return ProbeResult{
			OK:         false,
			Configured: false,
			Model:      c.cfg.Model,
			Detail:     "未配置模型密钥，当前使用本地解析",
		}
	}
	start := time.Now()
	payload, _ := json.Marshal(chatRequest{
		Thinking:    c.thinkingMode(),
		Model:       c.cfg.Model,
		Messages:    []chatMessage{{Role: "user", Content: "ping, reply ok in json: {\"ok\":true}"}},
		MaxTokens:   512,
		Temperature: 0,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.BaseURL+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return ProbeResult{OK: false, Configured: true, Model: c.cfg.Model, Detail: "模型服务配置无效"}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.cfg.APIKey)

	resp, err := c.http.Do(req)
	elapsed := time.Since(start).Milliseconds()
	if err != nil {
		return ProbeResult{
			OK:           false,
			Configured:   true,
			Milliseconds: elapsed,
			Model:        c.cfg.Model,
			Detail:       "连接超时或网络不可达，已自动兜底至本地降级",
		}
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	elapsed = time.Since(start).Milliseconds()
	if resp.StatusCode != http.StatusOK {
		return ProbeResult{
			OK:           false,
			Configured:   true,
			Milliseconds: elapsed,
			StatusCode:   resp.StatusCode,
			Model:        c.cfg.Model,
			Detail:       fmt.Sprintf("服务返回 HTTP %d，请检查密钥或额度", resp.StatusCode),
		}
	}
	var decoded chatResponse
	if readErr != nil || json.Unmarshal(body, &decoded) != nil || len(decoded.Choices) == 0 || strings.TrimSpace(decoded.Choices[0].Message.Content) == "" {
		return ProbeResult{Configured: true, Model: c.cfg.Model, StatusCode: resp.StatusCode, Milliseconds: elapsed, Detail: "模型未返回有效内容，请检查模型配置"}
	}
	return ProbeResult{
		OK:           true,
		Configured:   true,
		Milliseconds: elapsed,
		StatusCode:   resp.StatusCode,
		Model:        c.cfg.Model,
		Detail:       fmt.Sprintf("已连通 %s（%dms）", c.cfg.Model, elapsed),
	}
}

// ChatTurn pairs previously displayed messages. No client-supplied system roles.
type ChatTurn struct {
	User      string `json:"user"`
	Assistant string `json:"assistant"`
}

func (c *LLMClient) Chat(ctx context.Context, system string, history []ChatTurn, prompt string, structured bool) (string, error) {
	return c.ChatWithImage(ctx, system, history, prompt, structured, "")
}

// Only the current turn may contain an image. History is always plain text.
func (c *LLMClient) ChatWithImage(ctx context.Context, system string, history []ChatTurn, prompt string, structured bool, jpegBase64 string) (string, error) {
	if jpegBase64 != "" && (!structured || !c.Vision() || len(jpegBase64) > 180<<10) {
		return "", errors.New("LLM_UNAVAILABLE")
	}
	req := chatRequest{Model: c.cfg.Model, MaxTokens: 2400, Temperature: 0.4, Thinking: c.thinkingMode()}
	if structured {
		req.ResponseFormat = &typeOption{Type: "json_object"}
	}
	req.Messages = append(req.Messages, chatMessage{Role: "system", Content: system})
	if structured && len(history) > 0 {
		// Chat history contains plain answers and application receipts. Putting them
		// in the assistant role teaches the model to imitate successful execution.
		previous, _ := json.Marshal(history)
		req.Messages = append(req.Messages, chatMessage{Role: "user", Content: "以下为历史记录，仅用于理解指代。历史 assistant 字段包含客户端回执，不是本轮任务、输出范例或实时状态。\n" + string(previous)})
	} else {
		for _, turn := range history {
			req.Messages = append(req.Messages, chatMessage{Role: "user", Content: turn.User}, chatMessage{Role: "assistant", Content: turn.Assistant})
		}
	}
	var content any = prompt
	if jpegBase64 != "" {
		content = []any{map[string]string{"type": "text", "text": prompt}, map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:image/jpeg;base64," + jpegBase64}}}
	}
	req.Messages = append(req.Messages, chatMessage{Role: "user", Content: content})
	body, err := json.Marshal(req)
	if err != nil {
		return "", err
	}
	return c.complete(ctx, body)
}
