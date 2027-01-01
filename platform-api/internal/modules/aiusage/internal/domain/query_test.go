package domain

import (
	"strings"
	"testing"
	"time"
)

func TestMonthToDateStartsAtTheUTCMonth(t *testing.T) {
	w, err := ParseWindow("mtd")
	if err != nil {
		t.Fatal(err)
	}
	for now, want := range map[string]string{
		"2027-01-15T10:30:00Z": "2027-01-01T00:00:00Z",
		"2027-03-01T00:00:00Z": "2027-03-01T00:00:00Z",
		// 05:29 on 1 March in India is still February in UTC.
		"2027-03-01T05:29:00+05:30": "2027-02-01T00:00:00Z",
	} {
		at, _ := time.Parse(time.RFC3339, now)
		if got := w.Since(at).Format(time.RFC3339); got != want {
			t.Errorf("Since(%s) = %s, want %s", now, got, want)
		}
	}
	if w.Bucket != 24*time.Hour {
		t.Errorf("bucket = %s, want 24h", w.Bucket)
	}
}

func TestRollingWindowsAreUnchanged(t *testing.T) {
	w, _ := ParseWindow("30d")
	at := time.Date(2027, 1, 15, 10, 30, 0, 0, time.UTC)
	if got := w.Since(at); !got.Equal(time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)) {
		t.Errorf("30d Since = %s", got)
	}
}

func TestAnUnknownWindowNamesMonthToDate(t *testing.T) {
	_, err := ParseWindow("1y")
	if err == nil || !strings.Contains(err.Error(), "mtd") {
		t.Errorf("error = %v, want it to list mtd", err)
	}
}
