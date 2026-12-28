package producer

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/kinesis"
	"github.com/aws/aws-sdk-go-v2/service/kinesis/types"
)

type fakeAPI struct {
	mu      sync.Mutex
	calls   int
	records int
	failOne bool // fail the first record of the first call
}

func (f *fakeAPI) PutRecords(_ context.Context, in *kinesis.PutRecordsInput, _ ...func(*kinesis.Options)) (*kinesis.PutRecordsOutput, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	out := &kinesis.PutRecordsOutput{}
	for i := range in.Records {
		r := types.PutRecordsResultEntry{}
		if f.failOne && f.calls == 1 && i == 0 {
			r.ErrorCode = aws.String("ProvisionedThroughputExceededException")
		} else {
			f.records++
		}
		out.Records = append(out.Records, r)
	}
	return out, nil
}

func TestBatchesAndRetriesPartialFailure(t *testing.T) {
	f := &fakeAPI{failOne: true}
	p := New(f, "s")
	var wg sync.WaitGroup
	errs := make(chan error, 50)
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- p.Send(context.Background(), "k", []byte("d"))
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	p.Close()
	if f.records != 50 {
		t.Errorf("delivered %d of 50", f.records)
	}
	if f.calls >= 50 {
		t.Errorf("no batching: %d calls", f.calls)
	}
}

type errAPI struct{}

func (errAPI) PutRecords(context.Context, *kinesis.PutRecordsInput, ...func(*kinesis.Options)) (*kinesis.PutRecordsOutput, error) {
	return nil, errors.New("down")
}

func TestPropagatesFailure(t *testing.T) {
	p := New(errAPI{}, "s")
	p.retries = 1
	defer p.Close()
	if err := p.Send(context.Background(), "k", []byte("d")); err == nil {
		t.Fatal("expected error")
	}
}
