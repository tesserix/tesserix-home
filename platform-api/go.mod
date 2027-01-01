module github.com/tesserix/tesserix-home/platform-api

go 1.26.5

require (
	github.com/aws/aws-lambda-go v1.55.1
	github.com/aws/aws-sdk-go-v2 v1.51.1
	github.com/aws/aws-sdk-go-v2/config v1.33.29
	github.com/aws/aws-sdk-go-v2/credentials v1.21.10
	github.com/aws/aws-sdk-go-v2/service/s3 v1.119.2
	github.com/aws/aws-sdk-go-v2/service/secretsmanager v1.52.0
	github.com/aws/aws-sdk-go-v2/service/ssm v1.84.3
	github.com/jackc/pgx/v5 v5.10.0
)

require (
	github.com/aws/aws-sdk-go-v2/aws/protocol/eventstream v1.8.1 // indirect
	github.com/aws/aws-sdk-go-v2/feature/ec2/imds v1.20.13 // indirect
	github.com/aws/aws-sdk-go-v2/internal/configsources v1.5.19 // indirect
	github.com/aws/aws-sdk-go-v2/internal/endpoints/v2 v2.8.19 // indirect
	github.com/aws/aws-sdk-go-v2/internal/v4a v1.5.19 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/accept-encoding v1.13.31 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/checksum v1.11.20 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/presigned-url v1.14.19 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/s3shared v1.21.1 // indirect
	github.com/aws/aws-sdk-go-v2/service/signin v1.15.0 // indirect
	github.com/aws/aws-sdk-go-v2/service/sso v1.40.0 // indirect
	github.com/aws/aws-sdk-go-v2/service/ssooidc v1.45.0 // indirect
	github.com/aws/aws-sdk-go-v2/service/sts v1.56.0 // indirect
	github.com/aws/smithy-go v1.31.2 // indirect
	github.com/coreos/go-oidc/v3 v3.20.0 // indirect
)

require (
	github.com/go-jose/go-jose/v4 v4.1.6
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	github.com/tesserix/tesserix-home/platform-auth v0.0.0
	golang.org/x/oauth2 v0.36.0 // indirect
	golang.org/x/sync v0.23.0 // indirect
	golang.org/x/text v0.42.0 // indirect
)

// platform-auth has no version tags, so the placeholder v0.0.0 require
// above needs a path telling Go where that version lives.
replace github.com/tesserix/tesserix-home/platform-auth => ../platform-auth
