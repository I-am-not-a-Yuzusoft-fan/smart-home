package api_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/google/uuid"
)

func TestDotWakeScopedToReleaseMinuteAndGroup(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	preview, publish := routineBodies(id)
	a.call(t, "POST", schedules, publish(dotToken(t, a.call(t, "POST", schedules, preview, 200))), 200)
	// Leave enough room for the concurrent deliveries within one signed minute.
	if left := time.Until(time.Now().Truncate(time.Minute).Add(time.Minute)); left < 3*time.Second {
		time.Sleep(left + 20*time.Millisecond)
	}
	routineDue(t, a)
	group := "test-" + uuid.NewString()
	// The test must never repurpose an existing deployment.
	tag, e := a.pool.Exec(t.Context(), `INSERT INTO deployment_guard(singleton,group_id,active_channel,activation) VALUES(true,$1,'latest',7) ON CONFLICT DO NOTHING`, group)
	if e != nil {
		t.Fatal(e)
	}
	if tag.RowsAffected() != 1 {
		t.Skip("requires disposable database without deployment_guard row")
	}
	t.Cleanup(func() {
		_, _ = a.pool.Exec(context.Background(), `DELETE FROM deployment_guard WHERE group_id=$1`, group)
	})
	const path = "/api/internal/dot/wake"
	secret := strings.ReplaceAll(uuid.NewString()+uuid.NewString(), "-", "")
	signature := func(home string, version, minute int64) string {
		key, _ := hex.DecodeString(secret)
		mac := hmac.New(sha256.New, key)
		fmt.Fprintf(mac, "dot-wake-v1|%s|%d|%d", home, version, minute)
		return fmt.Sprintf("%d.%x", version, mac.Sum(nil))
	}
	test := func(router http.Handler, token, body string, cookie bool) int {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("X-Requested-With", "fetch")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Dot-Wake", token)
		if cookie {
			req.AddCookie(a.cookie)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w.Code
	}
	a.server.ConfigureDeployment(api.DeploymentOptions{Channel: "latest", Group: group})
	minute := time.Now().Unix() / 60
	good := signature(group, 7, minute)
	t.Setenv("DOT_WAKE_SECRET", "")
	if got := test(a.server.Router(), good, "{}", false); got == 204 {
		t.Fatal("wake enabled by default")
	}
	t.Setenv("DOT_WAKE_SECRET", secret)
	router := a.server.Router()
	for _, h := range []string{"", "7.bad", signature("wrong", 7, minute), signature(group, 6, minute), signature(group, 7, minute-1), signature(group, 7, minute+1)} {
		if code := test(router, h, "{}", false); code/100 == 2 {
			t.Fatal("invalid delivery accepted")
		}
	}
	if test(router, good, `{"itemId":"any"}`, false)/100 == 2 || test(router, good, "{}", true)/100 == 2 {
		t.Fatal("accepted browser or custom action")
	}
	count := func() int {
		var n int
		if err := a.pool.QueryRow(t.Context(), `SELECT count(*) FROM command_log WHERE item_id=$1 AND source='automation' AND status='ok'`, id).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if count() != 0 {
		t.Fatal("unapproved side effect")
	}
	results := make(chan int, 6)
	for range 6 {
		go func() { results <- test(router, good, "{}", false) }()
	}
	for range 6 {
		if status := <-results; status != 204 {
			t.Fatalf("wake got %d", status)
		}
	}
	if count() != 1 {
		t.Fatalf("expected one device command, got %d", count())
	}
	a.fixture(t, `UPDATE deployment_guard SET active_channel='paused' WHERE group_id=$1`, group)
	if test(router, signature(group, 8, minute), "{}", false) == 204 {
		t.Fatal("maintenance accepted")
	}
	a.fixture(t, `UPDATE deployment_guard SET active_channel='latest' WHERE group_id=$1`, group)
	if test(router, good, "{}", false) == 204 {
		t.Fatal("accepted prior activation")
	}
}
