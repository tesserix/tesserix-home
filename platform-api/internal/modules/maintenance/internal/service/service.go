// Package service holds the maintenance module's state, its validation and its
// queries.
//
// State lives in product_maintenance_changes, one full row per change. The
// newest row is the current state, so reading it and auditing it are the same
// table and cannot disagree.
package service

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/audit"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/idempotency"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/write"
)

// ErrRefused is a well-formed request the service declines. 422 at the edge.
var ErrRefused = errors.New("refused")

// Surfaces are the parts of a product maintenance can close, in display order.
var Surfaces = []string{"storefront", "admin", "onboarding"}

// The environments a product's maintenance is kept for. Each has its own
// switch; a product's development callers read development.
const (
	Production  = "production"
	Development = "development"
)

// IsEnvironment reports whether env is one of the two.
func IsEnvironment(env string) bool { return env == Production || env == Development }

// MaxMessage matches the column's CHECK.
const MaxMessage = 280

// historyLimit bounds the operator's history view. Maintenance is rare; a
// product that has been switched 50 times has a different problem.
const historyLimit = 50

// State is a product's maintenance as a product reads it. Never carries who
// changed it.
type State struct {
	Active   bool       `json:"active"`
	Surfaces []string   `json:"surfaces"`
	Message  *string    `json:"message"`
	EndsAt   *time.Time `json:"ends_at"`
	// UpdatedAt is null only for a product that has never been switched.
	UpdatedAt *time.Time `json:"updated_at"`
}

// Off is the state of a product with no change recorded.
func Off() State { return State{Surfaces: []string{}} }

// Change is one row of the history, for operators only.
type Change struct {
	Active    bool       `json:"active"`
	Surfaces  []string   `json:"surfaces"`
	Message   *string    `json:"message"`
	EndsAt    *time.Time `json:"ends_at"`
	ChangedBy string     `json:"changed_by"`
	ChangedAt time.Time  `json:"changed_at"`
}

// Input is what an operator asks for.
type Input struct {
	Active   bool
	Surfaces []string
	Message  *string
	EndsAt   *time.Time
}

// Validate narrows an Input to the row it will write.
//
// Turning maintenance off clears everything else, so a product never reads a
// stale message or surface list alongside `active: false`.
func Validate(in Input, now time.Time) (Input, error) {
	if !in.Active {
		return Input{Surfaces: []string{}}, nil
	}
	var surfaces []string
	for _, s := range Surfaces {
		if slices.Contains(in.Surfaces, s) {
			surfaces = append(surfaces, s)
		}
	}
	for _, s := range in.Surfaces {
		if !slices.Contains(Surfaces, s) {
			return Input{}, fmt.Errorf("%w: unknown surface %q (want storefront, admin or onboarding)", ErrRefused, s)
		}
	}
	if len(surfaces) == 0 {
		return Input{}, fmt.Errorf("%w: maintenance needs at least one surface", ErrRefused)
	}
	out := Input{Active: true, Surfaces: surfaces, EndsAt: in.EndsAt}
	if in.Message != nil {
		if m := strings.TrimSpace(*in.Message); m != "" {
			if utf8.RuneCountInString(m) > MaxMessage {
				return Input{}, fmt.Errorf("%w: the message is limited to %d characters", ErrRefused, MaxMessage)
			}
			out.Message = &m
		}
	}
	if in.EndsAt != nil {
		if !in.EndsAt.After(now) {
			return Input{}, fmt.Errorf("%w: the expected end must be in the future", ErrRefused)
		}
		u := in.EndsAt.UTC()
		out.EndsAt = &u
	}
	return out, nil
}

// Querier is a pool or a transaction.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Service reads and writes maintenance over a pool.
type Service struct{ pool *pgxpool.Pool }

func New(pool *pgxpool.Pool) *Service { return &Service{pool: pool} }

// Current is the product's newest row in env, or Off.
func (s *Service) Current(ctx context.Context, product, env string) (State, error) {
	return current(ctx, s.pool, product, env)
}

func current(ctx context.Context, q Querier, product, env string) (State, error) {
	var st State
	var at time.Time
	err := q.QueryRow(ctx,
		`SELECT active, surfaces, message, ends_at, changed_at
		   FROM product_maintenance_changes WHERE product_id = $1 AND environment = $2
		  ORDER BY id DESC LIMIT 1`, product, env).
		Scan(&st.Active, &st.Surfaces, &st.Message, &st.EndsAt, &at)
	if errors.Is(err, pgx.ErrNoRows) {
		return Off(), nil
	}
	if err != nil {
		return State{}, fmt.Errorf("reading %s maintenance for %s: %w", env, product, err)
	}
	at = at.UTC()
	st.UpdatedAt = &at
	st.EndsAt = utc(st.EndsAt)
	if st.Surfaces == nil {
		st.Surfaces = []string{}
	}
	return st, nil
}

// History is the product's changes in env, newest first.
func (s *Service) History(ctx context.Context, product, env string) ([]Change, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT active, surfaces, message, ends_at, changed_by, changed_at
		   FROM product_maintenance_changes WHERE product_id = $1 AND environment = $2
		  ORDER BY id DESC LIMIT $3`, product, env, historyLimit)
	if err != nil {
		return nil, fmt.Errorf("reading %s maintenance history for %s: %w", env, product, err)
	}
	defer rows.Close()
	out := []Change{}
	for rows.Next() {
		var c Change
		if err := rows.Scan(&c.Active, &c.Surfaces, &c.Message, &c.EndsAt, &c.ChangedBy, &c.ChangedAt); err != nil {
			return nil, err
		}
		c.ChangedAt = c.ChangedAt.UTC()
		c.EndsAt = utc(c.EndsAt)
		out = append(out, c)
	}
	return out, rows.Err()
}

// Set records a change in env and its audit row in one transaction.
func (s *Service) Set(ctx context.Context, actor, product, env string, in Input, key *idempotency.Key) (write.Result, error) {
	if !IsEnvironment(env) {
		return write.Result{}, fmt.Errorf("%w: unknown environment %q", ErrRefused, env)
	}
	next, err := Validate(in, time.Now())
	if err != nil {
		return write.Result{}, err
	}
	return write.Perform(ctx, s.pool, key, func(ctx context.Context, tx pgx.Tx) (any, audit.Entry, int, error) {
		// Serialise writers per product and environment so "before" below is the row this
		// change actually replaces.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('product_maintenance:' || $1 || ':' || $2))`, product, env); err != nil {
			return nil, audit.Entry{}, 0, err
		}
		before, err := current(ctx, tx, product, env)
		if err != nil {
			return nil, audit.Entry{}, 0, err
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO product_maintenance_changes (product_id, environment, active, surfaces, message, ends_at, changed_by)
			 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			product, env, next.Active, next.Surfaces, next.Message, next.EndsAt, actor); err != nil {
			return nil, audit.Entry{}, 0, fmt.Errorf("recording %s maintenance for %s: %w", env, product, err)
		}
		after, err := current(ctx, tx, product, env)
		if err != nil {
			return nil, audit.Entry{}, 0, err
		}
		return map[string]any{"maintenance": after}, audit.Entry{
			Actor:   actor,
			Action:  Action(before.Active, after.Active),
			Target:  product + "/" + env,
			Summary: map[string]int{"surfaces": len(after.Surfaces)},
		}, 200, nil
	})
}

// Action names a change for the audit trail by what it did to the switch.
func Action(wasActive, isActive bool) string {
	switch {
	case !wasActive && isActive:
		return "maintenance.on"
	case wasActive && !isActive:
		return "maintenance.off"
	}
	return "maintenance.edit"
}

func utc(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	u := t.UTC()
	return &u
}
