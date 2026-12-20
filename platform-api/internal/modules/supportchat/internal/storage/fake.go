package storage

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// Fake is an in-memory versioned Store for tests: Put simulates the browser's upload (each Put is a new
// version), Scan simulates GuardDuty tagging one version.
type Fake struct {
	mu      sync.Mutex
	objects map[string][]*fakeVersion
}

type fakeVersion struct {
	id          string
	data        []byte
	contentType string
	scan        string
}

func NewFake() *Fake { return &Fake{objects: map[string][]*fakeVersion{}} }

// Put stores a new version and returns its id.
func (f *Fake) Put(key, contentType string, data []byte) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	v := &fakeVersion{id: fmt.Sprintf("v%d", len(f.objects[key])+1), data: data, contentType: contentType}
	f.objects[key] = append(f.objects[key], v)
	return v.id
}

// Scan tags the current version, as GuardDuty does for each new object version.
func (f *Fake) Scan(key, result string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if vs := f.objects[key]; len(vs) > 0 {
		vs[len(vs)-1].scan = result
	}
}

// ScanVersion tags one specific version.
func (f *Fake) ScanVersion(key, version, result string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, v := range f.objects[key] {
		if v.id == version {
			v.scan = result
		}
	}
}

func (f *Fake) Has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.objects[key]) > 0
}

func (f *Fake) find(key, version string) (*fakeVersion, error) {
	vs := f.objects[key]
	if len(vs) == 0 {
		return nil, ErrMissing
	}
	if version == "" {
		return vs[len(vs)-1], nil
	}
	for _, v := range vs {
		if v.id == version {
			return v, nil
		}
	}
	return nil, ErrMissing
}

func (f *Fake) PresignPut(_ context.Context, key, contentType string, _ int64, _ time.Duration) (string, map[string]string, error) {
	return "https://fake.invalid/put/" + key, map[string]string{"Content-Type": contentType}, nil
}

func (f *Fake) Stat(_ context.Context, key string) (Info, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, err := f.find(key, "")
	if err != nil {
		return Info{}, err
	}
	return Info{Size: int64(len(v.data)), ContentType: v.contentType, VersionID: v.id}, nil
}

func (f *Fake) Head(_ context.Context, key, version string, n int64) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, err := f.find(key, version)
	if err != nil {
		return nil, err
	}
	if int64(len(v.data)) < n {
		n = int64(len(v.data))
	}
	return v.data[:n], nil
}

func (f *Fake) ScanStatus(_ context.Context, key, version string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, err := f.find(key, version)
	if err != nil {
		return "", err
	}
	return v.scan, nil
}

func (f *Fake) PresignGet(_ context.Context, key, version, _, _ string, _ time.Duration) (string, error) {
	return "https://fake.invalid/get/" + key + "?versionId=" + version, nil
}

func (f *Fake) Delete(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, key)
	return nil
}
