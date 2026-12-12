package federation

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
)

// Ported from mark8ly services/marketplace-api/internal/awssign/transport.go.
//
// The function-URL front end rewrites or appends these before verifying the
// signature, so signing them yields a 403.
var sigv4Unsigned = regexp.MustCompile(`(?i)^(x-forwarded-(for|proto|port|host)|forwarded|x-amzn-.*)$`)

type sigv4Transport struct {
	base   http.RoundTripper
	creds  aws.CredentialsProvider
	region string
	signer *v4.Signer
}

// NewSigV4Transport returns a RoundTripper that SigV4-signs every request for
// service "lambda" in region — an IAM-auth Lambda function URL. Credentials are
// retrieved per request (the provider caches and refreshes them), so rotating
// role credentials are picked up.
func NewSigV4Transport(base http.RoundTripper, creds aws.CredentialsProvider, region string) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	return &sigv4Transport{base: base, creds: creds, region: region, signer: v4.NewSigner()}
}

func (t *sigv4Transport) RoundTrip(req *http.Request) (*http.Response, error) {
	// RoundTrip must not modify the caller's request.
	out := req.Clone(req.Context())
	var body []byte
	if req.Body != nil && req.Body != http.NoBody {
		b, err := io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return nil, fmt.Errorf("sigv4: read body: %w", err)
		}
		body = b
		out.Body = io.NopCloser(bytes.NewReader(b))
		out.ContentLength = int64(len(b))
	}
	sum := sha256.Sum256(body)
	hash := hex.EncodeToString(sum[:])
	out.Header.Set("X-Amz-Content-Sha256", hash)

	creds, err := t.creds.Retrieve(req.Context())
	if err != nil {
		return nil, fmt.Errorf("sigv4: credentials: %w", err)
	}

	// Sign a copy without the headers the front end rewrites, then put them back.
	held := http.Header{}
	for k, v := range out.Header {
		if sigv4Unsigned.MatchString(k) {
			held[k] = v
			out.Header.Del(k)
		}
	}
	if err := t.signer.SignHTTP(req.Context(), creds, out, hash, "lambda", t.region, time.Now()); err != nil {
		return nil, fmt.Errorf("sigv4: sign: %w", err)
	}
	for k, v := range held {
		out.Header[k] = v
	}
	return t.base.RoundTrip(out)
}
