package storage

import (
	"context"
	"sync"
	"time"
)

// Fake is an in-memory Store for tests: Put simulates the browser's upload, Scan simulates GuardDuty.
type Fake struct {
	mu      sync.Mutex
	objects map[string]*fakeObject
}

type fakeObject struct {
	data        []byte
	contentType string
	scan        string
}

func NewFake() *Fake { return &Fake{objects: map[string]*fakeObject{}} }

func (f *Fake) Put(key, contentType string, data []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.objects[key] = &fakeObject{data: data, contentType: contentType}
}

func (f *Fake) Scan(key, result string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if o := f.objects[key]; o != nil {
		o.scan = result
	}
}

func (f *Fake) Has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.objects[key] != nil
}

func (f *Fake) get(key string) (*fakeObject, error) {
	if o := f.objects[key]; o != nil {
		return o, nil
	}
	return nil, ErrMissing
}

func (f *Fake) PresignPut(_ context.Context, key, contentType string, _ int64, _ time.Duration) (string, map[string]string, error) {
	return "https://fake.invalid/put/" + key, map[string]string{"Content-Type": contentType}, nil
}

func (f *Fake) Stat(_ context.Context, key string) (Info, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	o, err := f.get(key)
	if err != nil {
		return Info{}, err
	}
	return Info{Size: int64(len(o.data)), ContentType: o.contentType}, nil
}

func (f *Fake) Head(_ context.Context, key string, n int64) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	o, err := f.get(key)
	if err != nil {
		return nil, err
	}
	if int64(len(o.data)) < n {
		n = int64(len(o.data))
	}
	return o.data[:n], nil
}

func (f *Fake) ScanStatus(_ context.Context, key string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	o, err := f.get(key)
	if err != nil {
		return "", err
	}
	return o.scan, nil
}

func (f *Fake) PresignGet(_ context.Context, key, _, _ string, _ time.Duration) (string, error) {
	return "https://fake.invalid/get/" + key, nil
}

func (f *Fake) Delete(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, key)
	return nil
}
