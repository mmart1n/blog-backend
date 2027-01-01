import { isSameSecret } from './is-same-secret.ts';

describe('isSameSecret', () => {
  it.each([
    { expected: 'abc', actual: 'abc', same: true },
    { expected: 'abc', actual: 'abd', same: false },
    { expected: 'abc', actual: 'ab', same: false },
    { expected: 'abc', actual: '', same: false },
    // One character each, but `я` is two bytes long. Comparing the lengths of the texts instead of
    // the bytes would let this through to Node's comparison, which would throw.
    { expected: 'a', actual: 'я', same: false },
  ])(
    'answers $same for "$expected" and "$actual"',
    ({ expected, actual, same }) => {
      expect(isSameSecret(expected, actual)).toBe(same);
    },
  );
});
