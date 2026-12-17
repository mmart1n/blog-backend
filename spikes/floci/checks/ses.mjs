import {
  CreateEmailIdentityCommand,
  SESv2Client,
  SendEmailCommand,
} from '@aws-sdk/client-sesv2';
import {
  ENDPOINT,
  MAILPIT,
  assert,
  clientConfig,
  runChecks,
  unique,
  waitFor,
} from './lib.mjs';

const ses = new SESv2Client(clientConfig);
const from = 'noreply@example.com';
const subject = unique('Spike welcome');

export const run = () =>
  runChecks('ses', [
    [
      'SESv2: verify identity and send an email',
      async () => {
        // The identity persists while the container runs, so a rerun finds it already there.
        try {
          await ses.send(
            new CreateEmailIdentityCommand({ EmailIdentity: from }),
          );
        } catch (error) {
          if (error.name !== 'AlreadyExistsException') {
            throw error;
          }
        }
        const out = await ses.send(
          new SendEmailCommand({
            FromEmailAddress: from,
            Destination: { ToAddresses: ['reader@example.com'] },
            Content: {
              Simple: {
                Subject: { Data: subject },
                Body: {
                  Html: { Data: '<p>Hello</p>' },
                  Text: { Data: 'Hello' },
                },
              },
            },
          }),
        );
        assert(out.MessageId, 'no MessageId');
      },
    ],
    [
      'sent mail is visible at Floci /_aws/ses',
      async () => {
        const res = await fetch(`${ENDPOINT}/_aws/ses`);
        assert(res.ok, `GET /_aws/ses -> ${res.status}`);
        assert(
          (await res.text()).includes(subject),
          'subject not in the inspection endpoint',
        );
      },
    ],
    [
      'mail is relayed over SMTP to Mailpit',
      async () => {
        const found = await waitFor(async () => {
          const res = await fetch(`${MAILPIT}/api/v1/messages`);
          if (!res.ok) {
            return false;
          }
          const body = await res.json();
          return body.messages?.some((m) => m.Subject === subject);
        }, 10_000);
        assert(
          found,
          'message not found in Mailpit (is the stack running with Mailpit and the SMTP env vars?)',
        );
      },
    ],
  ]);
