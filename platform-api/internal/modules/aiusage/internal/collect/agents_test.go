package collect_test

import (
	"context"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/collect"
)

func TestAgentsKeepsTheLatestLiveVersionOfEachRegisteredAgent(t *testing.T) {
	gw, ledger := stores(t)
	exec(t, gw, `CREATE SCHEMA registry`)
	exec(t, gw, `CREATE TABLE registry.artifacts (kind text, namespace text, name text, tag text, uid uuid,
		spec jsonb, annotations jsonb, updated_at timestamptz, deletion_timestamp timestamptz)`)
	exec(t, gw, `INSERT INTO registry.artifacts VALUES
		('Agent','roamie','roamie-weather-agent','1.0.0','00000000-0000-0000-0000-000000000001','{"title":"Old"}','{}','2026-01-01',NULL),
		('Agent','roamie','roamie-weather-agent','1.1.0','00000000-0000-0000-0000-000000000002',
			'{"title":"Roamie Weather","model":{"name":"roamie-auto"}}','{"roamie.tesserix.app/release-state":"candidate"}','2026-02-01',NULL),
		('Agent','kora','meal-planner','1.0.0','00000000-0000-0000-0000-000000000005','{}','null','2026-02-01',NULL),
		('Agent','roamie','gone','1.0.0','00000000-0000-0000-0000-000000000003','{}','{}','2026-02-01','2026-03-01'),
		('Skill','roamie','skill','1.0.0','00000000-0000-0000-0000-000000000004','{}','{}','2026-02-01',NULL)`)
	exec(t, ledger, `INSERT INTO ai_agents VALUES ('roamie','removed','x','1','t','m','',now())`)

	n, err := collect.Agents(context.Background(), gw, ledger)
	if err != nil || n != 2 {
		t.Fatalf("agents = %d, %v; want 2", n, err)
	}
	var got string
	if err := ledger.QueryRow(context.Background(), `SELECT string_agg(concat_ws('|',product,name,id,version,title,model,release_state), ';' ORDER BY product DESC) FROM ai_agents`).Scan(&got); err != nil {
		t.Fatal(err)
	}
	want := "roamie|roamie-weather-agent|00000000-0000-0000-0000-000000000002|1.1.0|Roamie Weather|roamie-auto|candidate;kora|meal-planner|00000000-0000-0000-0000-000000000005|1.0.0|||"
	if got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}
