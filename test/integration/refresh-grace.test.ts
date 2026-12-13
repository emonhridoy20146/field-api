import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { client, createTestApp, login, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { SessionModel } from '../../src/modules/auth/models/session.model.js';
import { sha256 } from '../../src/core/security/crypto.js';

// 1.86.0: refresh rotation is atomic; a token rotated away a moment ago gets the same successor (lost answer, two tabs).
let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
});
afterAll(async () => t.close());

describe('refresh with a lost answer', () => {
  it('the previous token, sent again within the grace, gets the same successor and does not rotate again', async () => {
    const l = await login(t.app, '01700000003');
    const c = client(t.app);
    const r1 = await c.post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(r1.status).toBe(200);
    // the phone never got r1: it sends the old token again
    t.clock.advance(5_000);
    const again = await c.post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(again.status).toBe(200);
    expectConforms('POST', '/auth/refresh', 200, again.body);
    expect(again.body.refreshToken).toBe(r1.body.refreshToken);
    expect(again.body.refreshTokenExpiresAt).toBe(r1.body.refreshTokenExpiresAt);
    expect((await client(t.app, again.body.accessToken).get('/auth/me')).status).toBe(200);
    // the successor rotates normally afterwards, and the old token stays out of reach of anyone without it
    const s = await SessionModel.findOne({ refreshTokenHash: sha256(r1.body.refreshToken) }).lean();
    expect(s!.grace!.box).not.toContain(r1.body.refreshToken);
    const r2 = await c.post('/auth/refresh', { refreshToken: r1.body.refreshToken });
    expect(r2.status).toBe(200);
    // once the successor rotated, the first token is no longer answered (grace belongs to the last rotation)
    const stale = await c.post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(stale.status).toBe(401);
    expect(stale.body.code).toBe('REFRESH_REUSED');
  });

  it('two refreshes of the same token at once both succeed with the same successor', async () => {
    const l = await login(t.app, '01700000004');
    const c = client(t.app);
    const [a, b] = await Promise.all([c.post('/auth/refresh', { refreshToken: l.refreshToken }), c.post('/auth/refresh', { refreshToken: l.refreshToken })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.refreshToken).toBe(b.body.refreshToken);
    expect(await SessionModel.countDocuments({ refreshTokenHash: sha256(a.body.refreshToken), revokedAt: null })).toBe(1);
  });

  it('after the grace the previous token is reuse, and the family is revoked', async () => {
    const l = await login(t.app, '01700000002');
    const c = client(t.app);
    const r1 = await c.post('/auth/refresh', { refreshToken: l.refreshToken });
    t.clock.advance(61_000);
    const reuse = await c.post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('REFRESH_REUSED');
    expect((await c.post('/auth/refresh', { refreshToken: r1.body.refreshToken })).status).toBe(401);
  });
});

describe('how the successor is held during the grace', () => {
  it('never in clear, not openable with the old token alone, and deleted once the grace is over', async () => {
    const { wipeEndedGrace } = await import('../../src/modules/auth/service.js');
    const { createDecipheriv, createHash } = await import('node:crypto');
    const l = await login(t.app, '01700000004');
    const r1 = await client(t.app).post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(r1.status).toBe(200);
    const s = await SessionModel.findOne({ refreshTokenHash: sha256(r1.body.refreshToken) }).lean();
    const stored = JSON.stringify(s);
    expect(stored).not.toContain(r1.body.refreshToken);
    expect(stored).not.toContain(l.refreshToken);
    // a key from the old token alone (no server secret) does not open it
    const [iv, tag, body] = s!.grace!.box!.split('.').map((x: string) => Buffer.from(x, 'base64url'));
    const d = createDecipheriv('aes-256-gcm', createHash('sha256').update(`refresh-grace:${l.refreshToken}`).digest(), iv!);
    d.setAuthTag(tag!);
    expect(() => Buffer.concat([d.update(body!), d.final()])).toThrow();
    // within the grace nothing is wiped; after it the sealed copy is gone and the old token is reuse
    await wipeEndedGrace();
    expect((await SessionModel.findById(s!._id).lean())!.grace!.box).toBe(s!.grace!.box);
    t.clock.advance(61_000);
    expect(await wipeEndedGrace()).toBeGreaterThanOrEqual(1);
    expect((await SessionModel.findById(s!._id).lean())!.grace!.box).toBeNull();
    const late = await client(t.app).post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(late.status).toBe(401);
    expect(late.body.code).toBe('REFRESH_REUSED');
  });
});

describe('a box sealed before the server-secret key (deploy of #154)', () => {
  it('still gets its grace answer, not a 409', async () => {
    const { createCipheriv, createHash, randomBytes } = await import('node:crypto');
    const l = await login(t.app, '01700000005');
    const r1 = await client(t.app).post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(r1.status).toBe(200);
    // seal the successor the way the previous build did
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', createHash('sha256').update(`refresh-grace:${l.refreshToken}`).digest(), iv);
    const body = Buffer.concat([c.update(r1.body.refreshToken, 'utf8'), c.final()]);
    const box = [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
    await SessionModel.updateOne({ refreshTokenHash: sha256(r1.body.refreshToken) }, { $set: { 'grace.box': box } });
    const again = await client(t.app).post('/auth/refresh', { refreshToken: l.refreshToken });
    expect(again.status).toBe(200);
    expect(again.body.refreshToken).toBe(r1.body.refreshToken);
  });
});
