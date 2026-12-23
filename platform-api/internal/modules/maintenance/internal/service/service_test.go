package service

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC)

func ptr[T any](v T) *T { return &v }

func TestOffClearsEverything(t *testing.T) {
	out, err := Validate(Input{Active: false, Surfaces: []string{"admin"}, Message: ptr("x"), EndsAt: ptr(now.Add(time.Hour))}, now)
	if err != nil || out.Active || len(out.Surfaces) != 0 || out.Surfaces == nil || out.Message != nil || out.EndsAt != nil {
		t.Errorf("off should clear surfaces, message and end, got %+v %v", out, err)
	}
}

func TestOnOrdersAndDedupesSurfaces(t *testing.T) {
	out, err := Validate(Input{Active: true, Surfaces: []string{"onboarding", "storefront", "onboarding"}}, now)
	if err != nil || !slices.Equal(out.Surfaces, []string{"storefront", "onboarding"}) {
		t.Errorf("got %v %v", out.Surfaces, err)
	}
}

func TestOnRefusals(t *testing.T) {
	for name, in := range map[string]Input{
		"no surfaces":     {Active: true},
		"unknown surface": {Active: true, Surfaces: []string{"admin", "checkout"}},
		"long message":    {Active: true, Surfaces: []string{"admin"}, Message: ptr(strings.Repeat("é", MaxMessage+1))},
		"past end":        {Active: true, Surfaces: []string{"admin"}, EndsAt: ptr(now.Add(-time.Minute))},
	} {
		if _, err := Validate(in, now); !errors.Is(err, ErrRefused) {
			t.Errorf("%s: got %v, want ErrRefused", name, err)
		}
	}
}

func TestABlankMessageIsNull(t *testing.T) {
	out, err := Validate(Input{Active: true, Surfaces: []string{"admin"}, Message: ptr("   ")}, now)
	if err != nil || out.Message != nil {
		t.Errorf("got %v %v", out.Message, err)
	}
	out, _ = Validate(Input{Active: true, Surfaces: []string{"admin"}, Message: ptr(strings.Repeat("é", MaxMessage))}, now)
	if out.Message == nil {
		t.Error("a message at the limit (counted in characters, not bytes) was dropped")
	}
}

func TestAction(t *testing.T) {
	if Action(false, true) != "maintenance.on" || Action(true, false) != "maintenance.off" ||
		Action(true, true) != "maintenance.edit" || Action(false, false) != "maintenance.edit" {
		t.Error("audit action names drifted")
	}
}
