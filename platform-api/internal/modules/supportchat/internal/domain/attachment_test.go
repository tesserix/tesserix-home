package domain_test

import (
	"strings"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
)

func TestValidateAcceptsOnlyTheAllowlistWithinSizeLimits(t *testing.T) {
	cases := []struct {
		name, file, ctype string
		size              int64
		ok                bool
	}{
		{"png", "shot.PNG", "image/png", 1 << 20, true},
		{"jpeg ext", "a.jpeg", "image/jpeg", 10, true},
		{"pdf", "invoice.pdf", "application/pdf", 9 << 20, true},
		{"pdf too big", "invoice.pdf", "application/pdf", 11 << 20, false},
		{"png too big", "a.png", "image/png", 6 << 20, false},
		{"svg is refused", "a.svg", "image/svg+xml", 10, false},
		{"html is refused", "a.html", "text/html", 10, false},
		{"exe is refused", "a.exe", "application/octet-stream", 10, false},
		{"no extension", "README", "text/plain", 10, false},
		{"type must match extension", "a.png", "application/pdf", 10, false},
		{"empty file", "a.png", "image/png", 0, false},
		{"charset suffix tolerated", "a.txt", "text/plain; charset=utf-8", 10, true},
	}
	for _, c := range cases {
		_, _, err := domain.Validate(c.file, c.ctype, c.size)
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok=%v", c.name, err, c.ok)
		}
	}
}

func TestSanitizeFilenameStripsPathsAndControls(t *testing.T) {
	for in, want := range map[string]string{
		"../../etc/passwd.png": "passwd.png",
		`C:\Users\me\shot.png`: "shot.png",
		"  .hidden.png":        "hidden.png",
		"a\x00b\n.png":         "ab.png",
		`we"ird<name>.pdf`:     "weirdname.pdf",
		"..":                   "",
	} {
		if got := domain.SanitizeFilename(in); got != want {
			t.Errorf("SanitizeFilename(%q) = %q, want %q", in, got, want)
		}
	}
	long := domain.SanitizeFilename(strings.Repeat("a", 300) + ".png")
	if len([]rune(long)) != 120 || !strings.HasSuffix(long, ".png") {
		t.Errorf("long name = %d runes %q, want 120 ending .png", len([]rune(long)), long[len(long)-8:])
	}
}

func TestSniffRefusesContentThatIsNotWhatItClaims(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\nrest")
	if !domain.SniffMatches("image/png", png) {
		t.Fatal("a real png must pass")
	}
	if domain.SniffMatches("image/png", []byte("<html><script>alert(1)</script>")) {
		t.Fatal("html renamed .png must fail")
	}
	if domain.SniffMatches("application/pdf", []byte("MZ\x90\x00 executable")) {
		t.Fatal("an executable named .pdf must fail")
	}
	if !domain.SniffMatches("image/webp", []byte("RIFF\x00\x00\x00\x00WEBPVP8 ")) || domain.SniffMatches("image/webp", []byte("RIFF\x00\x00\x00\x00WAVEfmt ")) {
		t.Fatal("webp must require the WEBP form type")
	}
	if domain.SniffMatches("text/plain", []byte("<!doctype html><script>x</script>")) || domain.SniffMatches("text/csv", []byte("a,b\x00c")) {
		t.Fatal("markup or binary posing as text must fail")
	}
	if !domain.SniffMatches("text/csv", []byte("name,total\nAcme,10\n")) {
		t.Fatal("a plain csv must pass")
	}
	if domain.SniffMatches("application/x-msdownload", []byte("MZ")) {
		t.Fatal("an unknown type never matches")
	}
}
