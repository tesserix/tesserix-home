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

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/config"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/database"
)

func run(ctx context.Context) (aiusage.CollectResult, error) {
	var none aiusage.CollectResult
	if err := config.LoadSSMEnv(); err != nil {
		return none, err
	}
	cfg, err := config.Load()
	if err != nil {
		return none, err
	}
	ledger, err := database.Open(ctx, cfg.Database)
	if err != nil {
		return none, fmt.Errorf("open the console database: %w", err)
	}
	defer ledger.Close()

	source, err := openOn(ctx, cfg.Database, "GATEWAY_DB_NAME", "agentgateway")
	if err != nil {
		return none, fmt.Errorf("open the gateway database: %w", err)
	}
	defer source.Close()

	result, err := aiusage.Collect(ctx, source.Pool, ledger.Pool, time.Now())
	log.Printf("aiusagecollect: %+v", result)
	if err != nil {
		return result, err
	}

	// After the usage copy, so a registry fault never loses usage.
	registry, err := openOn(ctx, cfg.Database, "REGISTRY_DB_NAME", "agentic_registry_db")
	if err != nil {
		return result, fmt.Errorf("open the registry database: %w", err)
	}
	defer registry.Close()

	agents, err := aiusage.SyncAgents(ctx, registry.Pool, ledger.Pool)
	log.Printf("aiusagecollect: %d agents", agents)
	return result, err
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
