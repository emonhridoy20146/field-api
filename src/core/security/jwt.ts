import { SignJWT, jwtVerify, generateKeyPair, importPKCS8, importSPKI, errors, type CryptoKey, type KeyObject } from 'jose';
import type { Config } from '../config/index.js';
import { AppError } from '../errors/index.js';
import type { Role } from './types.js';

type Key = CryptoKey | KeyObject;
let keys: { priv: Key; pub: Key; kid: string } | null = null;
const ALG = 'EdDSA';

export interface AccessClaims {
  sub: string;
  sid: string;
  role: Role;
}

const decodePem = (v: string) => (v.includes('BEGIN') ? v : Buffer.from(v, 'base64').toString('utf8'));

export async function initJwtKeys(config: Config): Promise<void> {
  if (config.JWT_PRIVATE_KEY && config.JWT_PUBLIC_KEY) {
    keys = {
      priv: await importPKCS8(decodePem(config.JWT_PRIVATE_KEY), ALG),
      pub: await importSPKI(decodePem(config.JWT_PUBLIC_KEY), ALG),
      kid: config.JWT_KEY_ID,
    };
    return;
  }
  // Development/test only (config refuses production without keys): ephemeral keys, tokens die on restart.
  const kp = await generateKeyPair(ALG, { crv: 'Ed25519' });
  keys = { priv: kp.privateKey, pub: kp.publicKey, kid: 'ephemeral' };
}

function k() {
  if (!keys) throw new Error('JWT keys not initialised');
  return keys;
}

export type TokenAudience = 'fos' | 'mf';

export async function signAccessToken(claims: AccessClaims, now: Date, ttlSec: number, audience: TokenAudience = 'fos'): Promise<{ token: string; expiresAt: Date }> {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + ttlSec;
  const token = await new SignJWT({ sid: claims.sid, role: claims.role })
    .setProtectedHeader({ alg: ALG, kid: k().kid })
    .setSubject(claims.sub)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setIssuer('field-api')
    .setAudience(audience)
    .sign(k().priv);
  return { token, expiresAt: new Date(exp * 1000) };
}

/**
 * Verifies signature, issuer and expiry, then the audience (ADR-MF-002). A legacy token without `aud` counts as `fos`;
 * a token for another audience answers 401 TOKEN_AUDIENCE_MISMATCH so a Howlader token never works on /mf and back.
 */
export async function verifyAccessToken(token: string, now: Date, expected: TokenAudience = 'fos'): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, k().pub, { issuer: 'field-api', currentDate: now, algorithms: [ALG] });
    const aud = payload.aud === undefined ? 'fos' : Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    if (aud !== expected) throw new AppError('TOKEN_AUDIENCE_MISMATCH', { expected, got: aud });
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') throw new AppError('UNAUTHENTICATED');
    return { sub: payload.sub, sid: payload.sid, role: payload.role as Role };
  } catch (e) {
    if (e instanceof AppError) throw e;
    if (e instanceof errors.JWTExpired) throw new AppError('TOKEN_EXPIRED');
    throw new AppError('UNAUTHENTICATED');
  }
}
