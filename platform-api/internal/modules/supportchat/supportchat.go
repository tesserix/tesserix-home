// Package supportchat is the platform API's live support chat module: merchants talk to the
// Tesserix support team through a per-environment queue, over a durable event log that the
// console and product relays long-poll. Chats are deleted 30 days after they close.
//
// Customer routes (a product's machine, relaying one merchant user):
//
//	GET  /v1/customer-chats/current        the requester's open or latest chat
//	POST /v1/customer-chats                start (or resume) a chat with a first message
//	GET  /v1/customer-chats/{id}           thread
//	GET  /v1/customer-chats/{id}/events    long-poll stream for that chat
//	POST /v1/customer-chats/{id}/{messages,typing,close}
//
// Operator routes (the console):
//
//	GET  /v1/chats                         the queue and chats, filtered
//	GET  /v1/chats/events                  long-poll stream for an environment
//	GET  /v1/chats/{id}                    thread
//	POST /v1/chats/accept-next, /v1/chats/{id}/{accept,release,close,messages,typing}
package supportchat

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/storage"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/productscope"
)

// Config is what the module needs from the composition root.
type Config struct {
	Pool     *pgxpool.Pool
	Verifier *auth.Verifier
	Log      *slog.Logger
	Scope    *productscope.Registry
	// DevelopmentSubjects are machine subjects whose chats are tagged development.
	DevelopmentSubjects []string
	// AttachmentsBucket is the S3 bucket for chat files; empty disables attachments.
	AttachmentsBucket string
}

// Register mounts the routes.
func Register(mux *http.ServeMux, cfg Config) {
	opts := service.Options{}
	if cfg.AttachmentsBucket != "" {
		awsCfg, err := awsconfig.LoadDefaultConfig(context.Background())
		if err != nil {
			cfg.Log.Error("support chat attachments disabled: aws config failed", slog.Any("err", err))
		} else {
			opts.Store = storage.NewS3(s3.NewFromConfig(awsCfg), cfg.AttachmentsBucket)
		}
	}
	svc := service.New(repository.New(cfg.Pool, repository.DefaultLimits()), opts)
	handler.New(svc, cfg.Log, cfg.Scope, cfg.DevelopmentSubjects).Routes(mux, cfg.Verifier)
}

// SweepResult counts what one sweep changed.
type SweepResult = repository.SweepResult

// Sweep closes chats whose customer went silent for 30 minutes and deletes chats closed over 30 days ago.
// The scheduler runs it; readers also run it lazily so a timeout never waits on the schedule.
func Sweep(ctx context.Context, pool *pgxpool.Pool) (SweepResult, error) {
	return repository.New(pool, repository.DefaultLimits()).Sweep(ctx, time.Now())
}
