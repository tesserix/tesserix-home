// Command aiusagecollect copies the AI gateway's request log into the console ledger; a schedule invokes it.
package main

import (
	"cmp"
	"context"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/aws/aws-lambda-go/lambda"
	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/ssm"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/config"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/database"
)

func run(ctx context.Context) (aiusage.CollectResult, error) {
	var none aiusage.CollectResult
	db, err := config.LoadJob()
	if err != nil {
		return none, err
	}
	ledger, err := database.Open(ctx, db)
	if err != nil {
		return none, fmt.Errorf("open the console database: %w", err)
	}
	defer ledger.Close()

	source, err := openOn(ctx, db, "GATEWAY_DB_NAME", "agentgateway")
	if err != nil {
		return none, fmt.Errorf("open the gateway database: %w", err)
	}
	defer source.Close()

	result, err := aiusage.Collect(ctx, source.Pool, ledger.Pool, time.Now())
	log.Printf("aiusagecollect: %+v", result)
	if err != nil {
		return result, err
	}

	// Caps read the usage just copied. A fault here is logged, not returned: it must not fail the copy.
	if cut, err := enforceCaps(ctx, ledger.Pool); err != nil {
		log.Printf("aiusagecollect: caps not enforced: %v", err)
	} else if len(cut) > 0 {
		log.Printf("aiusagecollect: AI cut at the monthly cap: %v", cut)
	}

	// After the usage copy, so a registry fault never loses usage.
	registry, err := openOn(ctx, db, "REGISTRY_DB_NAME", "agentic_registry_db")
	if err != nil {
		return result, fmt.Errorf("open the registry database: %w", err)
	}
	defer registry.Close()

	agents, err := aiusage.SyncAgents(ctx, registry.Pool, ledger.Pool)
	log.Printf("aiusagecollect: %d agents", agents)
	return result, err
}

// enforceCaps writes the gateway's denylist through SSM; without the parameter (a local run) it does nothing.
func enforceCaps(ctx context.Context, ledger *pgxpool.Pool) ([]string, error) {
	name := os.Getenv("BLOCKED_ACTORS_PARAMETER")
	if name == "" {
		return nil, nil
	}
	cfg, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion("ap-south-1"))
	if err != nil {
		return nil, err
	}
	client := ssm.NewFromConfig(cfg)
	put := func(ctx context.Context, value string) error {
		_, err := client.PutParameter(ctx, &ssm.PutParameterInput{Name: &name, Value: &value, Overwrite: aws.Bool(true)})
		return err
	}
	return aiusage.EnforceCaps(ctx, ledger, put, time.Now())
}

// openOn connects to another database on the console's Postgres server.
func openOn(ctx context.Context, db config.Database, env, name string) (*database.Pool, error) {
	db.Name = cmp.Or(os.Getenv(env), name)
	return database.Open(ctx, db)
}

func main() {
	if os.Getenv("AWS_LAMBDA_FUNCTION_NAME") != "" {
		lambda.Start(run)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if _, err := run(ctx); err != nil {
		log.Fatalf("aiusagecollect: %v", err)
	}
}
