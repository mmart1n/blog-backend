# Floci spike (M1)

Throwaway checks that tell us whether Floci (a local AWS emulator) covers what the blog backend needs:
Cognito, S3, SNS and SQS, DynamoDB, SES and, opt-in, Lambda. The outcome is recorded in
[ADR 0003](../../docs/decisions/0003-local-aws-emulation-floci.md). This folder is not part of the Nx
workspace or CI, and M3 replaces it with the real compose setup.

Region: `eu-central-1` by default (`AWS_REGION` overrides it). Only things AWS forces into `us-east-1`
(CloudFront certificates in ACM, Cognito custom domains) go there, and none are part of this spike.

## Run

All Docker commands use the explicit project name `blog-floci-spike`, so they can only ever touch the
containers and network defined in `compose.yaml`.

```sh
cd spikes/floci
npm install
docker compose -p blog-floci-spike up -d      # Floci + Mailpit, no Docker socket
npm run check                                  # Cognito, S3, SNS/SQS, DynamoDB, SES
```

Lambda needs the Docker socket (Floci starts a container per function), so it is a separate opt-in:

```sh
docker compose -p blog-floci-spike -f compose.yaml -f compose.lambda.yaml up -d
npm run check:lambda                           # everything above plus Lambda
```

Stop and remove only this project's containers and network:

```sh
docker compose -p blog-floci-spike down
```

Mailpit UI: http://localhost:8025. Floci: http://localhost:4566 (bound to 127.0.0.1 only).
