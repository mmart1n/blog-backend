/**
 * The only place in the repository allowed to read `process.env`
 * (enforced by the `no-restricted-properties` ESLint rule).
 */
export function processEnv(): NodeJS.ProcessEnv {
  // eslint-disable-next-line no-restricted-properties -- the single sanctioned read of process.env
  return process.env;
}
