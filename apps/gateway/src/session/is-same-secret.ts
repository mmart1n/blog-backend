import { timingSafeEqual } from 'node:crypto';

/** Whether two secret texts are the same. */
export function isSameSecret(expected: string, actual: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);

  // `timingSafeEqual` throws if the lengths differ. Anyone can send a value of any length, so without
  // this check, a strange value would end in a 500. It shows nothing secret: the length of our values
  // is always the same, and everyone can read it in this public code.
  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }

  // Why not `===`? It can stop at the first character that is different. So a value that starts right
  // takes a tiny bit longer, and by measuring that, someone could find the secret character by
  // character (a timing attack). This function always takes the same time.
  return timingSafeEqual(expectedBuffer, actualBuffer);
}
