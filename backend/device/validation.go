package device

import "fmt"

// ValidationError 表示驱动在进入协议前就判定命令或绑定非法。
//
// 例如能力项不受该驱动支持、绑定字段类型错误、绑定里混入凭据。
// 控制层把它映射成现有 VALIDATION_FAILED（400），而不是 DEVICE_UNAVAILABLE（503），
// 这样配置错误不会被误报成“设备不可用”。
//
// Message 会原样返回客户端并写入 command_log.error，驱动不得把凭据或绑定值拼进来。
type ValidationError struct {
	Message string
}

func (e *ValidationError) Error() string { return e.Message }

// NewValidationError 构造一个可被 errors.As 识别的驱动校验错误。
func NewValidationError(format string, args ...any) *ValidationError {
	return &ValidationError{Message: fmt.Sprintf(format, args...)}
}
