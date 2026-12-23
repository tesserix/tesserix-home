package service

import (
	"context"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

// The write, its audit row and the history together. Skips without
// TESSERIX_TEST_DB_*, like every database test in this service.
func TestSwitchingRecordsStateHistoryAndAudit(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	svc := New(pool)

	if st, err := svc.Current(ctx, "mark8ly"); err != nil || st.Active || st.UpdatedAt != nil {
		t.Fatalf("a never-switched product should read off with no updated_at, got %+v %v", st, err)
	}

	if _, err := svc.Set(ctx, "op-1", "mark8ly", Input{Active: true, Surfaces: []string{"storefront"}, Message: ptr("Back soon")}, nil); err != nil {
		t.Fatalf("on: %v", err)
	}
	if _, err := svc.Set(ctx, "op-2", "mark8ly", Input{Active: false}, nil); err != nil {
		t.Fatalf("off: %v", err)
	}

	st, err := svc.Current(ctx, "mark8ly")
	if err != nil || st.Active || len(st.Surfaces) != 0 || st.Message != nil || st.UpdatedAt == nil {
		t.Fatalf("after off: %+v %v", st, err)
	}
	if other, _ := svc.Current(ctx, "kora"); other.Active {
		t.Error("one product's switch leaked into another")
	}

	history, err := svc.History(ctx, "mark8ly")
	if err != nil || len(history) != 2 {
		t.Fatalf("history: %+v %v", history, err)
	}
	if history[0].ChangedBy != "op-2" || history[0].Active || history[1].ChangedBy != "op-1" ||
		!history[1].Active || *history[1].Message != "Back soon" {
		t.Errorf("history out of order or wrong: %+v", history)
	}

	rows, err := pool.Query(ctx, `SELECT actor, action, target FROM console_audit_log ORDER BY occurred_at`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var actor, action, target string
		if err := rows.Scan(&actor, &action, &target); err != nil {
			t.Fatal(err)
		}
		got = append(got, actor+" "+action+" "+target)
	}
	if len(got) != 2 || got[0] != "op-1 maintenance.on mark8ly" || got[1] != "op-2 maintenance.off mark8ly" {
		t.Errorf("audit rows: %v", got)
	}
}
