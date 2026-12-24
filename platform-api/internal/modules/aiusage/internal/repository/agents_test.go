package repository_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

func TestAgentsListsRegisteredAgentsWithUsageAndUnregisteredCallers(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `INSERT INTO ai_agents VALUES
		('roamie','roamie-weather-agent','id-1','1.1.0','Roamie Weather','roamie-auto','candidate',now()),
		('roamie','roamie-food-agent','id-2','1.0.0','Roamie Food','roamie-auto','candidate',now())`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO ai_usage_events (span_id, trace_id, occurred_at, gateway, product, provider, request_model,
		input_tokens, output_tokens, cost_usd, cost_source, status_code, outcome, service_name) VALUES
		('1','',now(),'g','roamie','p','m',10,5,0.5,'gateway',200,'ok','roamie-weather'),
		('2','',now(),'g','roamie','p','m',1,1,0,'unpriced',200,'ok','roamie-api-production'),
		('3','',now() - interval '40 days','g','roamie','p','m',99,99,9,'gateway',200,'ok','roamie-food')`)
	if err != nil {
		t.Fatal(err)
	}

	rows, err := repository.New(pool).Agents(ctx, time.Now().Add(-35*24*time.Hour), repository.Filter{Product: "roamie"})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, r := range rows {
		got = append(got, fmt.Sprint(r.Name, " ", r.Registered, " ", r.Requests, " ", r.Tokens, " ", r.CostUSD, " ", r.Unpriced))
	}
	want := "[roamie-weather-agent true 1 15 0.5 0 roamie-api-production false 1 2 0 1 roamie-food-agent true 0 0 0 0]"
	if fmt.Sprint(got) != want {
		t.Fatalf("got %v, want %s", got, want)
	}
}
