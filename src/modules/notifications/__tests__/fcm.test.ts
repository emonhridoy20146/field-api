import { createVerify, generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { setContext, type AppContext } from '../../../core/context/index.js';
import { channelFor, FcmPushSender, fcmMessage, FCM_SCOPE, isInvalidToken, parseServiceAccount, type FcmFetch } from '../fcm.js';
import { LogPushSender, pushSenderFromConfig, type PushMessage } from '../push.js';

// A throwaway key made for this test run; not a real service account.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = { client_email: 'fos-test@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SEND_URI = 'https://fcm.googleapis.com/v1/projects/demo-project/messages:send';

const logs: { level: string; obj: unknown }[] = [];
beforeEach(() => {
  logs.length = 0;
  const logger = { info: (obj: unknown) => logs.push({ level: 'info', obj }), warn: (obj: unknown) => logs.push({ level: 'warn', obj }) };
  setContext({ logger } as unknown as AppContext);
});

type Call = { url: string; headers: Record<string, string>; body: string };
type Reply = { status: number; json?: unknown; retryAfter?: string };

/** Mocked fetch: token endpoint answers a token; the send endpoint answers from `replies` per device token (default 200). */
function mockFetch(replies: Record<string, Reply[]> = {}, tokenReply: Reply = { status: 200, json: { access_token: 'at-1', expires_in: 3600 } }) {
  const calls: Call[] = [];
  let minted = 0;
  const fetch: FcmFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    let r: Reply;
    if (url === TOKEN_URI) {
      minted++;
      r = tokenReply.status === 200 ? { status: 200, json: { access_token: `at-${minted}`, expires_in: 3600 } } : tokenReply;
    } else {
      const token = (JSON.parse(init.body) as { message: { token: string } }).message.token;
      r = replies[token]?.shift() ?? { status: 200, json: { name: 'projects/demo-project/messages/1' } };
    }
    return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: (n: string) => (n === 'retry-after' ? (r.retryAfter ?? null) : null) }, json: async () => r.json ?? {} };
  };
  return { fetch, calls, minted: () => minted };
}

let nowMs = Date.parse('2026-11-30T10:00:00Z');
const now = () => new Date(nowMs);
const make = (fetch: FcmFetch) => new FcmPushSender({ projectId: 'demo-project', account, now, fetch, sleep: async () => undefined });
const visible: PushMessage = { type: 'promise.due', title: 'Promise today', body: 'Customer A', data: { customerId: 'c1' } };
const wake: PushMessage = { type: 'tracking.wake', title: '', body: '', data: { type: 'tracking.wake', incidentId: 'i1', kind: 'gps_off' }, dataOnly: true, collapseKey: 'tracking' };
const sends = (calls: Call[]) => calls.filter((c) => c.url === SEND_URI);

describe('FcmPushSender', () => {
  beforeEach(() => {
    nowMs = Date.parse('2026-11-30T10:00:00Z');
  });

  it('mints an RS256 service-account JWT for the messaging scope and sends with the bearer token', async () => {
    const f = mockFetch();
    await make(f.fetch).send(['tokA'], visible);
    const tokenCall = f.calls.find((c) => c.url === TOKEN_URI)!;
    const form = new URLSearchParams(tokenCall.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, c, sig] = form.get('assertion')!.split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(c!, 'base64url').toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({ iss: account.client_email, scope: FCM_SCOPE, aud: TOKEN_URI, iat: nowMs / 1000, exp: nowMs / 1000 + 3600 });
    expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);
    expect(sends(f.calls)[0]!.headers.Authorization).toBe('Bearer at-1');
  });

  it('caches the access token until 5 minutes before expiry', async () => {
    const f = mockFetch();
    const s = make(f.fetch);
    await s.send(['a', 'b', 'c'], visible);
    nowMs += 54 * 60_000;
    await s.send(['a'], visible);
    expect(f.minted()).toBe(1);
    nowMs += 2 * 60_000; // 56 min: inside the 5-minute margin
    await s.send(['a'], visible);
    expect(f.minted()).toBe(2);
    expect(sends(f.calls).at(-1)!.headers.Authorization).toBe('Bearer at-2');
  });

  it('data-only message: HIGH priority, collapse key, no notification block', async () => {
    const f = mockFetch();
    await make(f.fetch).send(['tokA'], wake);
    const body = JSON.parse(sends(f.calls)[0]!.body) as { message: Record<string, unknown> };
    expect(body.message).toEqual({ token: 'tokA', data: { type: 'tracking.wake', incidentId: 'i1', kind: 'gps_off' }, android: { priority: 'HIGH', collapse_key: 'tracking' } });
  });

  it('visible message: title/body, type in data, channel from the kind', () => {
    expect(fcmMessage('t', visible)).toEqual({
      token: 't',
      data: { customerId: 'c1', type: 'promise.due' },
      notification: { title: 'Promise today', body: 'Customer A' },
      android: { priority: 'NORMAL', notification: { channel_id: 'promises' } },
    });
    expect(fcmMessage('t', { ...visible, type: 'tracking.alert' }).android).toEqual({ priority: 'HIGH', notification: { channel_id: 'tracking_alerts' } });
    expect(channelFor('announcement')).toBe('general');
    expect(channelFor('promise')).toBe('promises');
  });

  it('reports UNREGISTERED and token INVALID_ARGUMENT as invalid; a bad payload is not', async () => {
    const f = mockFetch({
      gone: [{ status: 404, json: { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } } }],
      junk: [{ status: 400, json: { error: { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' } } }],
    });
    const res = await make(f.fetch).send(['ok', 'gone', 'junk'], visible);
    expect(res.invalidTokens.sort()).toEqual(['gone', 'junk']);
    expect(isInvalidToken(400, { error: { status: 'INVALID_ARGUMENT', message: 'Invalid value at message.data', details: [{ fieldViolations: [{ field: 'message.data[0].value' }] }] } })).toBe(false);
  });

  it('retries 429 / 5xx with backoff, then gives up without dropping the token', async () => {
    const f = mockFetch({
      busy: [{ status: 429, retryAfter: '1' }, { status: 503 }],
      down: [{ status: 500 }, { status: 500 }, { status: 500 }],
    });
    const res = await make(f.fetch).send(['busy', 'down'], visible);
    expect(res.invalidTokens).toEqual([]);
    const perToken = (t: string) => sends(f.calls).filter((c) => c.body.includes(`"${t}"`)).length;
    expect(perToken('busy')).toBe(3); // 429, 503, then 200
    expect(perToken('down')).toBe(3); // gave up after 2 retries
    expect(logs.some((l) => l.level === 'warn')).toBe(true);
  });

  it('re-mints once on 401', async () => {
    const f = mockFetch({ a: [{ status: 401 }] });
    await make(f.fetch).send(['a'], visible);
    expect(f.minted()).toBe(2);
    expect(sends(f.calls).map((c) => c.headers.Authorization)).toEqual(['Bearer at-1', 'Bearer at-2']);
  });

  it('never logs device tokens or the access token', async () => {
    const f = mockFetch({ a: [{ status: 500 }, { status: 500 }, { status: 500 }] });
    await make(f.fetch).send(['secret-device-token'], visible);
    const text = JSON.stringify(logs);
    expect(text).not.toContain('secret-device-token');
    expect(text).not.toContain('at-1');
  });
});

describe('pushSenderFromConfig', () => {
  it('falls back to the log sender without both settings or with unusable JSON', () => {
    expect(pushSenderFromConfig({}, now).provider).toBe('log');
    expect(pushSenderFromConfig({ FCM_PROJECT_ID: 'p' }, now).sender).toBeInstanceOf(LogPushSender);
    expect(pushSenderFromConfig({ FCM_PROJECT_ID: 'p', FCM_SERVICE_ACCOUNT_JSON: 'not json' }, now).provider).toBe('log');
  });

  it('chooses FCM with raw or base64 service-account JSON', () => {
    const raw = JSON.stringify({ type: 'service_account', ...account });
    expect(pushSenderFromConfig({ FCM_PROJECT_ID: 'p', FCM_SERVICE_ACCOUNT_JSON: raw }, now).sender).toBeInstanceOf(FcmPushSender);
    expect(pushSenderFromConfig({ FCM_PROJECT_ID: 'p', FCM_SERVICE_ACCOUNT_JSON: Buffer.from(raw).toString('base64') }, now).provider).toBe('fcm');
    expect(parseServiceAccount('{"client_email":"x"}')).toBeNull();
  });
});
