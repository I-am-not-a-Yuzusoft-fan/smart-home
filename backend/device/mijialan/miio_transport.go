package mijialan

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/md5"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

const (
	defaultMiIOPort    = 54321
	defaultMiIOTimeout = 2 * time.Second
	miioMagic          = uint16(0x2131)
	miioHeaderLen      = 32
)

// MiIOConfig 控制真实 miIO UDP 54321 传输的端口与单次请求超时（默认 54321 / 2s）。
type MiIOConfig struct {
	Port    int
	Timeout time.Duration
}

// MiIOTransport 通过局域网 UDP 54321 miIO 加密协议与真实米家台灯通信。
//
// 每次操作直接与设备握手并加解密 JSON-RPC，不依赖小米云；token 仅按 deviceId
// 从本地 TokenStore 读取，不进入日志或返回体。
type MiIOTransport struct {
	ip          string
	deviceID    string
	householdID string
	tokens      TokenStore
	port        int
	timeout     time.Duration

	mu     sync.Mutex
	closed bool
	reqID  atomic.Int64
}

// NewMiIOTransport 构造真实 miIO UDP 传输实现。
func NewMiIOTransport(binding device.Binding, tokens TokenStore, cfg MiIOConfig) *MiIOTransport {
	ip, _ := binding["ip"].(string)
	devID, _ := binding["deviceId"].(string)
	hhID, _ := binding["householdId"].(string)
	port := cfg.Port
	if port <= 0 {
		port = defaultMiIOPort
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultMiIOTimeout
	}
	return &MiIOTransport{
		ip:          strings.TrimSpace(ip),
		deviceID:    strings.TrimSpace(devID),
		householdID: strings.TrimSpace(hhID),
		tokens:      tokens,
		port:        port,
		timeout:     timeout,
	}
}

func (t *MiIOTransport) Probe(ctx context.Context, binding device.Binding) (device.ProbeResult, error) {
	ip, _ := binding["ip"].(string)
	ip = strings.TrimSpace(ip)
	if ip == "" {
		ip = t.ip
	}
	if net.ParseIP(ip) == nil {
		return device.ProbeResult{OK: false, Code: "VALIDATION_FAILED", Message: "IP 格式不正确"}, nil
	}
	devID, _ := binding["deviceId"].(string)
	devID = strings.TrimSpace(devID)
	if devID == "" {
		devID = t.deviceID
	}
	hhID, _ := binding["householdId"].(string)
	hhID = strings.TrimSpace(hhID)
	if hhID == "" {
		hhID = t.householdID
	}
	tokenBytes, ok := t.lookupToken(hhID, devID)
	if !ok {
		return device.ProbeResult{OK: false, Code: "AUTH_FAILED", Message: "缺少有效本地 miIO token，请先扫码绑定或检查凭据文件"}, nil
	}

	_, err := t.readState(ctx, ip, tokenBytes)
	if err != nil {
		return probeResultFromMiIOError(err), nil
	}
	return device.ProbeResult{OK: true, Message: "米家设备可用"}, nil
}

func (t *MiIOTransport) Send(ctx context.Context, command Command) (State, error) {
	if err := ctx.Err(); err != nil {
		return State{}, device.ErrTimeout
	}
	t.mu.Lock()
	closed := t.closed
	t.mu.Unlock()
	if closed {
		return State{}, device.ErrUnavailable
	}
	if net.ParseIP(t.ip) == nil {
		return State{}, device.NewValidationError("IP 格式不正确")
	}
	tokenBytes, ok := t.lookupToken(t.householdID, t.deviceID)
	if !ok {
		return State{}, device.NewValidationError("缺少有效本地 miIO token")
	}

	if command.Power != nil {
		val := "off"
		if *command.Power {
			val = "on"
		}
		if _, err := t.rpc(ctx, t.ip, tokenBytes, "set_power", []any{val, "smooth", 500}); err != nil {
			return State{}, normalizeMiIOError(err)
		}
	}
	if command.Brightness != nil {
		level := clamp(*command.Brightness, 1, 100)
		if _, err := t.rpc(ctx, t.ip, tokenBytes, "set_bright", []any{level, "smooth", 500}); err != nil {
			return State{}, normalizeMiIOError(err)
		}
	}
	if command.ColorTemp != nil {
		kelvin := clamp(*command.ColorTemp, 2700, 6500)
		if _, err := t.rpc(ctx, t.ip, tokenBytes, "set_ct_abx", []any{kelvin, "smooth", 500}); err != nil {
			return State{}, normalizeMiIOError(err)
		}
	}

	state, err := t.readState(ctx, t.ip, tokenBytes)
	if err != nil {
		return State{}, normalizeMiIOError(err)
	}
	return state, nil
}

func (t *MiIOTransport) Close() error {
	t.mu.Lock()
	t.closed = true
	t.mu.Unlock()
	return nil
}

func (t *MiIOTransport) lookupToken(hhID, deviceID string) ([]byte, bool) {
	if t.tokens == nil || strings.TrimSpace(deviceID) == "" {
		return nil, false
	}
	hhID = strings.TrimSpace(hhID)
	var raw string
	var ok bool
	if hhID != "" {
		raw, ok = t.tokens.Token(ScopedCredentialKey(hhID, deviceID))
		if !ok && hhID == defaultHouseholdUUIDStr {
			raw, ok = t.tokens.Token(deviceID)
		}
	} else {
		raw, ok = t.tokens.Token(deviceID)
	}
	if !ok {
		return nil, false
	}
	decoded, err := hex.DecodeString(strings.TrimSpace(raw))
	if err != nil || len(decoded) != 16 {
		return nil, false
	}
	return decoded, true
}

var (
	errMiIOAuth        = errors.New("miio auth failed")
	errMiIOTimeout     = errors.New("miio timeout")
	errMiIOUnavailable = errors.New("miio unavailable")
)

func probeResultFromMiIOError(err error) device.ProbeResult {
	switch {
	case errors.Is(err, errMiIOAuth):
		return device.ProbeResult{OK: false, Code: "AUTH_FAILED", Message: "设备鉴权失败，请检查本地 miIO token 是否匹配"}
	case errors.Is(err, errMiIOTimeout):
		return device.ProbeResult{OK: false, Code: "DEVICE_TIMEOUT", Message: "米家设备响应超时"}
	default:
		return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "米家设备不可达或已离线"}
	}
}

func normalizeMiIOError(err error) error {
	switch {
	case errors.Is(err, errMiIOTimeout):
		return device.ErrTimeout
	case errors.Is(err, errMiIOAuth):
		return device.ErrUnavailable
	default:
		return device.ErrUnavailable
	}
}

func (t *MiIOTransport) readState(ctx context.Context, ip string, token []byte) (State, error) {
	res, err := t.rpc(ctx, ip, token, "get_prop", []any{"power", "bright", "ct"})
	if err != nil {
		return State{}, err
	}
	var vals []any
	if err := json.Unmarshal(res, &vals); err != nil || len(vals) < 3 {
		return State{}, fmt.Errorf("%w: invalid get_prop result", errMiIOUnavailable)
	}
	powerStr := strings.ToLower(strings.TrimSpace(fmt.Sprint(vals[0])))
	bright, err1 := parseIntLoose(vals[1])
	ct, err2 := parseIntLoose(vals[2])
	if err1 != nil || err2 != nil {
		return State{}, fmt.Errorf("%w: invalid numeric prop", errMiIOUnavailable)
	}
	return State{
		Power:      powerStr == "on" || powerStr == "true" || powerStr == "1",
		Brightness: clamp(bright, 1, 100),
		ColorTemp:  clamp(ct, 2700, 6500),
	}, nil
}

func parseIntLoose(v any) (int, error) {
	switch n := v.(type) {
	case float64:
		return int(n), nil
	case int:
		return n, nil
	case string:
		return strconv.Atoi(strings.TrimSpace(n))
	default:
		return strconv.Atoi(strings.TrimSpace(fmt.Sprint(v)))
	}
}

func (t *MiIOTransport) rpc(ctx context.Context, ip string, token []byte, method string, params []any) (json.RawMessage, error) {
	deadline := time.Now().Add(t.timeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	if time.Until(deadline) <= 0 {
		return nil, errMiIOTimeout
	}

	addr := net.JoinHostPort(ip, strconv.Itoa(t.port))
	conn, err := net.DialTimeout("udp4", addr, time.Until(deadline))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errMiIOUnavailable, err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(deadline)

	// 1. Hello 握手获取 deviceId 与 stamp
	hello := make([]byte, miioHeaderLen)
	binary.BigEndian.PutUint16(hello[0:2], miioMagic)
	binary.BigEndian.PutUint16(hello[2:4], miioHeaderLen)
	for i := 4; i < miioHeaderLen; i++ {
		hello[i] = 0xff
	}
	if _, err := conn.Write(hello); err != nil {
		return nil, classifyUDPError(err)
	}
	buf := make([]byte, 4096)
	n, err := conn.Read(buf)
	if err != nil {
		return nil, classifyUDPError(err)
	}
	if n < miioHeaderLen || binary.BigEndian.Uint16(buf[0:2]) != miioMagic {
		return nil, errMiIOUnavailable
	}
	did := binary.BigEndian.Uint32(buf[8:12])
	stamp := binary.BigEndian.Uint32(buf[12:16])

	// 2. 发送 AES-128-CBC 加密 JSON-RPC
	id := int(t.reqID.Add(1))
	payload, err := json.Marshal(map[string]any{
		"id":     id,
		"method": method,
		"params": params,
	})
	if err != nil {
		return nil, errMiIOUnavailable
	}
	ciphertext, err := miioEncrypt(token, payload)
	if err != nil {
		return nil, errMiIOUnavailable
	}
	pkt := make([]byte, miioHeaderLen+len(ciphertext))
	binary.BigEndian.PutUint16(pkt[0:2], miioMagic)
	binary.BigEndian.PutUint16(pkt[2:4], uint16(len(pkt)))
	binary.BigEndian.PutUint32(pkt[8:12], did)
	binary.BigEndian.PutUint32(pkt[12:16], stamp+1)
	copy(pkt[miioHeaderLen:], ciphertext)
	sum := miioChecksum(pkt[:16], token, pkt[miioHeaderLen:])
	copy(pkt[16:miioHeaderLen], sum)

	if _, err := conn.Write(pkt); err != nil {
		return nil, classifyUDPError(err)
	}
	n, err = conn.Read(buf)
	if err != nil {
		// 握手已成功但加密包超时：miIO 设备在 token 不匹配时会静默丢弃加密包。
		if isNetTimeout(err) {
			return nil, errMiIOAuth
		}
		return nil, classifyUDPError(err)
	}
	if n <= miioHeaderLen || binary.BigEndian.Uint16(buf[0:2]) != miioMagic {
		return nil, errMiIOAuth
	}
	pktLen := int(binary.BigEndian.Uint16(buf[2:4]))
	if pktLen <= miioHeaderLen || pktLen > n {
		return nil, errMiIOAuth
	}
	expectedSum := miioChecksum(buf[:16], token, buf[miioHeaderLen:pktLen])
	if string(expectedSum) != string(buf[16:miioHeaderLen]) {
		return nil, errMiIOAuth
	}
	plain, err := miioDecrypt(token, buf[miioHeaderLen:pktLen])
	if err != nil {
		return nil, errMiIOAuth
	}
	var resp struct {
		ID     int             `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(plain, &resp); err != nil {
		return nil, errMiIOAuth
	}
	if resp.ID != 0 && resp.ID != id {
		return nil, errMiIOUnavailable
	}
	if resp.Error != nil {
		return nil, fmt.Errorf("%w: device error %d", errMiIOUnavailable, resp.Error.Code)
	}
	return resp.Result, nil
}

func isNetTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func classifyUDPError(err error) error {
	if isNetTimeout(err) || errors.Is(err, context.DeadlineExceeded) {
		return errMiIOTimeout
	}
	return fmt.Errorf("%w: %v", errMiIOUnavailable, err)
}

func miioKeyIV(token []byte) ([]byte, []byte) {
	k := md5.Sum(token)
	h := md5.New()
	h.Write(k[:])
	h.Write(token)
	return k[:], h.Sum(nil)
}

func miioChecksum(header16, token, ciphertext []byte) []byte {
	h := md5.New()
	h.Write(header16)
	h.Write(token)
	h.Write(ciphertext)
	return h.Sum(nil)
}

func miioEncrypt(token, plain []byte) ([]byte, error) {
	key, iv := miioKeyIV(token)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	padLen := aes.BlockSize - (len(plain) % aes.BlockSize)
	padded := make([]byte, len(plain)+padLen)
	copy(padded, plain)
	for i := len(plain); i < len(padded); i++ {
		padded[i] = byte(padLen)
	}
	out := make([]byte, len(padded))
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(out, padded)
	return out, nil
}

func miioDecrypt(token, ciphertext []byte) ([]byte, error) {
	if len(ciphertext) == 0 || len(ciphertext)%aes.BlockSize != 0 {
		return nil, errors.New("invalid ciphertext length")
	}
	key, iv := miioKeyIV(token)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	out := make([]byte, len(ciphertext))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(out, ciphertext)
	pad := int(out[len(out)-1])
	if pad == 0 || pad > aes.BlockSize || pad > len(out) {
		return nil, errors.New("invalid padding")
	}
	for i := len(out) - pad; i < len(out); i++ {
		if int(out[i]) != pad {
			return nil, errors.New("invalid padding bytes")
		}
	}
	trimmed := strings.TrimRight(string(out[:len(out)-pad]), "\x00")
	return []byte(trimmed), nil
}
