/*
 * Error reporting to Sentry (ADR 0021): unexpected errors go to one place where they are grouped
 * (the same bug a thousand times is one "issue"), counted, and announced when something new
 * breaks. The logs still record every error; Sentry is what someone actually watches.
 *
 * Errors only. Tracing stays with OpenTelemetry (ADR 0019), so this sets up no Sentry tracing and
 * patches no library: our own code decides what to report (the error middleware, the crash
 * handlers), and `openTelemetryIntegration()` only reads the active OTel span to put its trace id
 * on the error, so an error in Sentry leads to its trace in Jaeger.
 */
import * as Sentry from '@sentry/node';
import { scrubSecrets } from '../redaction/scrub.ts';

export interface ErrorReportingOptions {
  /** The Sentry project's address, from `SENTRY_DSN`. */
  dsn: string;
  /** `local`, `dev` or `prod`, shown on every error so they can be filtered apart. */
  environment: string;
  /** Put on every error as the `service` tag, so one Sentry view can tell services apart. */
  serviceName: string;
  /** Tests only: where events go instead of Sentry. */
  transport?: Sentry.NodeOptions['transport'];
}

export interface ErrorReporter {
  /**
   * Sends one error to Sentry, in the background: it returns at once and never throws, so a
   * Sentry outage can't break the request or the crash handling that reports. The correlation id,
   * when there is one, becomes a tag, so the `X-Request-Id` a user quotes finds the error.
   */
  report(error: unknown, context?: { correlationId?: string }): void;
  /**
   * Sends what is still queued, waits at most `timeoutMs`, then turns reporting off. Resolves
   * `true` if everything went out in time. Required, not defaulted: the shutdown and the crash
   * handler each fit it into their own time budget.
   */
  close(timeoutMs: number): Promise<boolean>;
}

/**
 * Starts Sentry for this process. Sentry keeps one client per process (like OpenTelemetry's
 * global provider), so this is called once, from `main.ts`, and only when `SENTRY_DSN` is set:
 * without it, nothing is started and nothing is sent.
 */
export function startErrorReporting(
  options: ErrorReportingOptions,
): ErrorReporter {
  Sentry.init({
    dsn: options.dsn,
    environment: options.environment,
    // `undefined` outside tests, and Sentry then uses its normal HTTPS transport.
    transport: options.transport,
    // Sentry turns on about 30 integrations by default, and `integrations` below is ADDED to them,
    // not used instead, unless this is `false`. The defaults we must not have:
    // - `Http` and `Express` patch the same modules as OpenTelemetry, a second time;
    // - `OnUncaughtException` and `OnUnhandledRejection` install crash handlers next to ours,
    //   which can exit the process on their own;
    // - `LocalVariables` sends the values of local variables with every stack frame (a variable
    //   called `password` would go to Sentry), `ContextLines` sends lines of our source code,
    //   `Console` every console call, `Modules` every package and version we use.
    // The tests count the process's crash listeners, so this line can't silently go missing.
    defaultIntegrations: false,
    // Chosen one by one, like the OpenTelemetry instrumentations:
    integrations: [
      // Follows `error.cause`, so "could not load post" also shows the database error behind it.
      Sentry.linkedErrorsIntegration(),
      // Drops an error sent twice in a row (reported by the middleware and again by a caller).
      Sentry.dedupeIntegration(),
      // Keeps function names readable in stack traces when a library wraps functions.
      Sentry.functionToStringIntegration(),
      // The runtime, OS and memory at the time of the error: "only on Node 24.x" is often a clue.
      Sentry.nodeContextIntegration(),
      // Reads Node's system errors (`ECONNREFUSED`, `ENOENT`) into a clear message and code.
      Sentry.systemErrorIntegration(),
      // Puts the active OpenTelemetry span's trace id on the error, without sending any spans.
      Sentry.openTelemetryIntegration(),
    ],
    // What Sentry may collect about the user and the request. Version 11 collects all of it when
    // this is unset: user info, cookies, headers, request and response bodies, query strings.
    // Our requests carry session cookies, passwords and personal data, so none of it is sent.
    // The correlation id is enough to find the request in our own logs.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    // Tags every error from this process carries.
    initialScope: {
      tags: { service: options.serviceName },
    },
    // The last step before an event leaves the process: our own redaction, the same list of
    // secret fields as the logger, at any depth of the event. It catches a secret wherever it got
    // in (a context, an error's data), even after a later change adds something unexpected.
    beforeSend: (event) => scrubSecrets(event),
  });

  return {
    report(error, context) {
      Sentry.captureException(error, {
        // During a request the error gets `correlationId: <id>`, so searching Sentry for the id a
        // user quotes finds it. Outside a request (startup, a crash) there is no id and no tag.
        // An `undefined` value would be dropped on the way anyway (JSON leaves it out), but an
        // empty id would be sent as an empty tag, which only clutters the tag list. The check
        // leaves out both.
        tags: context?.correlationId
          ? { correlationId: context.correlationId }
          : undefined,
      });
    },
    close(timeoutMs) {
      return Sentry.close(timeoutMs);
    },
  };
}
