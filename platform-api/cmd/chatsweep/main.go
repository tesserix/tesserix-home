// Command chatsweep runs the support chat timeout and retention pass once; a schedule invokes it.
package main

import (
	"context"
	"log"
	"os"
	"time"

	"github.com/aws/aws-lambda-go/lambda"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/config"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/database"
)

func run(ctx context.Context) (supportchat.SweepResult, error) {
	if err := config.LoadSSMEnv(); err != nil {
		return supportchat.SweepResult{}, err
	}
	cfg, err := config.Load()
	if err != nil {
		return supportchat.SweepResult{}, err
	}
	pool, err := database.Open(ctx, cfg.Database)
	if err != nil {
		return supportchat.SweepResult{}, err
	}
	defer pool.Close()
	return supportchat.Sweep(ctx, pool.Pool)
}

func main() {
	if os.Getenv("AWS_LAMBDA_FUNCTION_NAME") != "" {
		lambda.Start(run)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	res, err := run(ctx)
	if err != nil {
		log.Fatalf("chatsweep: %v", err)
	}
	log.Printf("chatsweep: %+v", res)
}
