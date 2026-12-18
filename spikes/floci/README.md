# Floci spike (M1)

Throwaway checks that tell us whether Floci (a local AWS emulator) covers what the blog backend needs:
Cognito, S3, SNS and SQS, DynamoDB, SES and, opt-in, Lambda. The outcome is recorded in
[ADR 0003](../../docs/decisions/0003-local-aws-emulation-floci.md). This folder is not part of the Nx
workspace or CI, and M3 replaces it with the real compose setup.

Region: `eu-central-1` by default (`AWS_REGION` overrides it). Only things AWS forces into `us-east-1`
(CloudFront certificates in ACM, Cognito custom domains) go there, and none are part of this spike.

## Run

The main stack (`compose.yaml` at the repo root, ADR 0008) also uses port 4566, so stop it first with
`npm run infra:down` from the repo root.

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

## Stop everything

Stop and remove only this project's containers and network. Pass the same `-f` files you started
with, so the override is included when you ran the Lambda checks:

```sh
docker compose -p blog-floci-spike down                                            # base stack
docker compose -p blog-floci-spike -f compose.yaml -f compose.lambda.yaml down     # started with Lambda
```

### If you ran the Lambda checks

Floci starts one extra container per Lambda function. Compose did not create them, so `down` does not
know about them and could in principle leave them running. They could also keep the network in use, in
which case `down` reports that the network has active endpoints. In our own run `down` left none behind
(only the three unrelated containers on the machine remained), so this is a precaution, not an expected
step. Check anyway.

1. Run `down` as above, then list what is left:
   ```sh
   docker ps -a
   ```
2. Floci names its function containers `floci-aws-<function name>-<suffix>` (for example
   `floci-aws-spike-fn-mxruhaa2-a2fd4547`), and their image shows as a bare ID, not a named image. List
   only those:
   ```sh
   docker ps -a --filter "name=floci-aws-"
   ```
3. Remove only the ones that list shows, by explicit name or ID:
   ```sh
   docker rm -f <container-name-or-id>
   ```
   Do not use `docker container prune`, `docker system prune` or a wildcard, because they also remove
   your other stopped containers.
4. If `down` could not remove the network, run it again once those containers are gone.

The pulled images (Floci, Mailpit and the Lambda runtime) stay on disk until you remove them yourself
with `docker rmi <image>`.

Mailpit UI: http://localhost:8025. Floci: http://localhost:4566 (bound to 127.0.0.1 only).
