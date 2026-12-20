import { originListSchema, originSchema } from './env-schemas.ts';

describe('originSchema', () => {
  // The forms a browser really sends in `Origin`, with and without a port.
  it.each([
    'https://localhost',
    'http://localhost:4200',
    'https://example.com',
  ])('accepts the bare origin %s', (origin) => {
    expect(originSchema.safeParse(origin).success).toBe(true);
  });

  // Each of these could never equal a browser's `Origin`, so allowing it would silently block the
  // site it was meant for. Refused here, they stop the service at startup instead.
  it.each([
    { name: 'a trailing slash', value: 'https://example.com/' },
    { name: 'a path', value: 'https://example.com/blog' },
    { name: 'no scheme', value: 'example.com' },
    { name: 'a scheme other than http or https', value: 'ftp://example.com' },
    { name: 'an uppercase host', value: 'https://Example.com' },
  ])('refuses an origin with $name', ({ value }) => {
    expect(originSchema.safeParse(value).success).toBe(false);
  });

  // zod runs the refine even after the URL check failed. With `new URL` there, this call would
  // throw and crash the startup with a stack trace instead of the config error.
  it('refuses a value that is not a URL without throwing', () => {
    expect(originSchema.safeParse('not url value').success).toBe(false);
  });
});

describe('originListSchema', () => {
  // An unset or empty variable means "no extra origins", not an error.
  it.each([undefined, ''])('gives an empty list for %s', (value) => {
    expect(originListSchema.parse(value)).toEqual([]);
  });

  // Spaces after commas and a trailing comma are normal in hand-written config.
  it('splits on commas, trims spaces and drops empty entries', () => {
    expect(originListSchema.parse('https://a.com, https://b.com,')).toEqual([
      'https://a.com',
      'https://b.com',
    ]);
  });

  // The error names the entry (`CORS_ALLOWED_ORIGINS.1`), so a long list is easy to fix. Two issues
  // for one entry: the URL check and the origin refine both report.
  it('refuses the list when one entry is not an origin, and points at that entry', () => {
    const result = originListSchema.safeParse('https://a.com,example.com');
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([[1], [1]]);
  });
});
