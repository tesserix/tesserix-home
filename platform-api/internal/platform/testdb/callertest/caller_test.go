// Package callertest calls testdb from a package of its own. The helper names each database after
// its caller's package; called from testdb's own tests, a bug that named every database after
// testdb instead would pass unnoticed.
package callertest

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

func TestTheDatabaseIsNamedAfterTheCallingPackage(t *testing.T) {
	for name, open := range map[string]func(*testing.T) *pgxpool.Pool{"New": testdb.New, "NewEmpty": testdb.NewEmpty} {
		t.Run(name, func(t *testing.T) {
			var db string
			if err := open(t).QueryRow(context.Background(), "SELECT current_database()").Scan(&db); err != nil {
				t.Fatal(err)
			}
			if !strings.HasPrefix(db, "pa_test_callertest_") {
				t.Fatalf("database %q is not named after the calling package", db)
			}
		})
	}
}
