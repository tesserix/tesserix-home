package migrate

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Bootstrap makes the database and the application role the migrations run
// as. admin is a connection to any database on the server (typically
// "postgres") as a user that can create roles and databases. Idempotent: a
// second call only rotates the role's password.
//
// Grants, and why so few: the GKE database is owned by its application role
// (CNPG's bootstrap.primaryOwner sets it explicitly; it is not a Postgres
// default), and db-schema-bootstrap in tesserix-k8s grants tesserix_admin
// nothing beyond that. Here the application role runs
// the migrations, so it owns every table it creates — which is also what
// migration 0039 assumes. It therefore needs only CONNECT and the right to
// create in public. The database stays owned by the admin user: moving
// ownership needs SET ROLE on the app role, which RDS's master user lacks.
func Bootstrap(ctx context.Context, admin *pgx.Conn, dbName, appRole, appPassword string) error {
	db, role := pgx.Identifier{dbName}.Sanitize(), pgx.Identifier{appRole}.Sanitize()

	// quote_literal on the server: CREATE/ALTER ROLE take no bind parameters.
	var pw string
	if err := admin.QueryRow(ctx, `SELECT quote_literal($1::text)`, appPassword).Scan(&pw); err != nil {
		return err
	}

	var roleExists bool
	if err := admin.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)`, appRole).Scan(&roleExists); err != nil {
		return err
	}
	verb := "CREATE"
	if roleExists {
		verb = "ALTER"
	}
	if _, err := admin.Exec(ctx, fmt.Sprintf(`%s ROLE %s WITH LOGIN PASSWORD %s`, verb, role, pw)); err != nil {
		return fmt.Errorf("role %s: %w", appRole, err)
	}

	var dbExists bool
	if err := admin.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)`, dbName).Scan(&dbExists); err != nil {
		return err
	}
	if !dbExists {
		if _, err := admin.Exec(ctx, `CREATE DATABASE `+db); err != nil {
			return fmt.Errorf("database %s: %w", dbName, err)
		}
	}
	if _, err := admin.Exec(ctx, fmt.Sprintf(`GRANT CONNECT ON DATABASE %s TO %s`, db, role)); err != nil {
		return err
	}

	// Schema grants are per database, so they need a connection to it.
	cfg := admin.Config().Copy()
	cfg.Database = dbName
	target, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return fmt.Errorf("connecting to %s: %w", dbName, err)
	}
	defer target.Close(ctx)
	if _, err := target.Exec(ctx, fmt.Sprintf(`GRANT USAGE, CREATE ON SCHEMA public TO %s`, role)); err != nil {
		return fmt.Errorf("schema grants: %w", err)
	}
	return nil
}
