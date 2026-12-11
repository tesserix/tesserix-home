// Command migrate applies the platform migrations, and with BOOTSTRAP=1 first
// creates the database and application role they run as.
//
// Connection: TESSERIX_DB_HOST/PORT/NAME/USER/PASSWORD describe the
// APPLICATION connection (the same variables the service reads). Bootstrap
// additionally reads ADMIN_SECRET_ARN — an RDS-managed Secrets Manager secret
// with {"username","password"} — and connects with it to create what the
// application connection then uses.
//
// As a Lambda (AWS_LAMBDA_FUNCTION_NAME set) it runs once per invocation and
// returns the applied filenames; otherwise it is a CLI.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-lambda-go/lambda"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/secretsmanager"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/config"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/migrate"
	"github.com/tesserix/tesserix-home/platform-api/migrations"
)

type secretGetter func(ctx context.Context, arn string) (string, error)

func main() {
	run := func(ctx context.Context) ([]string, error) {
		// On Lambda the app password arrives through SSM_ENV (infra/aws).
		if err := config.LoadSSMEnv(); err != nil {
			return nil, err
		}
		return execute(ctx, os.Getenv, awsSecret, migrations.FS)
	}
	if os.Getenv("AWS_LAMBDA_FUNCTION_NAME") != "" {
		lambda.Start(run)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	applied, err := run(ctx)
	if err != nil {
		log.Fatalf("migrate: %v", err)
	}
	log.Printf("migrate: applied %d migration(s): %s", len(applied), strings.Join(applied, ", "))
}

func execute(ctx context.Context, getenv func(string) string, getSecret secretGetter, fsys fs.FS) ([]string, error) {
	var missing []string
	need := func(k string) string {
		v := getenv(k)
		if v == "" {
			missing = append(missing, k)
		}
		return v
	}
	or := func(k, d string) string {
		if v := getenv(k); v != "" {
			return v
		}
		return d
	}
	host, user, password := need("TESSERIX_DB_HOST"), need("TESSERIX_DB_USER"), need("TESSERIX_DB_PASSWORD")
	port, name, sslmode := or("TESSERIX_DB_PORT", "5432"), or("TESSERIX_DB_NAME", "tesserix_admin"), or("TESSERIX_DB_SSLMODE", "require")
	bootstrap := getenv("BOOTSTRAP") == "1"
	var arn string
	if bootstrap {
		arn = need("ADMIN_SECRET_ARN")
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("missing environment: %s", strings.Join(missing, ", "))
	}

	dsn := func(u, p, db string) string {
		return (&url.URL{
			Scheme:   "postgres",
			User:     url.UserPassword(u, p),
			Host:     net.JoinHostPort(host, port),
			Path:     "/" + db,
			RawQuery: "sslmode=" + url.QueryEscape(sslmode),
		}).String()
	}

	if bootstrap {
		raw, err := getSecret(ctx, arn)
		if err != nil {
			return nil, fmt.Errorf("reading the admin secret: %w", err)
		}
		var s struct {
			User string `json:"username"`
			Pass string `json:"password"`
		}
		// Not wrapped with the payload: the error would carry the password.
		if err := json.Unmarshal([]byte(raw), &s); err != nil || s.User == "" || s.Pass == "" {
			return nil, errors.New("the admin secret is not JSON with username and password")
		}
		admin, err := pgx.Connect(ctx, dsn(s.User, s.Pass, "postgres"))
		if err != nil {
			return nil, fmt.Errorf("connecting as the admin user: %w", err)
		}
		err = migrate.Bootstrap(ctx, admin, name, user, password)
		admin.Close(ctx)
		if err != nil {
			return nil, fmt.Errorf("bootstrap: %w", err)
		}
	}

	pool, err := pgxpool.New(ctx, dsn(user, password, name))
	if err != nil {
		return nil, err
	}
	defer pool.Close()
	return migrate.Run(ctx, pool, fsys)
}

func awsSecret(ctx context.Context, arn string) (string, error) {
	cfg, err := awsconfig.LoadDefaultConfig(ctx)
	if err != nil {
		return "", err
	}
	out, err := secretsmanager.NewFromConfig(cfg).GetSecretValue(ctx, &secretsmanager.GetSecretValueInput{SecretId: &arn})
	if err != nil {
		return "", err
	}
	if out.SecretString == nil {
		return "", errors.New("secret has no string value")
	}
	return *out.SecretString, nil
}
