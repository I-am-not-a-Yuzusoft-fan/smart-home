package api

import (
	"bytes"
	"unsafe"

	"golang.org/x/sys/windows"
)

func protectSettings(data []byte) ([]byte, error) {
	return windowsSettings(data, true)
}
func unprotectSettings(data []byte) ([]byte, error) {
	return windowsSettings(data, false)
}

// DPAPI 使用运行后端的 Windows 账号保护密钥，不依赖每次启动变化的会话密钥。
func windowsSettings(data []byte, protect bool) ([]byte, error) {
	in := windows.DataBlob{Size: uint32(len(data)), Data: unsafe.SliceData(data)}
	var out windows.DataBlob
	var err error
	if protect {
		err = windows.CryptProtectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	} else {
		err = windows.CryptUnprotectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	return bytes.Clone(unsafe.Slice(out.Data, out.Size)), nil
}
