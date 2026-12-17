export const ENDPOINT = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
export const MAILPIT = process.env.MAILPIT_URL ?? 'http://localhost:8025';
// eu-central-1 by default. Only things AWS forces into us-east-1 (CloudFront certificates in ACM,
// Cognito custom domains) belong elsewhere, and none of those are part of this spike.
export const REGION = process.env.AWS_REGION ?? 'eu-central-1';

/** Shared client options: any non-empty credentials work against Floci. */
export const clientConfig = {
  endpoint: ENDPOINT,
  region: REGION,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polling helper: keeps calling `fn` until it returns a truthy value or `timeoutMs` passes.
 *
 * `fn` makes ONE quick attempt and returns right away: the thing it was looking for (truthy),
 * or `undefined`/`false` if it is not there yet. The waiting and the retrying happen here.
 * Returns the truthy value, or `undefined` if time ran out.
 */
export async function waitFor(fn, timeoutMs = 15_000, everyMs = 500) {
  const deadline = Date.now() + timeoutMs;

  // Loops until one of the two `return`s below.
  for (;;) {
    // One attempt. This finishes quickly even when nothing is found yet.
    const value = await fn();

    // Found what we were waiting for: stop and hand it back.
    if (value) {
      return value;
    }

    // Not found, and out of time: give up.
    if (Date.now() > deadline) {
      return undefined;
    }

    // Not found, still time left: pause briefly, then loop and try again.
    await sleep(everyMs);
  }
}

export const unique = (prefix) => `${prefix}-${Date.now().toString(36)}`;

export function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/**
 * Runs named checks one by one. A failing check does not stop the others.
 * Each `run` may return a short string of detail that ends up in the results table.
 */
export async function runChecks(service, checks) {
  const results = [];
  for (const [name, run] of checks) {
    try {
      const detail = await run();
      results.push({ service, name, ok: true, detail: detail ?? '' });
    } catch (error) {
      results.push({
        service,
        name,
        ok: false,
        detail: String(error?.message ?? error).split('\n')[0],
      });
    }
  }
  return results;
}
