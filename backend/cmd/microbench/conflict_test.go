package main

import "testing"

func TestConflictReasonsUseOnlyFixedLabels(t *testing.T) {
	for _, sample := range []struct {
		body string
		want string
	}{
		{`{"error":{"code":"CONFLICT","message":"设备正在处理另一项操作或绑定已变更，请先刷新"}}`, "busyOrRebound"},
		{`{"error":{"code":"CONFLICT","message":"设备已有较新的操作，旧请求已跳过"}}`, "superseded"},
		{`{"error":{"code":"CONFLICT","message":"设备状态已变化，请刷新并重新确认"}}`, "staleState"},
		{`{"error":{"code":"CONFLICT","message":"设备正在使用，保护期至 2026-12-30T17:11:11Z"}}`, "protected"},
		{`{"error":{"code":"CONFLICT","message":"member data must never enter results"}}`, "other"},
		{`{"error":{"code":"CONFLICT","message":"设备调节队列已满，请稍后刷新并重新确认"}}`, "queueFull"},
		{`{"error":{"code":"CONFLICT","message":"设备调节等待超时，请刷新并重新确认"}}`, "waitExpired"},
		{`{"error":{"code":"OTHER","message":"设备已有较新的操作，旧请求已跳过"}}`, ""},
		{`not-json`, ""},
	} {
		if got := conflictReason([]byte(sample.body)); got != sample.want {
			t.Errorf("wrong classification: %q, expected %q", got, sample.want)
		}
	}
}
