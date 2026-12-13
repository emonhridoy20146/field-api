import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, PASSWORD, seedBasics, type TestApp } from '../helpers/app.js';
import { HybridRateLimitStore, RateLimitModel } from '../../src/core/http/rate-limit-store.js';

// Limits of auth and ingest routes are counted in MongoDB, so every instance of the API shares them.
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ env: { RATE_LIMIT_AUTH_PER_MIN: '5', RATE_LIMIT_PASSWORD_CHANGE_PER_MIN: '100' } });
  await seedBasics(t, { flagsOn: true });
});
afterAll(async () => t.close());

const login = (password = PASSWORD) =>
  t.app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { 'x-device-id': 'dev-01700000003', 'x-client': 'staff-app/1.0.0 (android 10; Redmi 9A)', 'accept-language': 'en' }, payload: { phone: '01700000003', password, client: 'app' } });

describe('shared rate limit', () => {
  it('two instances count together: a counter filled by one refuses on the other', async () => {
    // "another instance": its own store object, the same database
    const other = new HybridRateLimitStore().child({ routeInfo: { method: 'POST', url: '/api/v1/auth/login' } });
    const hit = () => new Promise<number>((res) => other.incr('127.0.0.1', (_e, r) => res(r.current), 60_000));
    expect(await hit()).toBe(1);
    expect(await hit()).toBe(2);
    expect(await hit()).toBe(3);
    // this instance sees those three: two more pass, the sixth request of the minute is refused
    expect((await login()).statusCode).toBe(200);
    expect((await login()).statusCode).toBe(200);
    const refused = await login();
    expect(refused.statusCode).toBe(429);
    expect(refused.json().code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    const row = await RateLimitModel.findById('POST /api/v1/auth/login|127.0.0.1').lean();
    expect(row!.count).toBe(6);
  });

  it('a new window starts the count again, and the global limit of other routes is untouched', async () => {
    expect((await login()).statusCode).toBe(429);
    t.clock.advance(61_000);
    expect((await login()).statusCode).toBe(200);
    expect((await RateLimitModel.findById('POST /api/v1/auth/login|127.0.0.1').lean())!.count).toBe(1);
    expect(await RateLimitModel.countDocuments({ _id: /auth\/me/ })).toBe(0);
  });
});

describe('password change', () => {
  it('locks after five wrong current passwords, like a login', async () => {
    await RateLimitModel.deleteMany({});
    const c = await as(t, '01700000004');
    for (let i = 0; i < 5; i++) {
      const r = await c.post('/auth/password/change', { currentPassword: 'not-my-password', newPassword: 'An0ther-Str0ng-One' });
      expect(r.status).toBe(401);
    }
    const locked = await c.post('/auth/password/change', { currentPassword: PASSWORD, newPassword: 'An0ther-Str0ng-One' });
    expect(locked.status).toBe(423);
    expect(locked.body.code).toBe('ACCOUNT_LOCKED');
    t.clock.advance(16 * 60_000);
    const again = await as(t, '01700000004');
    expect((await again.post('/auth/password/change', { currentPassword: PASSWORD, newPassword: 'An0ther-Str0ng-One' })).status).toBe(204);
  });
});
