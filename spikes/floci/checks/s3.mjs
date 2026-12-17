import {
  CreateBucketCommand,
  GetObjectCommand,
  PutBucketNotificationConfigurationCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import {
  REGION,
  assert,
  clientConfig,
  runChecks,
  unique,
  waitFor,
} from './lib.mjs';

const s3 = new S3Client({ ...clientConfig, forcePathStyle: true });
const sqs = new SQSClient(clientConfig);
const bucket = unique('spike-bucket');

export const run = () =>
  runChecks('s3', [
    // Outside us-east-1 AWS requires a LocationConstraint, so this also checks Floci honours that.
    [
      'create bucket in the configured region',
      async () => {
        await s3.send(
          new CreateBucketCommand({
            Bucket: bucket,
            CreateBucketConfiguration: { LocationConstraint: REGION },
          }),
        );
      },
    ],
    [
      'presigned PUT upload, then GET returns the same bytes',
      async () => {
        const url = await getSignedUrl(
          s3,
          new PutObjectCommand({
            Bucket: bucket,
            Key: 'covers/a.png',
            ContentType: 'image/png',
          }),
          {
            expiresIn: 60,
          },
        );
        const body = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        const put = await fetch(url, {
          method: 'PUT',
          body,
          headers: { 'content-type': 'image/png' },
        });
        assert(put.ok, `presigned PUT failed: ${put.status}`);
        const got = await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: 'covers/a.png' }),
        );
        assert(
          Buffer.compare(
            Buffer.from(await got.Body.transformToByteArray()),
            body,
          ) === 0,
          'bytes differ',
        );
        return `url host=${new URL(url).host}`;
      },
    ],
    [
      'ObjectCreated event notification reaches SQS',
      async () => {
        const { QueueUrl } = await sqs.send(
          new CreateQueueCommand({ QueueName: unique('spike-s3-events') }),
        );
        const attrs = await sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl,
            AttributeNames: ['QueueArn'],
          }),
        );
        await s3.send(
          new PutBucketNotificationConfigurationCommand({
            Bucket: bucket,
            NotificationConfiguration: {
              QueueConfigurations: [
                {
                  QueueArn: attrs.Attributes.QueueArn,
                  Events: ['s3:ObjectCreated:*'],
                },
              ],
            },
          }),
        );
        await s3.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: 'covers/b.png',
            Body: 'x',
          }),
        );
        // Like AWS, the queue may first receive an `s3:TestEvent` when the notification is
        // configured. Skip anything that is not about our object.
        const seen = [];
        const message = await waitFor(async () => {
          const out = await sqs.send(
            new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 1 }),
          );
          const received = out.Messages?.[0];
          if (received) {
            seen.push(received.Body.slice(0, 80));
          }
          return received?.Body.includes('covers/b.png') ? received : undefined;
        });
        assert(
          message,
          `no ObjectCreated event for covers/b.png within 15s, saw: ${JSON.stringify(seen)}`,
        );
      },
    ],
  ]);
