// Package api 实现 HTTP 接口层：鉴权、会话、错误封套，以及与契约对应的 handler。
package api

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	openapi_types "github.com/oapi-codegen/runtime/types"
)

// ErrInvalidSession 表示会话 Cookie 缺失、签名不符或已过期。
var ErrInvalidSession = errors.New("会话无效")

// Each login gets a random ID so signing in twice in one second yields independently revocable sessions.
type SessionCodec struct {
	secret []byte
	ttl    time.Duration
	now    func() time.Time
}

// NewSessionCodec 用固定密钥与有效时长构造编解码器。
func NewSessionCodec(secret string, ttl time.Duration) *SessionCodec {
	return &SessionCodec{secret: []byte(secret), ttl: ttl, now: time.Now}
}

// TTL 返回会话有效期，供 Cookie 的 MaxAge 使用。
func (c *SessionCodec) TTL() time.Duration { return c.ttl }

// Sign 生成有独立会话 ID 的签名值。
func (c *SessionCodec) Sign(uid openapi_types.UUID) string {
	payload := fmt.Sprintf("%s.%d.%s", uid.String(), c.now().Add(c.ttl).Unix(), uuid.NewString())
	return payload + "." + c.mac(payload)
}

// Verify 校验签名与过期时间，返回其中的用户 id。
func (c *SessionCodec) Verify(value string) (openapi_types.UUID, error) {
	parts := strings.Split(value, ".")
	if len(parts) != 4 {
		return openapi_types.UUID{}, ErrInvalidSession
	}
	if _, err := uuid.Parse(parts[2]); err != nil {
		return openapi_types.UUID{}, ErrInvalidSession
	}
	payload := strings.Join(parts[:3], ".")
	if !hmac.Equal([]byte(c.mac(payload)), []byte(parts[3])) {
		return openapi_types.UUID{}, ErrInvalidSession
	}
	exp, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || c.now().Unix() >= exp {
		return openapi_types.UUID{}, ErrInvalidSession
	}
	var uid openapi_types.UUID
	if err := uid.UnmarshalText([]byte(parts[0])); err != nil {
		return openapi_types.UUID{}, ErrInvalidSession
	}
	return uid, nil
}

func (c *SessionCodec) mac(payload string) string {
	h := hmac.New(sha256.New, c.secret)
	h.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil))
}
