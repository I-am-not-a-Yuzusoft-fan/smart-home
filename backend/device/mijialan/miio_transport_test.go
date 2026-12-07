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
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

func TestFileTokenStoreSetTokenMergesAndUsesStrictPerms(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "mijia-credentials.json")
	store := NewFileTokenStore(path)

	if err := store.SetToken(" 1001 ", " 00112233445566778899aabbccddeeff "); err != nil {
		t.Fatalf("first SetToken failed: %v", err)
	}
	if err := store.SetToken("2002", "ffeeddccbbaa99887766554433221100"); err != nil {
		t.Fatalf("second SetToken failed: %v", err)
	}

	got1, ok1 := store.Token("1001")
	got2, ok2 := store.Token("2002")
	if !ok1 || got1 != "00112233445566778899aabbccddeeff" {
		t.Fatalf("expected first token preserved, got %q ok=%v", got1, ok1)
	}
	if !ok2 || got2 != "ffeeddccbbaa99887766554433221100" {
		t.Fatalf("expected second token saved, got %q ok=%v", got2, ok2)
	}

	if err := verifyCredentialPathPermissions(path, 0o600); err != nil {
		t.Fatalf("credentials file is not private: %v", err)
	}
	if err := verifyCredentialPathPermissions(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("credentials directory is not private: %v", err)
	}

	if err := store.SetToken("", "00112233445566778899aabbccddeeff"); err == nil {
		t.Fatal("expected error for empty deviceID")
	}
	if err := store.SetToken("1001", ""); err == nil {
		t.Fatal("expected error for empty token")
	}
}

// fakeMiIODevice 是在 127.0.0.1 loopback UDP 上运行的标准 miIO 假台灯，用于端到端协议测试。
type fakeMiIODevice struct {
	conn       *net.UDPConn
	tokenBytes []byte
	did        uint32
	stamp      uint32

	mu         sync.Mutex
	power      string
	bright     int
	ct         int
	dropHello  bool
	dropEnc    bool
	closedOnce sync.Once
}

func startFakeMiIODevice(t *testing.T, tokenHex string) *fakeMiIODevice {
	t.Helper()
	tokenBytes, err := hex.DecodeString(tokenHex)
	if err != nil || len(tokenBytes) != 16 {
		t.Fatalf("invalid test token: %q", tokenHex)
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Fatalf("listen udp failed: %v", err)
	}
	dev := &fakeMiIODevice{
		conn:       conn,
		tokenBytes: tokenBytes,
		did:        123950296,
		stamp:      1000,
		power:      "off",
		bright:     50,
		ct:         4000,
	}
	go dev.serve()
	t.Cleanup(dev.Close)
	return dev
}

func (f *fakeMiIODevice) Port() int {
	return f.conn.LocalAddr().(*net.UDPAddr).Port
}

func (f *fakeMiIODevice) Close() {
	f.closedOnce.Do(func() {
		_ = f.conn.Close()
	})
}

func (f *fakeMiIODevice) serve() {
	buf := make([]byte, 4096)
	for {
		n, addr, err := f.conn.ReadFromUDP(buf)
		if err != nil {
			return
		}
		if n < 32 {
			continue
		}
		pkt := append([]byte(nil), buf[:n]...)
		// Hello 握手包
		if n == 32 && pkt[0] == 0x21 && pkt[1] == 0x31 && pkt[2] == 0x00 && pkt[3] == 0x20 {
			f.mu.Lock()
			drop := f.dropHello
			did, stamp := f.did, f.stamp
			f.mu.Unlock()
			if drop {
				continue
			}
			resp := make([]byte, 32)
			binary.BigEndian.PutUint16(resp[0:2], 0x2131)
			binary.BigEndian.PutUint16(resp[2:4], 32)
			binary.BigEndian.PutUint32(resp[8:12], did)
			binary.BigEndian.PutUint32(resp[12:16], stamp)
			for i := 16; i < 32; i++ {
				resp[i] = 0xff
			}
			_, _ = f.conn.WriteToUDP(resp, addr)
			continue
		}

		f.mu.Lock()
		dropEnc := f.dropEnc
		f.mu.Unlock()
		if dropEnc {
			continue
		}

		// 校验 MD5 签名（错误 token 时真机会直接丢弃包）
		h := md5.New()
		h.Write(pkt[:16])
		h.Write(f.tokenBytes)
		h.Write(pkt[32:])
		expected := h.Sum(nil)
		if string(expected) != string(pkt[16:32]) {
			continue
		}

		plain, err := fakeDecrypt(f.tokenBytes, pkt[32:])
		if err != nil {
			continue
		}
		var req struct {
			ID     int    `json:"id"`
			Method string `json:"method"`
			Params []any  `json:"params"`
		}
		if err := json.Unmarshal(plain, &req); err != nil {
			continue
		}

		var result any = []string{"ok"}
		f.mu.Lock()
		switch req.Method {
		case "get_prop":
			result = []string{f.power, strconv.Itoa(f.bright), strconv.Itoa(f.ct)}
		case "set_power":
			if len(req.Params) > 0 {
				if p, ok := req.Params[0].(string); ok {
					f.power = p
				}
			}
		case "set_bright":
			if len(req.Params) > 0 {
				if v, ok := req.Params[0].(float64); ok {
					f.bright = int(v)
				}
			}
		case "set_ct_abx":
			if len(req.Params) > 0 {
				if v, ok := req.Params[0].(float64); ok {
					f.ct = int(v)
				}
			}
		}
		did, stamp := f.did, f.stamp+1
		f.mu.Unlock()

		respJSON, _ := json.Marshal(map[string]any{"id": req.ID, "result": result})
		cipherBytes, err := fakeEncrypt(f.tokenBytes, respJSON)
		if err != nil {
			continue
		}
		out := make([]byte, 32+len(cipherBytes))
		binary.BigEndian.PutUint16(out[0:2], 0x2131)
		binary.BigEndian.PutUint16(out[2:4], uint16(len(out)))
		binary.BigEndian.PutUint32(out[8:12], did)
		binary.BigEndian.PutUint32(out[12:16], stamp)
		copy(out[32:], cipherBytes)
		rh := md5.New()
		rh.Write(out[:16])
		rh.Write(f.tokenBytes)
		rh.Write(out[32:])
		copy(out[16:32], rh.Sum(nil))
		_, _ = f.conn.WriteToUDP(out, addr)
	}
}

func fakeKeyIV(token []byte) ([]byte, []byte) {
	k := md5.Sum(token)
	h := md5.New()
	h.Write(k[:])
	h.Write(token)
	return k[:], h.Sum(nil)
}

func fakeEncrypt(token, plain []byte) ([]byte, error) {
	key, iv := fakeKeyIV(token)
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

func fakeDecrypt(token, enc []byte) ([]byte, error) {
	if len(enc) == 0 || len(enc)%aes.BlockSize != 0 {
		return nil, errors.New("bad block size")
	}
	key, iv := fakeKeyIV(token)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	out := make([]byte, len(enc))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(out, enc)
	pad := int(out[len(out)-1])
	if pad == 0 || pad > aes.BlockSize || pad > len(out) {
		return nil, errors.New("bad padding")
	}
	return []byte(strings.TrimRight(string(out[:len(out)-pad]), "\x00")), nil
}

func TestMiIOTransportProbeAndSendRoundTrip(t *testing.T) {
	const tokenHex = "00112233445566778899aabbccddeeff"
	fake := startFakeMiIODevice(t, tokenHex)

	tokens := staticTokens{"123950296": tokenHex}
	binding := device.Binding{
		"model":    "yeelink.light.lamp4",
		"deviceId": "123950296",
		"ip":       "127.0.0.1",
	}
	tr := NewMiIOTransport(binding, tokens, MiIOConfig{
		Port:    fake.Port(),
		Timeout: 800 * time.Millisecond,
	})
	defer func() { _ = tr.Close() }()

	probe, err := tr.Probe(context.Background(), binding)
	if err != nil {
		t.Fatalf("Probe returned unexpected err: %v", err)
	}
	if !probe.OK {
		t.Fatalf("expected Probe OK, got %+v", probe)
	}

	on := true
	st, err := tr.Send(context.Background(), Command{Power: &on})
	if err != nil {
		t.Fatalf("Send power failed: %v", err)
	}
	if !st.Power {
		t.Fatalf("expected power=true, got %+v", st)
	}

	bright := 82
	st, err = tr.Send(context.Background(), Command{Brightness: &bright})
	if err != nil {
		t.Fatalf("Send bright failed: %v", err)
	}
	if st.Brightness != 82 {
		t.Fatalf("expected brightness=82, got %+v", st)
	}

	ct := 3600
	st, err = tr.Send(context.Background(), Command{ColorTemp: &ct})
	if err != nil {
		t.Fatalf("Send ct failed: %v", err)
	}
	if st.ColorTemp != 3600 {
		t.Fatalf("expected colorTemp=3600, got %+v", st)
	}
}

func TestMiIOTransportErrorNormalization(t *testing.T) {
	const goodToken = "00112233445566778899aabbccddeeff"
	const badToken = "ffeeddccbbaa99887766554433221100"
	fake := startFakeMiIODevice(t, goodToken)

	binding := device.Binding{
		"model":    "yeelink.light.lamp4",
		"deviceId": "123950296",
		"ip":       "127.0.0.1",
	}

	// 1. 缺失 token -> AUTH_FAILED
	trMissing := NewMiIOTransport(binding, staticTokens{}, MiIOConfig{Port: fake.Port(), Timeout: 300 * time.Millisecond})
	if res, err := trMissing.Probe(context.Background(), binding); err != nil || res.OK || res.Code != "AUTH_FAILED" {
		t.Fatalf("missing token: want AUTH_FAILED, got res=%+v err=%v", res, err)
	}

	// 2. 错误 token（握手成功但加密指令被真机静默丢弃）-> AUTH_FAILED
	trWrong := NewMiIOTransport(binding, staticTokens{"123950296": badToken}, MiIOConfig{Port: fake.Port(), Timeout: 250 * time.Millisecond})
	if res, err := trWrong.Probe(context.Background(), binding); err != nil || res.OK || res.Code != "AUTH_FAILED" {
		t.Fatalf("wrong token: want AUTH_FAILED, got res=%+v err=%v", res, err)
	}

	// 3. 设备握手无响应 -> DEVICE_TIMEOUT
	fake.mu.Lock()
	fake.dropHello = true
	fake.mu.Unlock()
	trTimeout := NewMiIOTransport(binding, staticTokens{"123950296": goodToken}, MiIOConfig{Port: fake.Port(), Timeout: 200 * time.Millisecond})
	if res, err := trTimeout.Probe(context.Background(), binding); err != nil || res.OK || res.Code != "DEVICE_TIMEOUT" {
		t.Fatalf("timeout: want DEVICE_TIMEOUT, got res=%+v err=%v", res, err)
	}
	on := true
	if _, err := trTimeout.Send(context.Background(), Command{Power: &on}); !errors.Is(err, device.ErrTimeout) {
		t.Fatalf("Send timeout: want ErrTimeout, got %v", err)
	}

	// 4. 非法 IP -> VALIDATION_FAILED
	badIP := device.Binding{"model": "yeelink.light.lamp4", "deviceId": "123950296", "ip": "not-an-ip"}
	trBadIP := NewMiIOTransport(badIP, staticTokens{"123950296": goodToken}, MiIOConfig{Port: fake.Port(), Timeout: 200 * time.Millisecond})
	if res, err := trBadIP.Probe(context.Background(), badIP); err != nil || res.OK || res.Code != "VALIDATION_FAILED" {
		t.Fatalf("bad ip: want VALIDATION_FAILED, got res=%+v err=%v", res, err)
	}
}
