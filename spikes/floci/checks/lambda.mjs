import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  GetFunctionConfigurationCommand,
  InvokeCommand,
  LambdaClient,
  ListEventSourceMappingsCommand,
} from '@aws-sdk/client-lambda';
import {
  CloudWatchLogsClient,
  DescribeLogGroupsCommand,
  FilterLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { assert, clientConfig, runChecks, unique, waitFor } from './lib.mjs';

const lambda = new LambdaClient(clientConfig);
const logs = new CloudWatchLogsClient(clientConfig);
const sqs = new SQSClient(clientConfig);
const FunctionName = unique('spike-fn');
const marker = unique('MARKER');
const runtime = process.env.LAMBDA_RUNTIME ?? 'nodejs22.x';

function zipHandler() {
  const dir = mkdtempSync(join(tmpdir(), 'floci-lambda-'));
  writeFileSync(
    join(dir, 'index.mjs'),
    `export const handler = async (event) => { console.log('${marker}', JSON.stringify(event)); return { ok: true }; };\n`,
  );
  execFileSync('zip', ['-q', 'fn.zip', 'index.mjs'], { cwd: dir });
  return readFileSync(join(dir, 'fn.zip'));
}

/**
 * All log text of this function, searched client-side. CloudWatch filter patterns treat
 * characters like `-` specially, so we avoid them and match with `includes` instead.
 */
async function logText() {
  try {
    const out = await logs.send(
      new FilterLogEventsCommand({
        logGroupName: `/aws/lambda/${FunctionName}`,
      }),
    );
    return (out.events ?? []).map((event) => event.message).join('\n');
  } catch {
    return '';
  }
}

async function logGroupsSeen() {
  const out = await logs.send(new DescribeLogGroupsCommand({}));
  return (out.logGroups ?? []).map((group) => group.logGroupName);
}

export const run = () =>
  runChecks('lambda', [
    [
      `create function (${runtime}) and invoke it`,
      async () => {
        await lambda.send(
          new CreateFunctionCommand({
            FunctionName,
            Runtime: runtime,
            Role: 'arn:aws:iam::000000000000:role/spike',
            Handler: 'index.handler',
            Code: { ZipFile: zipHandler() },
          }),
        );
        const ready = await waitFor(
          async () => {
            const cfg = await lambda.send(
              new GetFunctionConfigurationCommand({ FunctionName }),
            );
            return cfg.State === 'Active' || cfg.State === undefined;
          },
          120_000,
          2000,
        );
        assert(
          ready,
          'function never became Active (first run pulls the runtime image, this can be slow)',
        );
        const out = await lambda.send(
          new InvokeCommand({
            FunctionName,
            Payload: JSON.stringify({ ping: 1 }),
          }),
        );
        assert(
          out.StatusCode === 200 && !out.FunctionError,
          `status ${out.StatusCode} error ${out.FunctionError}`,
        );
        assert(
          JSON.parse(Buffer.from(out.Payload).toString()).ok === true,
          'unexpected payload',
        );
      },
    ],
    [
      'invocation logs reach CloudWatch Logs',
      async () => {
        const hit = await waitFor(
          async () => {
            return (await logText()).includes(marker);
          },
          20_000,
          1000,
        );
        assert(
          hit,
          `no ${marker} in /aws/lambda/${FunctionName}; log groups seen: ${JSON.stringify(await logGroupsSeen())}`,
        );
      },
    ],
    [
      'SQS event source mapping invokes the function',
      async () => {
        const { QueueUrl } = await sqs.send(
          new CreateQueueCommand({ QueueName: unique('spike-esm') }),
        );
        const { Attributes } = await sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl,
            AttributeNames: ['QueueArn'],
          }),
        );
        await lambda.send(
          new CreateEventSourceMappingCommand({
            FunctionName,
            EventSourceArn: Attributes.QueueArn,
            BatchSize: 1,
          }),
        );
        await sqs.send(
          new SendMessageCommand({ QueueUrl, MessageBody: 'from-sqs' }),
        );
        const hit = await waitFor(
          async () => {
            return (await logText()).includes('from-sqs');
          },
          60_000,
          2000,
        );
        if (!hit) {
          // Say why: is the mapping enabled, and did the queue drain?
          const mappings = await lambda.send(
            new ListEventSourceMappingsCommand({ FunctionName }),
          );
          const mapping = mappings.EventSourceMappings?.[0];
          const left = await sqs.send(
            new GetQueueAttributesCommand({
              QueueUrl,
              AttributeNames: [
                'ApproximateNumberOfMessages',
                'ApproximateNumberOfMessagesNotVisible',
              ],
            }),
          );
          throw new Error(
            `handler never logged the SQS message; mapping state=${mapping?.State} ` +
              `lastResult=${mapping?.LastProcessingResult}; queue=${JSON.stringify(left.Attributes)}; ` +
              `log groups seen: ${JSON.stringify(await logGroupsSeen())}`,
          );
        }
      },
    ],
  ]);
