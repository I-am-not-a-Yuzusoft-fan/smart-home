//go:build !windows

package api

// 非 Windows 沿用本地凭据文件方案，目录 0700、文件 0600。
func protectSettings(data []byte) ([]byte, error)   { return data, nil }
func unprotectSettings(data []byte) ([]byte, error) { return data, nil }
