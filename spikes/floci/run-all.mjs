// Runs every check against a running Floci and prints a results table.
// Exit code is 1 if any check failed. Add --lambda for the opt-in Lambda checks.
import { ENDPOINT, REGION } from './checks/lib.mjs';

const withLambda = process.argv.includes('--lambda');
const modules = [
  'cognito',
  's3',
  'messaging',
  'dynamodb',
  'ses',
  ...(withLambda ? ['lambda'] : []),
];

try {
  await fetch(ENDPOINT, { signal: AbortSignal.timeout(3000) });
} catch {
  console.error(
    `Cannot reach Floci at ${ENDPOINT}. Start it first, see README.md.`,
  );
  process.exit(2);
}
console.log(`Floci at ${ENDPOINT}, region ${REGION}\n`);

const results = [];
for (const name of modules) {
  const { run } = await import(`./checks/${name}.mjs`);
  results.push(...(await run()));
}

for (const r of results) {
  const mark = r.ok ? 'PASS' : 'FAIL';
  console.log(
    `${mark}  ${r.service.padEnd(9)} ${r.name}${r.detail ? `  [${r.detail}]` : ''}`,
  );
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
