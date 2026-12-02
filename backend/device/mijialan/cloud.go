package mijialan

import (
	"context"
	"crypto/rand"
	"crypto/rc4"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	defaultXiaomiAccountBase  = "https://account.xiaomi.com"
	xiaomiUserAgent           = "Android-7.1.1-1.0.0-ONEPLUS A3010-136-1234567890ABCDEF APP/xiaomi.smarthome APPV/62830"
	xiaomiJSONPrefix          = "&&&START&&&"
	xiaomiCodeLongPollTimeout = 70016
	maxQRImageBytes           = 512 << 10
)

// QRLoginInit 是一次米家扫码登录的初始化结果。
type QRLoginInit struct {
	QRImageDataURL string
	LoginPollURL   string
	ExpiresAt      time.Time
}

// CloudDevice 是从米家云拉取到的候选设备（含敏感 Token，仅限后端内存使用）。
type CloudDevice struct {
	DeviceID string
	Name     string
	Model    string
	IP       string
	Token    string
	Online   bool
}

// MijiaCloudClient 是与小米云交互的最高层外部依赖 seam。
//
// 生产实现对接真实小米云二维码登录与设备列表接口；测试注入 fake 实现，不访问公网。
type MijiaCloudClient interface {
	StartQRLogin(ctx context.Context) (QRLoginInit, error)
	WaitQRAndFetchDevices(ctx context.Context, pollURL string, region string) ([]CloudDevice, error)
}

// XiaomiCloudClient 是 MijiaCloudClient 的真实 HTTP 实现。
type XiaomiCloudClient struct {
	httpClient  *http.Client
	accountBase string
}

// NewXiaomiCloudClient 构造对接真实小米云的客户端。
func NewXiaomiCloudClient() *XiaomiCloudClient {
	return &XiaomiCloudClient{
		httpClient:  &http.Client{Timeout: 30 * time.Second},
		accountBase: defaultXiaomiAccountBase,
	}
}

// NewXiaomiCloudClientWithBaseURL 允许测试把账号服务基址指向 httptest.Server。
func NewXiaomiCloudClientWithBaseURL(client *http.Client, accountBase string) *XiaomiCloudClient {
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	return &XiaomiCloudClient{
		httpClient:  client,
		accountBase: strings.TrimRight(accountBase, "/"),
	}
}

func (c *XiaomiCloudClient) StartQRLogin(ctx context.Context) (QRLoginInit, error) {
	q := url.Values{}
	q.Set("_qrsize", "240")
	q.Set("qs", "%3Fsid%3Dxiaomiio%26_json%3Dtrue")
	q.Set("callback", "https://sts.api.io.mi.com/sts")
	q.Set("_hasLogo", "false")
	q.Set("sid", "xiaomiio")
	q.Set("serviceParam", "")
	q.Set("_locale", "zh_CN")
	q.Set("_dc", strconv.FormatInt(time.Now().UnixMilli(), 10))

	reqURL := c.accountBase + "/longPolling/loginUrl?" + q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return QRLoginInit{}, err
	}
	req.Header.Set("User-Agent", xiaomiUserAgent)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return QRLoginInit{}, fmt.Errorf("请求小米扫码登录地址失败: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return QRLoginInit{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return QRLoginInit{}, fmt.Errorf("小米扫码接口返回状态 %d", resp.StatusCode)
	}
	var initResp struct {
		Code    int    `json:"code"`
		Desc    string `json:"desc"`
		QR      string `json:"qr"`
		LP      string `json:"lp"`
		Timeout int    `json:"timeout"`
	}
	if err := decodeXiaomiJSON(raw, &initResp); err != nil {
		return QRLoginInit{}, fmt.Errorf("解析小米扫码响应失败: %w", err)
	}
	if initResp.Code != 0 || strings.TrimSpace(initResp.QR) == "" || strings.TrimSpace(initResp.LP) == "" {
		return QRLoginInit{}, fmt.Errorf("小米扫码初始化失败: code=%d %s", initResp.Code, initResp.Desc)
	}

	// 由后端拉取二维码 PNG 并转成 data URL，前端零外链、零新增依赖。
	imgDataURL, err := c.fetchQRImageDataURL(ctx, initResp.QR)
	if err != nil {
		return QRLoginInit{}, err
	}
	ttl := time.Duration(initResp.Timeout) * time.Second
	if ttl <= 0 || ttl > 5*time.Minute {
		ttl = 3 * time.Minute
	}
	return QRLoginInit{
		QRImageDataURL: imgDataURL,
		LoginPollURL:   initResp.LP,
		ExpiresAt:      time.Now().Add(ttl),
	}, nil
}

func (c *XiaomiCloudClient) fetchQRImageDataURL(ctx context.Context, qrURL string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, qrURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", xiaomiUserAgent)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("拉取二维码图片失败: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("二维码图片返回状态 %d", resp.StatusCode)
	}
	imgBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxQRImageBytes))
	if err != nil || len(imgBytes) == 0 {
		return "", errors.New("二维码图片为空")
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(imgBytes), nil
}

func (c *XiaomiCloudClient) WaitQRAndFetchDevices(ctx context.Context, pollURL string, region string) ([]CloudDevice, error) {
	// 长轮询使用不带短超时的独立客户端，完全由 ctx 控制总过期时间。
	jar, _ := cookiejar.New(nil)
	pollClient := &http.Client{Jar: jar}

	type lpPayload struct {
		Code      int         `json:"code"`
		UserID    json.Number `json:"userId"`
		SSecurity string      `json:"ssecurity"`
		Location  string      `json:"location"`
		Desc      string      `json:"desc"`
	}
	var lpResp lpPayload

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		reqCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, pollURL, nil)
		if err != nil {
			cancel()
			return nil, err
		}
		req.Header.Set("User-Agent", xiaomiUserAgent)
		resp, err := pollClient.Do(req)
		if err != nil {
			cancel()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// 单次长轮询超时是正常行为，继续下一轮等待用户扫码。
			if errors.Is(err, context.DeadlineExceeded) {
				continue
			}
			time.Sleep(1 * time.Second)
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
		_ = resp.Body.Close()
		cancel()
		if readErr != nil {
			time.Sleep(1 * time.Second)
			continue
		}
		var current lpPayload
		if err := decodeXiaomiJSON(raw, &current); err != nil {
			time.Sleep(1 * time.Second)
			continue
		}
		if current.Code == 0 && current.Location != "" && current.SSecurity != "" {
			lpResp = current
			break
		}
		if current.Code != 0 && current.Code != xiaomiCodeLongPollTimeout {
			return nil, fmt.Errorf("扫码登录未通过: code=%d %s", current.Code, current.Desc)
		}
	}

	// 访问 location 换取 serviceToken Cookie
	locReq, err := http.NewRequestWithContext(ctx, http.MethodGet, lpResp.Location, nil)
	if err != nil {
		return nil, err
	}
	locReq.Header.Set("User-Agent", xiaomiUserAgent)
	locResp, err := pollClient.Do(locReq)
	if err != nil {
		return nil, fmt.Errorf("换取小米服务会话失败: %w", err)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(locResp.Body, 64<<10))
	_ = locResp.Body.Close()
	if locResp.StatusCode >= 400 {
		return nil, fmt.Errorf("小米登录回调返回状态 %d", locResp.StatusCode)
	}

	locURL, _ := url.Parse(lpResp.Location)
	serviceToken := ""
	for _, candidateURL := range []*url.URL{locResp.Request.URL, locURL} {
		if candidateURL == nil || serviceToken != "" {
			continue
		}
		for _, ck := range jar.Cookies(candidateURL) {
			if ck.Name == "serviceToken" && ck.Value != "" {
				serviceToken = ck.Value
				break
			}
		}
	}
	if serviceToken == "" {
		return nil, errors.New("未能从小米登录回调中获取 serviceToken")
	}

	return c.fetchDevicesRC4(ctx, pollClient, region, lpResp.UserID.String(), lpResp.SSecurity, serviceToken)
}

func (c *XiaomiCloudClient) fetchDevicesRC4(
	ctx context.Context,
	client *http.Client,
	region, userID, ssecurity, serviceToken string,
) ([]CloudDevice, error) {
	host := "api.io.mi.com"
	if region != "" && region != "cn" {
		host = region + ".api.io.mi.com"
	}
	const uriPath = "/home/device_list"
	endpoint := "https://" + host + "/app" + uriPath

	nonce, err := generateXiaomiNonce()
	if err != nil {
		return nil, err
	}
	signedNonce, err := computeSignedNonce(ssecurity, nonce)
	if err != nil {
		return nil, err
	}
	signedNonceBytes, err := base64.StdEncoding.DecodeString(signedNonce)
	if err != nil {
		return nil, err
	}

	dataJSON := `{"getVirtualModel":false,"getHuamiDevices":0,"get_split_device":false,"support_smart_home":true}`
	params := map[string]string{"data": dataJSON}
	params["rc4_hash__"] = generateEncSignature(uriPath, http.MethodPost, signedNonce, params)
	for k, v := range params {
		params[k] = base64.StdEncoding.EncodeToString(rc4Drop1024(signedNonceBytes, []byte(v)))
	}
	params["signature"] = generateEncSignature(uriPath, http.MethodPost, signedNonce, params)
	params["ssecurity"] = ssecurity
	params["_nonce"] = nonce

	form := url.Values{}
	for k, v := range params {
		form.Set(k, v)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", xiaomiUserAgent)
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("x-xiaomi-protocal-flag-cli", "PROTOCAL-HTTP2")
	req.Header.Set("MIOT-ENCRYPT-ALGORITHM", "ENCRYPT-RC4")
	req.Header.Set("Cookie", fmt.Sprintf(
		"userId=%s; serviceToken=%s; yetAnotherServiceToken=%s; locale=zh_CN; timezone=GMT+08:00; is_daylight=0; dst_offset=0; channel=MI_APP_STORE",
		userID, serviceToken, serviceToken,
	))

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("拉取米家设备列表失败: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("米家设备列表接口返回状态 %d", resp.StatusCode)
	}

	encBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(rawBody)))
	if err != nil {
		return nil, fmt.Errorf("解码设备列表响应失败: %w", err)
	}
	plain := rc4Drop1024(signedNonceBytes, encBytes)

	var listResp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Result  struct {
			List []struct {
				DID      string `json:"did"`
				Name     string `json:"name"`
				Model    string `json:"model"`
				LocalIP  string `json:"localip"`
				Token    string `json:"token"`
				IsOnline bool   `json:"isOnline"`
			} `json:"list"`
		} `json:"result"`
	}
	if err := json.Unmarshal(plain, &listResp); err != nil {
		return nil, fmt.Errorf("解析米家设备列表失败: %w", err)
	}
	if listResp.Code != 0 {
		return nil, fmt.Errorf("米家设备列表返回错误: code=%d %s", listResp.Code, listResp.Message)
	}

	out := make([]CloudDevice, 0, len(listResp.Result.List))
	for _, d := range listResp.Result.List {
		if strings.TrimSpace(d.DID) == "" {
			continue
		}
		out = append(out, CloudDevice{
			DeviceID: strings.TrimSpace(d.DID),
			Name:     strings.TrimSpace(d.Name),
			Model:    strings.TrimSpace(d.Model),
			IP:       strings.TrimSpace(d.LocalIP),
			Token:    strings.TrimSpace(d.Token),
			Online:   d.IsOnline,
		})
	}
	return out, nil
}

func decodeXiaomiJSON(raw []byte, dst any) error {
	s := strings.TrimSpace(string(raw))
	s = strings.TrimPrefix(s, xiaomiJSONPrefix)
	return json.Unmarshal([]byte(s), dst)
}

func generateXiaomiNonce() (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf[:8]); err != nil {
		return "", err
	}
	binary.BigEndian.PutUint32(buf[8:12], uint32(time.Now().Unix()/60))
	return base64.StdEncoding.EncodeToString(buf), nil
}

func computeSignedNonce(ssecurity, nonce string) (string, error) {
	secBytes, err := base64.StdEncoding.DecodeString(ssecurity)
	if err != nil {
		return "", err
	}
	nonceBytes, err := base64.StdEncoding.DecodeString(nonce)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	h.Write(secBytes)
	h.Write(nonceBytes)
	return base64.StdEncoding.EncodeToString(h.Sum(nil)), nil
}

func generateEncSignature(uriPath, method, signedNonce string, params map[string]string) string {
	parts := []string{strings.ToUpper(method), uriPath}
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		parts = append(parts, k+"="+params[k])
	}
	parts = append(parts, signedNonce)
	sum := sha1.Sum([]byte(strings.Join(parts, "&")))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func rc4Drop1024(key, data []byte) []byte {
	c, err := rc4.NewCipher(key)
	if err != nil {
		return nil
	}
	drop := make([]byte, 1024)
	c.XORKeyStream(drop, drop)
	out := make([]byte, len(data))
	c.XORKeyStream(out, data)
	return out
}
