// Package awsx builds AWS SDK clients. AWS_ENDPOINT_URL and AWS_CA_BUNDLE are honored by the SDK itself,
// so the same code runs against aws-emulator and real AWS.
package awsx

import (
	"context"
	"os"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/kinesis"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func Config(ctx context.Context) (aws.Config, error) {
	return awsconfig.LoadDefaultConfig(ctx)
}

func Kinesis(cfg aws.Config) *kinesis.Client { return kinesis.NewFromConfig(cfg) }

// S3 uses path-style addressing when a custom endpoint (the emulator) is set.
func S3(cfg aws.Config) *s3.Client {
	return s3.NewFromConfig(cfg, func(o *s3.Options) {
		if os.Getenv("AWS_ENDPOINT_URL") != "" || os.Getenv("AWS_ENDPOINT_URL_S3") != "" {
			o.UsePathStyle = true
		}
	})
}
