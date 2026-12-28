package capture

import (
	"bytes"
	"context"
	"errors"
	"io"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"
)

// S3Source reads the published setting from a bucket.
type S3Source struct {
	Client *s3.Client
	Bucket string
	// Key is the object to read; empty means the capture setting (Key). Other published settings (feature flags) use their own.
	Key string
}

func (s S3Source) Fetch(ctx context.Context, etag string) ([]byte, string, bool, error) {
	in := &s3.GetObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(s.key())}
	if etag != "" {
		in.IfNoneMatch = aws.String(etag)
	}
	out, err := s.Client.GetObject(ctx, in)
	if err != nil {
		var ae smithy.APIError
		if errors.As(err, &ae) {
			switch ae.ErrorCode() {
			case "NoSuchKey", "NotFound":
				return nil, "", false, ErrNotFound
			case "NotModified":
				return nil, etag, false, nil
			}
		}
		var re interface{ HTTPStatusCode() int }
		if errors.As(err, &re) && re.HTTPStatusCode() == 304 {
			return nil, etag, false, nil
		}
		return nil, "", false, err
	}
	defer out.Body.Close()
	b, err := io.ReadAll(io.LimitReader(out.Body, 1<<20))
	if err != nil {
		return nil, "", false, err
	}
	return b, aws.ToString(out.ETag), true, nil
}

// Publish writes the setting where ingest reads it.
func Publish(ctx context.Context, c *s3.Client, bucket string, cfg *Config) error {
	_, err := c.PutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(bucket), Key: aws.String(Key), Body: bytes.NewReader(cfg.Encode()),
		ContentType: aws.String("application/json"), CacheControl: aws.String("no-store"),
	})
	return err
}

func (s S3Source) key() string {
	if s.Key != "" {
		return s.Key
	}
	return Key
}

// PublishObject writes any small JSON setting to a key in the bucket (the flags settings use it).
func PublishObject(ctx context.Context, c *s3.Client, bucket, key string, body []byte) error {
	_, err := c.PutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(bucket), Key: aws.String(key), Body: bytes.NewReader(body),
		ContentType: aws.String("application/json"), CacheControl: aws.String("no-store"),
	})
	return err
}
