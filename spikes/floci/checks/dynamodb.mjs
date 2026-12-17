import {
  CreateTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBClient,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { assert, clientConfig, runChecks, unique } from './lib.mjs';

const raw = new DynamoDBClient(clientConfig);
const db = DynamoDBDocumentClient.from(raw);
const TableName = unique('spike-comments');

export const run = () =>
  runChecks('dynamodb', [
    [
      'create table with GSI',
      async () => {
        await raw.send(
          new CreateTableCommand({
            TableName,
            BillingMode: 'PAY_PER_REQUEST',
            AttributeDefinitions: [
              { AttributeName: 'postId', AttributeType: 'S' },
              { AttributeName: 'commentId', AttributeType: 'S' },
              { AttributeName: 'authorId', AttributeType: 'S' },
            ],
            KeySchema: [
              { AttributeName: 'postId', KeyType: 'HASH' },
              { AttributeName: 'commentId', KeyType: 'RANGE' },
            ],
            GlobalSecondaryIndexes: [
              {
                IndexName: 'byAuthor',
                KeySchema: [{ AttributeName: 'authorId', KeyType: 'HASH' }],
                Projection: { ProjectionType: 'ALL' },
              },
            ],
          }),
        );
      },
    ],
    [
      'conditional put rejects a duplicate (idempotency)',
      async () => {
        const item = {
          postId: 'p1',
          commentId: 'c-001',
          authorId: 'u1',
          text: 'hi',
        };
        const put = () =>
          db.send(
            new PutCommand({
              TableName,
              Item: item,
              ConditionExpression: 'attribute_not_exists(commentId)',
            }),
          );
        await put();
        try {
          await put();
        } catch (error) {
          assert(
            error.name === 'ConditionalCheckFailedException',
            `got ${error.name}`,
          );
          return error.name;
        }
        throw new Error('duplicate put was accepted');
      },
    ],
    [
      'Query paginates with Limit and LastEvaluatedKey (cursor pagination)',
      async () => {
        for (let i = 2; i <= 5; i += 1) {
          await db.send(
            new PutCommand({
              TableName,
              Item: {
                postId: 'p1',
                commentId: `c-00${i}`,
                authorId: 'u1',
                text: String(i),
              },
            }),
          );
        }
        const seen = [];
        let ExclusiveStartKey;
        let pages = 0;
        do {
          const out = await db.send(
            new QueryCommand({
              TableName,
              Limit: 2,
              ExclusiveStartKey,
              KeyConditionExpression: 'postId = :p',
              ExpressionAttributeValues: { ':p': 'p1' },
            }),
          );
          seen.push(...out.Items.map((item) => item.commentId));
          ExclusiveStartKey = out.LastEvaluatedKey;
          pages += 1;
        } while (ExclusiveStartKey && pages < 10);
        assert(
          seen.join() === 'c-001,c-002,c-003,c-004,c-005',
          `order/content: ${seen.join()}`,
        );
        return `${pages} pages`;
      },
    ],
    [
      'query the GSI',
      async () => {
        const out = await db.send(
          new QueryCommand({
            TableName,
            IndexName: 'byAuthor',
            KeyConditionExpression: 'authorId = :a',
            ExpressionAttributeValues: { ':a': 'u1' },
          }),
        );
        assert(out.Count === 5, `expected 5 items, got ${out.Count}`);
      },
    ],
    [
      'TTL can be enabled (translation cache expiry)',
      async () => {
        await raw.send(
          new UpdateTimeToLiveCommand({
            TableName,
            TimeToLiveSpecification: {
              Enabled: true,
              AttributeName: 'expiresAt',
            },
          }),
        );
        const out = await raw.send(
          new DescribeTimeToLiveCommand({ TableName }),
        );
        assert(
          out.TimeToLiveDescription?.AttributeName === 'expiresAt',
          JSON.stringify(out.TimeToLiveDescription),
        );
      },
    ],
  ]);
