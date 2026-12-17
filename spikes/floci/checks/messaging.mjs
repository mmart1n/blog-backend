import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import {
  CreateTopicCommand,
  PublishCommand,
  SNSClient,
  SubscribeCommand,
} from '@aws-sdk/client-sns';
import {
  assert,
  clientConfig,
  runChecks,
  sleep,
  unique,
  waitFor,
} from './lib.mjs';

const sqs = new SQSClient(clientConfig);
const sns = new SNSClient(clientConfig);

const queueArn = async (QueueUrl) =>
  (
    await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }),
    )
  ).Attributes.QueueArn;

export const run = () =>
  runChecks('sns+sqs', [
    [
      'SNS topic -> SQS subscription with message attributes (raw delivery)',
      async () => {
        const { TopicArn } = await sns.send(
          new CreateTopicCommand({ Name: unique('spike-topic') }),
        );
        const { QueueUrl } = await sqs.send(
          new CreateQueueCommand({ QueueName: unique('spike-sub') }),
        );
        await sns.send(
          new SubscribeCommand({
            TopicArn,
            Protocol: 'sqs',
            Endpoint: await queueArn(QueueUrl),
            Attributes: { RawMessageDelivery: 'true' },
          }),
        );
        await sns.send(
          new PublishCommand({
            TopicArn,
            Message: JSON.stringify({ type: 'comment.created' }),
            MessageAttributes: {
              eventType: { DataType: 'String', StringValue: 'comment.created' },
            },
          }),
        );
        const message = await waitFor(async () => {
          const out = await sqs.send(
            new ReceiveMessageCommand({
              QueueUrl,
              WaitTimeSeconds: 1,
              MessageAttributeNames: ['All'],
            }),
          );
          return out.Messages?.[0];
        });
        assert(message, 'no message arrived within 15s');
        assert(
          JSON.parse(message.Body).type === 'comment.created',
          `body was ${message.Body}`,
        );
        assert(
          message.MessageAttributes?.eventType?.StringValue ===
            'comment.created',
          'message attribute lost',
        );
      },
    ],
    [
      'DLQ: message moves after maxReceiveCount',
      async () => {
        const dlq = await sqs.send(
          new CreateQueueCommand({ QueueName: unique('spike-dlq') }),
        );
        const main = await sqs.send(
          new CreateQueueCommand({
            QueueName: unique('spike-main'),
            Attributes: {
              VisibilityTimeout: '1',
              RedrivePolicy: JSON.stringify({
                deadLetterTargetArn: await queueArn(dlq.QueueUrl),
                maxReceiveCount: 2,
              }),
            },
          }),
        );
        await sqs.send(
          new SendMessageCommand({
            QueueUrl: main.QueueUrl,
            MessageBody: 'poison',
          }),
        );
        // maxReceiveCount is 2: the first two receives deliver the message, and SQS moves it to the
        // DLQ on the receive attempt after that, so a third receive is needed (it returns nothing).
        for (let i = 0; i < 3; i += 1) {
          await sqs.send(
            new ReceiveMessageCommand({
              QueueUrl: main.QueueUrl,
              WaitTimeSeconds: 1,
            }),
          );
          await sleep(1500); // let the visibility timeout expire without deleting
        }
        const moved = await waitFor(async () => {
          const out = await sqs.send(
            new ReceiveMessageCommand({
              QueueUrl: dlq.QueueUrl,
              WaitTimeSeconds: 1,
            }),
          );
          return out.Messages?.[0];
        }, 20_000);
        assert(moved?.Body === 'poison', 'message never reached the DLQ');
      },
    ],
  ]);
