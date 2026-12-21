//go:build !windows

package mijialan

import (
	"fmt"
	"os"
)

func restrictCredentialPath(path string, mode os.FileMode) error {
	if err := os.Chmod(path, mode); err != nil {
		return err
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.Mode().Perm() != mode.Perm() {
		return fmt.Errorf("权限校验失败: got %04o want %04o", info.Mode().Perm(), mode.Perm())
	}
	return nil
}

func verifyCredentialPathPermissions(path string, mode os.FileMode) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.Mode().Perm() != mode.Perm() {
		return fmt.Errorf("权限校验失败: got %04o want %04o", info.Mode().Perm(), mode.Perm())
	}
	return nil
}
