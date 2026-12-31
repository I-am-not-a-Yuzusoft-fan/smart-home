package store

import (
	"bytes"
	"testing"
	"time"
)

func TestRuntimeConfigEncryptDecryptAndDeployEpochIsolation(t *testing.T) {
	s1 := NewRuntimeConfigStore(nil, "super-secret-key", "smart-home-00007-aaa", 7*24*time.Hour)
	plaintext := []byte(`{"model":"deepseek-flash","apiKey":"sk-test-123456"}`)

	ciphertext, err := s1.encrypt(NamespaceButlerModel, "user-1", plaintext)
	if err != nil {
		t.Fatalf("encrypt failed: %v", err)
	}
	if bytes.Contains(ciphertext, []byte("sk-test-123456")) {
		t.Fatal("ciphertext must not contain plaintext apiKey")
	}

	// 同一部署版本、同一密钥可正常解密（模拟冷启动恢复）
	s1Reboot := NewRuntimeConfigStore(nil, "super-secret-key", "smart-home-00007-aaa", 7*24*time.Hour)
	got, err := s1Reboot.decrypt(NamespaceButlerModel, "user-1", ciphertext)
	if err != nil {
		t.Fatalf("decrypt on same deploy epoch failed: %v", err)
	}
	if !bytes.Equal(got, plaintext) {
		t.Fatalf("plaintext mismatch: got %q want %q", got, plaintext)
	}

	// 重新部署后 deployEpoch 变化（如新 Cloud Run Revision），即使密文还在也无法解密
	s2Redeploy := NewRuntimeConfigStore(nil, "super-secret-key", "smart-home-00008-bbb", 7*24*time.Hour)
	if _, err := s2Redeploy.decrypt(NamespaceButlerModel, "user-1", ciphertext); err == nil {
		t.Fatal("expected decrypt to fail across different deploy epochs")
	}

	// 不同 namespace 或 configKey 也无法跨边界解密
	if _, err := s1.decrypt(NamespaceMijiaToken, "user-1", ciphertext); err == nil {
		t.Fatal("expected decrypt to fail across namespaces")
	}
}
