// Package segment buffers replay chunks into S3 segment objects.
//
// A segment is a concatenation of independent gzip members, one per chunk, so a single chunk can be
// fetched with an S3 ranged GET (offset, length) and gunzipped on its own. Many chunks per object keeps
// the S3 PUT count (and cost) low.
package segment

import (
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
)

// Chunk identifies one replay chunk.
type Chunk struct {
	SessionID string
	App       string
	Seq       uint32
	TS        int64 // epoch ms
}

// Entry is a flushed chunk with its location.
type Entry struct {
	Chunk
	Key    string
	Offset uint64
	Length uint64
}

// PutFunc uploads a finished segment.
type PutFunc func(ctx context.Context, key string, data []byte) error

type buffer struct {
	data    bytes.Buffer
	pending []Entry // Key empty until flush
	since   time.Time
}

// Writer is not safe for concurrent use.
type Writer struct {
	MaxBytes int
	MaxAge   time.Duration
	Put      PutFunc
	Now      func() time.Time
	bufs     map[string]*buffer
}

func New(maxBytes int, maxAge time.Duration, put PutFunc) *Writer {
	return &Writer{MaxBytes: maxBytes, MaxAge: maxAge, Put: put, Now: time.Now, bufs: map[string]*buffer{}}
}

// Add compresses raw (the chunk JSON) as its own gzip member and buffers it.
func (w *Writer) Add(c Chunk, raw []byte) error {
	b := w.bufs[c.App]
	if b == nil {
		b = &buffer{since: w.Now()}
		w.bufs[c.App] = b
	}
	start := b.data.Len()
	zw := gzip.NewWriter(&b.data)
	if _, err := zw.Write(raw); err != nil {
		return err
	}
	if err := zw.Close(); err != nil {
		return err
	}
	b.pending = append(b.pending, Entry{Chunk: c, Offset: uint64(start), Length: uint64(b.data.Len() - start)})
	return nil
}

// Due reports whether any buffer reached the size or age threshold.
func (w *Writer) Due() bool {
	for _, b := range w.bufs {
		if b.data.Len() >= w.MaxBytes || (b.data.Len() > 0 && w.Now().Sub(b.since) >= w.MaxAge) {
			return true
		}
	}
	return false
}

// Key builds the object key for an app segment.
func Key(app string, t time.Time) string {
	return fmt.Sprintf("replay/app=%s/dt=%s/seg-%s.gz", app, t.UTC().Format("2006-01-02"), uuid.NewString())
}

// Flush uploads every non-empty buffer (all of them when force, else only due ones) and returns the entries.
// On upload error the failed buffer is kept for retry.
func (w *Writer) Flush(ctx context.Context, force bool) ([]Entry, error) {
	var out []Entry
	for app, b := range w.bufs {
		if b.data.Len() == 0 {
			continue
		}
		due := b.data.Len() >= w.MaxBytes || w.Now().Sub(b.since) >= w.MaxAge
		if !force && !due {
			continue
		}
		key := Key(app, w.Now())
		if err := w.Put(ctx, key, b.data.Bytes()); err != nil {
			return out, fmt.Errorf("put segment %s: %w", key, err)
		}
		for _, e := range b.pending {
			e.Key = key
			out = append(out, e)
		}
		delete(w.bufs, app)
	}
	return out, nil
}

// Empty reports whether nothing is buffered.
func (w *Writer) Empty() bool {
	for _, b := range w.bufs {
		if b.data.Len() > 0 {
			return false
		}
	}
	return true
}
