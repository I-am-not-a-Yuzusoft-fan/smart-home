package control

import "github.com/google/uuid"

// ExecutingForTest lets integration tests wait until the background executor
// has finished, even if another instance already marked its row cancelled.
func (r *ModeRunner) ExecutingForTest(id uuid.UUID) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.active[id] != nil
}
