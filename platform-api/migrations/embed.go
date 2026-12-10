// Package migrations embeds the platform database migrations.
//
// A package of its own because go:embed cannot reach up out of a package
// directory: the SQL files sit here, so the embed has to as well.
package migrations

import "embed"

// FS holds every NNNN_name.sql at its root (seeds/ is not a migration and is
// not embedded).
//
//go:embed *.sql
var FS embed.FS
