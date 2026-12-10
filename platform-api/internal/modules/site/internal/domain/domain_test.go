package domain_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/domain"
)

func TestValidEmailMatchesZod(t *testing.T) {
	for email, want := range map[string]bool{
		"a@b.co": true, "first.last+tag@sub.example.org": true, "o'brien@x.io": true,
		"": false, "a": false, "a@b": false, "a@b.c": false, "@b.co": false, "a@@b.co": false,
		".a@b.co": false, "a..b@c.co": false, "a.@b.co": false, "a b@c.co": false, "a@-b.co": false,
		"Name <a@b.co>": false, "a@b.co,c@d.co": false,
	} {
		if got := domain.ValidEmail(email); got != want {
			t.Errorf("ValidEmail(%q) = %v, want %v", email, got, want)
		}
	}
}

func TestParseContactNormalises(t *testing.T) {
	c, err := domain.ParseContact(domain.ContactInput{FirstName: " Ava ", Email: " A@B.CO ", Message: " hi "})
	if err != nil || c.Name() != "Ava" || c.Email != "a@b.co" || c.Message != "hi" || c.OrganisationName() != "Ava" {
		t.Fatalf("%+v %v", c, err)
	}
	if _, err := domain.ParseContact(domain.ContactInput{FirstName: "A", Email: "a@b.co", Message: strings.Repeat("é", 10001)}); !errors.Is(err, domain.ErrInvalid) {
		t.Errorf("limits count characters, not bytes: %v", err)
	}
	if a, b := c.Hash(), (domain.Contact{Email: "a@b.co", Message: "other"}).Hash(); a == b {
		t.Errorf("the hash ignores the message")
	}
}
