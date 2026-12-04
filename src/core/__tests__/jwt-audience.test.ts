import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { initJwtKeys, signAccessToken, verifyAccessToken } from '../security/jwt.js';

const now = new Date('2026-12-04T05:00:00Z');
const claims = { sub: 'u1', sid: 's1', role: 'field_staff' as const };

describe('token audience (ADR-MF-002)', () => {
  it('fos token verifies as fos; mf token is refused there and vice versa', async () => {
    await initJwtKeys(loadConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv));
    const fos = await signAccessToken(claims, now, 600);
    const mf = await signAccessToken(claims, now, 600, 'mf');
    expect((await verifyAccessToken(fos.token, now)).sub).toBe('u1');
    expect((await verifyAccessToken(mf.token, now, 'mf')).sub).toBe('u1');
    await expect(verifyAccessToken(mf.token, now)).rejects.toMatchObject({ code: 'TOKEN_AUDIENCE_MISMATCH' });
    await expect(verifyAccessToken(fos.token, now, 'mf')).rejects.toMatchObject({ code: 'TOKEN_AUDIENCE_MISMATCH' });
  });
});
