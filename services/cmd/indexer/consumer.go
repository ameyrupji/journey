package main

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/kinesis"
	"github.com/aws/aws-sdk-go-v2/service/kinesis/types"
)

// batch is a group of records read from one shard.
type batch struct {
	shard    string
	payloads [][]byte
	lastSeq  string
	closed   bool // shard ended (resharding)
}

type consumer struct {
	k        *kinesis.Client
	stream   string
	start    types.ShardIteratorType // used when a shard has no checkpoint
	idx, cnt int
	out      chan batch
	log      *slog.Logger
	started  map[string]bool
	cps      map[string]string
}

// shardNumber extracts N from "shardId-00000000000N".
func shardNumber(id string) int {
	i := strings.LastIndexByte(id, '-')
	n, _ := strconv.Atoi(strings.TrimLeft(id[i+1:], "0"))
	return n
}

// mine reports whether this instance owns the shard (static partitioning by SHARD_INDEX / SHARD_COUNT).
func mine(id string, idx, cnt int) bool {
	if cnt <= 1 {
		return true
	}
	return shardNumber(id)%cnt == idx
}

// discover starts a reader for each owned shard not yet running.
func (c *consumer) discover(ctx context.Context) error {
	var token *string
	for {
		in := &kinesis.ListShardsInput{}
		if token != nil {
			in.NextToken = token
		} else {
			in.StreamName = aws.String(c.stream)
		}
		out, err := c.k.ListShards(ctx, in)
		if err != nil {
			return err
		}
		for _, s := range out.Shards {
			id := aws.ToString(s.ShardId)
			if c.started[id] || !mine(id, c.idx, c.cnt) {
				continue
			}
			// A shard whose ending sequence number is set is closed; it may still hold unread records.
			c.started[id] = true
			go c.read(ctx, id)
		}
		if out.NextToken == nil {
			return nil
		}
		token = out.NextToken
	}
}

func (c *consumer) iterator(ctx context.Context, shard, afterSeq string) (*string, error) {
	in := &kinesis.GetShardIteratorInput{StreamName: aws.String(c.stream), ShardId: aws.String(shard)}
	if afterSeq != "" {
		in.ShardIteratorType = types.ShardIteratorTypeAfterSequenceNumber
		in.StartingSequenceNumber = aws.String(afterSeq)
	} else {
		in.ShardIteratorType = c.start
	}
	out, err := c.k.GetShardIterator(ctx, in)
	if err != nil {
		return nil, err
	}
	return out.ShardIterator, nil
}

func (c *consumer) read(ctx context.Context, shard string) {
	last := c.cps[shard]
	var it *string
	backoff := time.Second
	for ctx.Err() == nil {
		if it == nil {
			var err error
			if it, err = c.iterator(ctx, shard, last); err != nil {
				c.log.Error("get shard iterator", "shard", shard, "err", err)
				sleep(ctx, backoff)
				backoff = min(backoff*2, 30*time.Second)
				continue
			}
		}
		out, err := c.k.GetRecords(ctx, &kinesis.GetRecordsInput{ShardIterator: it, Limit: aws.Int32(1000)})
		if err != nil {
			var exp *types.ExpiredIteratorException
			if !errors.As(err, &exp) {
				c.log.Error("get records", "shard", shard, "err", err)
				sleep(ctx, backoff)
				backoff = min(backoff*2, 30*time.Second)
			}
			it = nil
			continue
		}
		backoff = time.Second
		if len(out.Records) > 0 {
			b := batch{shard: shard, payloads: make([][]byte, len(out.Records))}
			for i, r := range out.Records {
				b.payloads[i] = r.Data
			}
			b.lastSeq = aws.ToString(out.Records[len(out.Records)-1].SequenceNumber)
			select {
			case c.out <- b:
				last = b.lastSeq
			case <-ctx.Done():
				return
			}
		}
		if out.NextShardIterator == nil {
			select {
			case c.out <- batch{shard: shard, closed: true}:
			case <-ctx.Done():
			}
			return
		}
		it = out.NextShardIterator
		if len(out.Records) == 0 {
			sleep(ctx, 250*time.Millisecond)
		} else {
			sleep(ctx, 50*time.Millisecond)
		}
	}
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
	case <-ctx.Done():
	}
}
