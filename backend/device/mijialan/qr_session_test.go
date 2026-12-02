package mijialan

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type fakeCloudClient struct {
	init    QRLoginInit
	initErr error
	waitFn  func(ctx context.Context, pollURL, region string) ([]CloudDevice, error)
}

func (f *fakeCloudClient) StartQRLogin(_ context.Context) (QRLoginInit, error) {
	if f.initErr != nil {
		return QRLoginInit{}, f.initErr
	}
	return f.init, nil
}

func (f *fakeCloudClient) WaitQRAndFetchDevices(ctx context.Context, pollURL, region string) ([]CloudDevice, error) {
	if f.waitFn != nil {
		return f.waitFn(ctx, pollURL, region)
	}
	return nil, nil
}

func TestQRSessionLifecycleOwnerIsolationAndConsume(t *testing.T) {
	release := make(chan struct{})
	client := &fakeCloudClient{
		init: QRLoginInit{
			QRImageDataURL: "data:image/png;base64,iVBORw0KGgo=",
			LoginPollURL:   "https://example.invalid/lp",
			ExpiresAt:      time.Now().Add(2 * time.Minute),
		},
		waitFn: func(ctx context.Context, _ string, region string) ([]CloudDevice, error) {
			select {
			case <-release:
				if region != "cn" {
					t.Errorf("expected default region cn, got %q", region)
				}
				return []CloudDevice{
					{DeviceID: "123950296", Name: "米家台灯 1S", Model: "yeelink.light.lamp4", IP: "192.168.4.2", Token: "00112233445566778899aabbccddeeff", Online: true},
					{DeviceID: "999999999", Name: "扫地机", Model: "roborock.vacuum.a10", IP: "192.168.4.9", Token: "ffeeddccbbaa99887766554433221100", Online: true},
				}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		},
	}

	mgr := NewQRSessionManager(client)
	snap, err := mgr.CreateSession(context.Background(), "admin-1", "")
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}
	if snap.Status != QRStatusPending || snap.Region != "cn" || !strings.HasPrefix(snap.QRImageDataURL, "data:image/png;base64,") {
		t.Fatalf("unexpected initial snapshot: %+v", snap)
	}

	// 非发起人不能轮询
	if _, err := mgr.GetSession(snap.SessionID, "admin-2"); !errors.Is(err, ErrQRSessionForbidden) {
		t.Fatalf("want ErrQRSessionForbidden for other user, got %v", err)
	}

	// 扫码完成
	close(release)
	var ready QRSessionSnapshot
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		ready, err = mgr.GetSession(snap.SessionID, "admin-1")
		if err != nil {
			t.Fatalf("GetSession failed: %v", err)
		}
		if ready.Status == QRStatusReady {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if ready.Status != QRStatusReady || len(ready.Devices) != 2 {
		t.Fatalf("expected ready with 2 devices, got %+v", ready)
	}
	// 快照序列化后绝对不能包含任何 token
	encoded, _ := json.Marshal(ready)
	if strings.Contains(string(encoded), "00112233445566778899aabbccddeeff") || strings.Contains(string(encoded), "ffeeddccbbaa99887766554433221100") {
		t.Fatalf("snapshot leaked token: %s", string(encoded))
	}
	if !ready.Devices[0].IsLight || ready.Devices[1].IsLight {
		t.Fatalf("expected IsLight classification [true, false], got %+v", ready.Devices)
	}

	// 非发起人不能消费
	if _, err := mgr.ConsumeDevice(snap.SessionID, "admin-2", "123950296"); !errors.Is(err, ErrQRSessionForbidden) {
		t.Fatalf("want ErrQRSessionForbidden on consume, got %v", err)
	}

	// 发起人消费单台设备后，会话立即从内存销毁
	chosen, err := mgr.ConsumeDevice(snap.SessionID, "admin-1", "123950296")
	if err != nil {
		t.Fatalf("ConsumeDevice failed: %v", err)
	}
	if chosen.DeviceID != "123950296" || chosen.Token != "00112233445566778899aabbccddeeff" {
		t.Fatalf("unexpected chosen device: %+v", chosen)
	}
	if _, err := mgr.GetSession(snap.SessionID, "admin-1"); !errors.Is(err, ErrQRSessionNotFound) {
		t.Fatalf("expected session destroyed after consume, got %v", err)
	}
}

func TestQRSessionExpiresAndRejectsInvalidRegion(t *testing.T) {
	client := &fakeCloudClient{
		init: QRLoginInit{
			QRImageDataURL: "data:image/png;base64,AAAA",
			LoginPollURL:   "https://example.invalid/lp",
			ExpiresAt:      time.Now().Add(40 * time.Millisecond),
		},
		waitFn: func(ctx context.Context, _, _ string) ([]CloudDevice, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		},
	}
	mgr := NewQRSessionManager(client)
	if _, err := mgr.CreateSession(context.Background(), "admin-1", "mars"); err == nil {
		t.Fatal("expected error for unsupported region")
	}

	snap, err := mgr.CreateSession(context.Background(), "admin-1", "sg")
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	after, err := mgr.GetSession(snap.SessionID, "admin-1")
	if err != nil {
		t.Fatalf("GetSession failed: %v", err)
	}
	if after.Status != QRStatusExpired {
		t.Fatalf("expected expired, got %+v", after)
	}
}

func TestXiaomiCloudClientRC4AndQRImageProxy(t *testing.T) {
	// 验证 RC4 drop-1024 加解密对称性
	key := []byte("0123456789abcdef0123456789abcdef")
	plain := []byte(`{"code":0,"result":{"list":[{"did":"123950296","localip":"192.168.4.2"}]}}`)
	enc := rc4Drop1024(key, plain)
	dec := rc4Drop1024(key, enc)
	if string(dec) != string(plain) {
		t.Fatalf("rc4Drop1024 round-trip mismatch: got %q", string(dec))
	}

	// 验证 StartQRLogin 会拉取二维码 PNG 并转成 data:image/png;base64
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, 0x01}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/longPolling/loginUrl":
			payload, _ := json.Marshal(map[string]any{
				"code":    0,
				"qr":      srv.URL + "/pass/qr/login?ticket=t1",
				"lp":      srv.URL + "/lp/s?k=t1",
				"timeout": 180,
			})
			_, _ = w.Write(append([]byte("&&&START&&&"), payload...))
		case "/pass/qr/login":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cloud := NewXiaomiCloudClientWithBaseURL(srv.Client(), srv.URL)
	init, err := cloud.StartQRLogin(context.Background())
	if err != nil {
		t.Fatalf("StartQRLogin failed: %v", err)
	}
	wantDataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes)
	if init.QRImageDataURL != wantDataURL {
		t.Fatalf("QRImageDataURL = %q, want %q", init.QRImageDataURL, wantDataURL)
	}
	if init.LoginPollURL != srv.URL+"/lp/s?k=t1" {
		t.Fatalf("LoginPollURL = %q", init.LoginPollURL)
	}
}
