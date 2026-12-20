// Package storage is the object store behind chat attachments: presigned transfers, header reads and scan results.
package storage

import (
	"context"
	"errors"
	"io"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// ErrMissing means the object is not there (never uploaded, or already expired).
var ErrMissing = errors.New("object missing")

// ScanTag is the tag GuardDuty Malware Protection writes on every object it scans.
const ScanTag = "GuardDutyMalwareScanStatus"

// Scan results as GuardDuty reports them; an absent tag means the scan has not finished.
const (
	ScanClean    = "NO_THREATS_FOUND"
	ScanInfected = "THREATS_FOUND"
)

type Info struct {
	Size        int64
	ContentType string
	// VersionID names the exact bytes inspected; every later read and verdict is pinned to it.
	VersionID string
}

// Store is the narrow surface the service needs; tests use an in-memory fake.
type Store interface {
	PresignPut(ctx context.Context, key, contentType string, size int64, ttl time.Duration) (url string, headers map[string]string, err error)
	Stat(ctx context.Context, key string) (Info, error)
	Head(ctx context.Context, key, version string, n int64) ([]byte, error)
	ScanStatus(ctx context.Context, key, version string) (string, error)
	PresignGet(ctx context.Context, key, version, filename, contentType string, ttl time.Duration) (string, error)
	Delete(ctx context.Context, key string) error
}

type S3 struct {
	client  *s3.Client
	presign *s3.PresignClient
	bucket  string
}

func NewS3(client *s3.Client, bucket string) *S3 {
	return &S3{client: client, presign: s3.NewPresignClient(client), bucket: bucket}
}

func (s *S3) PresignPut(ctx context.Context, key, contentType string, size int64, ttl time.Duration) (string, map[string]string, error) {
	req, err := s.presign.PresignPutObject(ctx, &s3.PutObjectInput{
		Bucket: &s.bucket, Key: &key, ContentType: &contentType, ContentLength: aws.Int64(size),
	}, s3.WithPresignExpires(ttl))
	if err != nil {
		return "", nil, err
	}
	return req.URL, map[string]string{"Content-Type": contentType}, nil
}

func (s *S3) Stat(ctx context.Context, key string) (Info, error) {
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &s.bucket, Key: &key})
	if err != nil {
		return Info{}, missing(err)
	}
	return Info{Size: aws.ToInt64(out.ContentLength), ContentType: aws.ToString(out.ContentType), VersionID: aws.ToString(out.VersionId)}, nil
}

func (s *S3) Head(ctx context.Context, key, version string, n int64) ([]byte, error) {
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{Bucket: &s.bucket, Key: &key, VersionId: aws.String(version), Range: aws.String("bytes=0-" + itoa(n-1))})
	if err != nil {
		return nil, missing(err)
	}
	defer out.Body.Close()
	return io.ReadAll(io.LimitReader(out.Body, n))
}

func (s *S3) ScanStatus(ctx context.Context, key, version string) (string, error) {
	out, err := s.client.GetObjectTagging(ctx, &s3.GetObjectTaggingInput{Bucket: &s.bucket, Key: &key, VersionId: aws.String(version)})
	if err != nil {
		return "", missing(err)
	}
	for _, t := range out.TagSet {
		if aws.ToString(t.Key) == ScanTag {
			return aws.ToString(t.Value), nil
		}
	}
	return "", nil
}

// PresignGet forces a download with the stored type so a browser never renders an upload as a page.
func (s *S3) PresignGet(ctx context.Context, key, version, filename, contentType string, ttl time.Duration) (string, error) {
	req, err := s.presign.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket: &s.bucket, Key: &key, VersionId: aws.String(version),
		ResponseContentType:        &contentType,
		ResponseContentDisposition: aws.String(`attachment; filename*=UTF-8''` + escapeName(filename)),
	}, s3.WithPresignExpires(ttl))
	if err != nil {
		return "", err
	}
	return req.URL, nil
}

func (s *S3) Delete(ctx context.Context, key string) error {
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &s.bucket, Key: &key})
	return err
}

func missing(err error) error {
	var nf interface{ ErrorCode() string }
	if errors.As(err, &nf) {
		switch nf.ErrorCode() {
		case "NotFound", "NoSuchKey":
			return ErrMissing
		}
	}
	return err
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

func escapeName(name string) string {
	const hex = "0123456789ABCDEF"
	var out []byte
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == '_' {
			out = append(out, c)
			continue
		}
		out = append(out, '%', hex[c>>4], hex[c&15])
	}
	return string(out)
}
