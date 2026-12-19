import { http } from './http.ts';

describe('http', () => {
  it('should work', () => {
    expect(http()).toEqual('http');
  });
});
