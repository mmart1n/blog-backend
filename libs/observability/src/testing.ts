/*
 * Test helpers for code that logs: import them from `@blog/observability/testing`, never from
 * `@blog/observability`.
 *
 * They live on their own import path, like `@nestjs/testing` next to `@nestjs/core`, for two
 * reasons:
 * - Production code cannot pull them in by accident through the main entry point.
 * - The import line itself says "this is test code".
 *
 * Every service's tests use the same helpers, so a change to the log format is fixed here once,
 * not in a copy in every spec file.
 */
import {
  createLogger,
  type Logger,
  type LoggerOptions,
} from './lib/logging/logger.ts';

/**
 * A UUIDv7, the format of every id in this project, correlation ids included: 8-4-4-4-12 hex
 * digits, the version digit `7` at the start of the third group, and the variant (8, 9, a or b)
 * at the start of the fourth.
 */
export const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A parsed log line when its exact shape does not matter to the test. */
export type LogLine = Record<string, unknown>;

/**
 * The shape of the line `requestLogger` writes once per request. Tests read its fields with
 * `onlyLine<RequestLogLine>()` instead of casting every field.
 */
export interface RequestLogLine {
  level: number;
  correlationId?: string;
  responseTime: number;
  req: { id: string; method: string; url: string; userAgent?: string };
  res: { statusCode: number };
}

export interface CapturedLogger {
  /** The logger to hand to the code under test. */
  logger: Logger;
  /** Every line written so far, as raw JSON strings. */
  lines: string[];
  /** All output as one string, for checks like "this secret appears nowhere". */
  output(): string;
  /** Every line, parsed. `T` names the shape when the test needs typed fields. */
  parsedLines<T = LogLine>(): T[];
  /**
   * The one line written, parsed. Throws when there is no line or more than one, so the test
   * fails with "expected exactly one log line, got 0" instead of a confusing "cannot read
   * property of undefined" further down.
   */
  onlyLine<T = LogLine>(): T;
  /** Empties `lines`. Call it in `beforeEach`, so tests cannot see each other's lines. */
  clear(): void;
}

/**
 * A real logger, built by `createLogger` with all its redaction and fields, that writes into an
 * array instead of stdout, so a test can read what was logged.
 *
 * Request logging writes its line when the response is finished, which is before supertest hands
 * the response back to the test. So after `await request(app).get(...)`, the line is already in
 * `lines`, without waiting.
 *
 * @param options anything to change from the defaults (service `test-service`, level `info`).
 *   There is no `destination` option: capturing is the whole point. `pretty` is always off,
 *   because pretty output is not JSON and could not be parsed.
 */
export function captureLogger(
  options: Partial<Pick<LoggerOptions, 'service' | 'level'>> = {},
): CapturedLogger {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'test-service',
    level: 'info',
    ...options,
    pretty: false,
    // pino accepts any object with a `write(line)` method as its destination.
    destination: {
      write: (line: string) => {
        lines.push(line);
      },
    },
  });

  // `JSON.parse` returns `any`. The cast to `T` states the shape the caller expects; a wrong
  // shape shows up as a failing assertion in the test, not as a silent pass.
  const parse = <T>(line: string) => JSON.parse(line) as T;

  return {
    logger,
    lines,
    output: () => lines.join(''),
    parsedLines: <T = LogLine>() => lines.map((line) => parse<T>(line)),
    onlyLine: <T = LogLine>() => {
      const [line, ...rest] = lines;
      if (line === undefined || rest.length > 0) {
        throw new Error(`expected exactly one log line, got ${lines.length}`);
      }
      return parse<T>(line);
    },
    clear: () => {
      // Emptied in place rather than replaced, because `lines` above and the logger's
      // destination point at this same array.
      lines.length = 0;
    },
  };
}
