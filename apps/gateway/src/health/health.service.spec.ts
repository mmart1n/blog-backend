import { live, ready } from './health.service.ts';

describe('health service', () => {
  it('is live', () => {
    expect(live()).toEqual({ status: 'ok' });
  });

  it('is ready when no checks are registered', async () => {
    await expect(ready([])).resolves.toEqual({ status: 'ok' });
  });

  it('is ready when every check passes', async () => {
    await expect(ready([async () => undefined])).resolves.toEqual({
      status: 'ok',
    });
  });

  it('is unavailable when any check fails', async () => {
    const failing = async () => {
      throw new Error('redis down');
    };
    await expect(ready([async () => undefined, failing])).resolves.toEqual({
      status: 'unavailable',
    });
  });
});
