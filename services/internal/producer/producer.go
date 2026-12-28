// Package producer batches records into Kinesis PutRecords calls.
package producer

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/kinesis"
	"github.com/aws/aws-sdk-go-v2/service/kinesis/types"
)

// API is the subset of the Kinesis client used.
type API interface {
	PutRecords(ctx context.Context, in *kinesis.PutRecordsInput, opts ...func(*kinesis.Options)) (*kinesis.PutRecordsOutput, error)
}

// Sender sends one record and reports when it is durably accepted.
type Sender interface {
	Send(ctx context.Context, partitionKey string, data []byte) error
}

type item struct {
	pk   string
	data []byte
	done chan error
}

// Producer coalesces concurrent Send calls into PutRecords batches.
type Producer struct {
	api       API
	stream    string
	in        chan item
	maxRecs   int
	maxBytes  int
	linger    time.Duration
	retries   int
	wg        sync.WaitGroup
	closeOnce sync.Once
}

func New(api API, stream string) *Producer {
	p := &Producer{api: api, stream: stream, in: make(chan item, 4096), maxRecs: 500, maxBytes: 4 << 20, linger: 20 * time.Millisecond, retries: 3}
	p.wg.Add(1)
	go p.loop()
	return p
}

var ErrClosed = errors.New("producer closed")

func (p *Producer) Send(ctx context.Context, pk string, data []byte) error {
	it := item{pk: pk, data: data, done: make(chan error, 1)}
	select {
	case p.in <- it:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-it.done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close flushes and stops. Send must not be called after Close.
func (p *Producer) Close() {
	p.closeOnce.Do(func() { close(p.in) })
	p.wg.Wait()
}

func (p *Producer) loop() {
	defer p.wg.Done()
	for first := range p.in {
		batch := []item{first}
		size := len(first.data) + len(first.pk)
		timer := time.NewTimer(p.linger)
	collect:
		for len(batch) < p.maxRecs {
			select {
			case it, ok := <-p.in:
				if !ok {
					break collect
				}
				if size+len(it.data)+len(it.pk) > p.maxBytes {
					p.flush(batch)
					batch, size = []item{it}, len(it.data)+len(it.pk)
					continue
				}
				batch = append(batch, it)
				size += len(it.data) + len(it.pk)
			case <-timer.C:
				break collect
			}
		}
		timer.Stop()
		p.flush(batch)
	}
}

func (p *Producer) flush(batch []item) {
	pending := batch
	var lastErr error
	for attempt := 0; attempt <= p.retries && len(pending) > 0; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * 100 * time.Millisecond)
		}
		entries := make([]types.PutRecordsRequestEntry, len(pending))
		for i, it := range pending {
			entries[i] = types.PutRecordsRequestEntry{Data: it.data, PartitionKey: aws.String(it.pk)}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		out, err := p.api.PutRecords(ctx, &kinesis.PutRecordsInput{StreamName: aws.String(p.stream), Records: entries})
		cancel()
		if err != nil {
			lastErr = err
			continue
		}
		var failed []item
		for i, r := range out.Records {
			if r.ErrorCode != nil {
				failed = append(failed, pending[i])
				lastErr = errors.New(aws.ToString(r.ErrorCode) + ": " + aws.ToString(r.ErrorMessage))
			} else {
				pending[i].done <- nil
			}
		}
		pending = failed
	}
	for _, it := range pending {
		it.done <- lastErr
	}
}
