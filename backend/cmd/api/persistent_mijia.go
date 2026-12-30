package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// persistentMijiaTokenStore 把米家 32 位 miIO token 加密持久化到数据库（跨冷启动保留、7 天未登录过期、蓝绿版本共享凭据代次），
// 同时兼容本地文件存储。
type persistentMijiaTokenStore struct {
	file   *mijialan.FileTokenStore
	remote *itemstore.RuntimeConfigStore
}

func (s *persistentMijiaTokenStore) Token(deviceID string) (string, bool) {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return "", false
	}
	if s.remote != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		raw, found, err := s.remote.Get(ctx, itemstore.NamespaceMijiaToken, deviceID)
		if err == nil && found {
			tok := strings.TrimSpace(string(raw))
			if tok != "" {
				return tok, true
			}
		}
		// 启用数据库持久化时以数据库有效期（7 天/当前部署版本）为准，避免读到过期的本地文件
		return "", false
	}
	if s.file != nil {
		return s.file.Token(deviceID)
	}
	return "", false
}

func (s *persistentMijiaTokenStore) SetToken(deviceID, token string) error {
	deviceID = strings.TrimSpace(deviceID)
	token = strings.TrimSpace(token)
	if deviceID == "" || token == "" {
		return errors.New("deviceId 与 token 不能为空")
	}
	if decoded, err := hex.DecodeString(token); err != nil || len(decoded) != 16 {
		return errors.New("miIO token 必须是 32 位十六进制字符串")
	}
	if s.file != nil {
		// 本地文件写入作为辅存；云端即使本地临时目录受限，只要数据库持久化成功即可工作
		if err := s.file.SetToken(deviceID, token); err != nil && s.remote == nil {
			return err
		}
	}
	if s.remote != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return s.remote.Put(ctx, itemstore.NamespaceMijiaToken, deviceID, nil, []byte(token))
	}
	return nil
}

// persistentMijiaCloudSessionStore 把米家云控会话加密持久化到数据库（跨冷启动保留、7 天未登录过期、蓝绿版本共享凭据代次）。
type persistentMijiaCloudSessionStore struct {
	file   *mijialan.FileCloudSessionStore
	remote *itemstore.RuntimeConfigStore
}

func (s *persistentMijiaCloudSessionStore) Session(deviceID string) (mijialan.CloudSession, bool) {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return mijialan.CloudSession{}, false
	}
	if s.remote != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		raw, found, err := s.remote.Get(ctx, itemstore.NamespaceMijiaCloudSession, deviceID)
		if err == nil && found {
			var sess mijialan.CloudSession
			if json.Unmarshal(raw, &sess) == nil && sess.ServiceToken != "" {
				return sess, true
			}
		}
		return mijialan.CloudSession{}, false
	}
	if s.file != nil {
		return s.file.Session(deviceID)
	}
	return mijialan.CloudSession{}, false
}

func (s *persistentMijiaCloudSessionStore) SetSession(deviceID string, sess mijialan.CloudSession) error {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" || strings.TrimSpace(sess.ServiceToken) == "" || strings.TrimSpace(sess.SSecurity) == "" || strings.TrimSpace(sess.UserID) == "" {
		return errors.New("米家云会话信息不完整")
	}
	if strings.TrimSpace(sess.Region) == "" {
		sess.Region = "cn"
	}
	if s.file != nil {
		if err := s.file.SetSession(deviceID, sess); err != nil && s.remote == nil {
			return err
		}
	}
	if s.remote != nil {
		raw, err := json.Marshal(sess)
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return s.remote.Put(ctx, itemstore.NamespaceMijiaCloudSession, deviceID, nil, raw)
	}
	return nil
}
