package control

import (
	"testing"
	"time"
)

func TestQuietHoursAcrossMidnight(t *testing.T) {
	for _, c := range []struct {
		clock string
		quiet bool
	}{{"22:29", false}, {"22:30", true}, {"06:59", true}, {"07:00", false}} {
		at, err := time.Parse("15:04", c.clock)
		if err != nil {
			t.Fatal(err)
		}
		if got := quietAt(at, "22:30", "07:00"); got != c.quiet {
			t.Errorf("%s expected %t got %t", c.clock, c.quiet, got)
		}
		if quietAt(at, "", "") || quietAt(at, "07:00", "22:30") == c.quiet {
			t.Errorf("same-day or disabled hours failed at %s", c.clock)
		}
	}
}
