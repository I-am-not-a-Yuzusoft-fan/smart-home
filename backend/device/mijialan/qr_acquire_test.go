package mijialan

import (
	"errors"
	"testing"
	"time"
)

func readyQRManager(ds ...CloudDevice) *QRSessionManager {
	m := NewQRSessionManager(&fakeCloudClient{})
	m.sessions["scan"] = &qrSession{id: "scan", ownerUserID: "owner", expiresAt: time.Now().Add(time.Minute), status: QRStatusReady, devices: ds}
	return m
}

func TestQRSessionAcquireAcrossBindingModes(t *testing.T) {
	m := readyQRManager(CloudDevice{DeviceID: "lamp", Model: "yeelink.light.lamp4"}, CloudDevice{DeviceID: "sensor", Model: "lumi.motion.bmgl01"})
	type claim struct {
		finish func(bool)
		err    error
	}
	const n = 32
	start := make(chan struct{})
	claims := make(chan claim, n)
	for i := range n {
		go func() {
			<-start
			_, finish, err := m.AcquireDevice("scan", "owner", []string{"lamp", "sensor"}[i%2])
			claims <- claim{finish, err}
		}()
	}
	close(start)
	var release func(bool)
	for range n {
		c := <-claims
		if c.err == nil && c.finish != nil && release == nil {
			release = c.finish
		} else if !errors.Is(c.err, ErrQRSessionBusy) || c.finish != nil {
			t.Fatalf("acquisition failed to exclude simultaneous claims: %v", c.err)
		}
	}
	if release == nil {
		t.Fatal("no claim succeeded")
	}
	if _, err := m.ConsumeDevice("scan", "owner", "lamp"); !errors.Is(err, ErrQRSessionBusy) {
		t.Fatalf("consumed active claim: %v", err)
	}
	if _, _, err := m.AcquireDevice("scan", "other", "lamp"); !errors.Is(err, ErrQRSessionForbidden) {
		t.Fatal("session visible to a different owner")
	}
	if _, err := m.PeekDevice("scan", "owner", "sensor"); err != nil {
		t.Fatalf("owner cannot revalidate before commit: %v", err)
	}
	release(false)
	d, commit, err := m.AcquireDevice("scan", "owner", "sensor")
	if err != nil || d.Profile().BindingMode != "identity" {
		t.Fatalf("failed claim was not released: %v", err)
	}
	release(true) // An old callback cannot consume a later claim.
	if _, err := m.ConsumeDevice("scan", "owner", "lamp"); !errors.Is(err, ErrQRSessionBusy) {
		t.Fatal("stale finalizer freed later claim")
	}
	commit(true)
	commit(false)
	if _, _, err := m.AcquireDevice("scan", "owner", "sensor"); !errors.Is(err, ErrQRSessionNotFound) {
		t.Fatal("a completed claim was replayed")
	}
}

func TestQRSessionRejectsDuplicateAndExpiredDevices(t *testing.T) {
	m := readyQRManager(CloudDevice{DeviceID: "same", Model: "lumi.sensor_magnet.v2"}, CloudDevice{DeviceID: "same", Model: "lumi.motion.bmgl01"})
	if _, _, err := m.AcquireDevice("scan", "owner", "same"); !errors.Is(err, ErrQRDeviceNotFound) {
		t.Fatal("ambiguous device ID accepted")
	}
	snap, err := m.GetSession("scan", "owner")
	if err != nil || len(snap.Devices) != 2 || snap.Devices[0].Profile.Bindable || snap.Devices[1].Profile.Bindable {
		t.Fatal("duplicate device advertised as bindable")
	}
	m = readyQRManager(CloudDevice{DeviceID: "sensor", Model: "lumi.sensor_magnet.v2"})
	_, finish, err := m.AcquireDevice("scan", "owner", "sensor")
	if err != nil {
		t.Fatal(err)
	}
	m.sessions["scan"].expiresAt = time.Now().Add(-time.Second)
	snap, err = m.GetSession("scan", "owner")
	if err != nil || snap.Status != QRStatusExpired || len(snap.Devices) > 0 {
		t.Fatal("expired session still disclosed devices")
	}
	finish(false)
	if _, _, err := m.AcquireDevice("scan", "owner", "sensor"); !errors.Is(err, ErrQRSessionNotFound) {
		t.Fatal("expiry was bypassed on retry")
	}
}
