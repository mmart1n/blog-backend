import path from 'node:path';
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from 'testcontainers';

// The same tag and digest as `compose.yaml`, so the tests run the Floci that dev runs. The digest
// pins the exact image: a tag can be moved to another image, a digest cannot.
const IMAGE =
  'floci/floci:2.7.0-compat@sha256:37d3f5ecd1b47105303d609a7aa51a41a0514e0805fc5ff384733a8c2cf9e70a';

// The repo's start script, the same file compose mounts, so the tests get the same user pool as
// dev: the same password rules, token lifetimes and login error settings. Four levels up from this
// file's folder is the repo root: src/lib -> src -> integration-test-helpers -> libs -> root.
const COGNITO_SCRIPT = path.resolve(
  import.meta.dirname,
  '../../../../docker/floci/ready.d/01-cognito.sh',
);

// Where Floci looks for scripts to run at each start.
const COGNITO_SCRIPT_IN_CONTAINER = '/etc/floci/init/ready.d/01-cognito.sh';

const FLOCI_PORT = 4566;

/**
 * The user pool, app client and admin that `startFloci` creates. Throwaway values: they exist only
 * in the test's container.
 */
export const TEST_COGNITO = {
  region: 'eu-central-1',
  userPoolId: 'eu-central-1_BlogTest',
  clientId: 'blog-gateway-test',
  clientSecret: 'test-client-secret',
  adminEmail: 'admin@blog.localhost',
  adminPassword: 'Admin-password1!',
} as const;

// The parts of an email the tests read. Floci returns more fields.
interface FlociEmail {
  Destination: { ToAddresses: string[] };
  Body: { text_part: string | null };
  Timestamp: string;
}

/**
 * Starts a fresh Floci in Docker and waits until the user pool in `TEST_COGNITO` exists. Stop it
 * with `container.stop()` when done.
 */
export function startFloci(): Promise<StartedTestContainer> {
  return (
    new GenericContainer(IMAGE)
      .withCopyFilesToContainer([
        { source: COGNITO_SCRIPT, target: COGNITO_SCRIPT_IN_CONTAINER },
      ])
      .withExposedPorts(FLOCI_PORT)
      // Floci keeps its data in memory here (compose tells it to use the disk), so every test run
      // starts with only the admin and no users from the run before.
      .withEnvironment({
        FLOCI_SERVICES_UI_ENABLED: 'false',
        AWS_DEFAULT_REGION: TEST_COGNITO.region,
        COGNITO_USER_POOL_ID: TEST_COGNITO.userPoolId,
        COGNITO_CLIENT_ID: TEST_COGNITO.clientId,
        COGNITO_CLIENT_SECRET: TEST_COGNITO.clientSecret,
        LOCAL_ADMIN_EMAIL: TEST_COGNITO.adminEmail,
        LOCAL_ADMIN_PASSWORD: TEST_COGNITO.adminPassword,
      })
      // Wait for the last line of the script, not for the port: Floci opens its port first and runs
      // the script after that, so a test that starts too early would find no user pool. If the
      // script fails, Floci stops, and `start()` fails with it.
      .withWaitStrategy(Wait.forLogMessage('Cognito: created user pool'))
      .start()
  );
}

/** The address of Floci's AWS APIs, for the `endpoint` option of an AWS SDK client. */
export function flociEndpoint(floci: StartedTestContainer): string {
  return `http://${floci.getHost()}:${floci.getMappedPort(FLOCI_PORT)}`;
}

/** The six-digit code in the newest email to this address (sign-up or password reset). */
export async function latestEmailCode(
  floci: StartedTestContainer,
  address: string,
): Promise<string> {
  // Floci keeps a copy of every email it sends and lists them here. So the tests need no Mailpit,
  // which is only there for people to read the emails.
  const response = await fetch(`${flociEndpoint(floci)}/_aws/ses`);
  if (!response.ok) {
    throw new Error(
      `Reading Floci's emails failed (${response.status}): ${await response.text()}`,
    );
  }
  const { messages } = (await response.json()) as { messages: FlociEmail[] };

  // Newest first. A test can ask for a second code, and the first one no longer works then. The
  // timestamps are ISO texts, so sorting them as text sorts them by time.
  const newest = messages
    .filter((email) => email.Destination.ToAddresses.includes(address))
    .sort((a, b) => b.Timestamp.localeCompare(a.Timestamp))
    .at(0);

  // No waiting and retrying: Cognito answers a sign-up only after the email was handed over, so a
  // missing email will not appear later. A clear error here is better than a confusing "wrong
  // code" from Cognito in the test.
  const code = newest?.Body.text_part?.match(/\b\d{6}\b/)?.at(0);
  if (code === undefined) {
    throw new Error(`Floci has no email with a code for ${address}`);
  }
  return code;
}
