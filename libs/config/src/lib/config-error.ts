export interface ConfigIssue {
  /** Environment variable name. */
  readonly variable: string;
  /** Validation message. Never contains the variable's value. */
  readonly message: string;
}

/**
 * Thrown when environment variables fail validation.
 * Lists every offending variable by name, never by value, so secrets cannot leak into logs.
 */
export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(
      `Invalid environment configuration:\n${issues
        .map((i) => `  - ${i.variable}: ${i.message}`)
        .join('\n')}`,
    );
    this.name = 'ConfigError';
    this.issues = issues;
  }
}
