import { createSign } from 'node:crypto';
import { z } from 'zod';
import { ctx } from '../context/index.js';
import type { PushMessage, PushSender } from './index.js';

/**
 * FCM HTTP v1 sender (ADR-078). Plain `fetch`, no SDK: an OAuth2 access token is minted from the service account
 * (JWT RS256 signed with node:crypto, "service account" flow) and cached until 5 minutes before it expires.
 * The private key and access token never leave this file: nothing here logs them, and errors carry only the HTTP
 * status and FCM's error code. Device tokens are never logged either (only counts).
 */
export type FcmFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; headers?: { get(name: string): string | null }; json: () => Promise<unknown> }>;

export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const TIMEOUT_MS = 10_000;
/** Refresh the access token this long before Google says it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** Retries per device for 429 / 5xx / network errors; short, because a push is best effort and the request has a budget. */
const MAX_RETRIES = 2;
const CONCURRENCY = 10;

const serviceAccountSchema = z.object({
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  token_uri: z.string().url().optional(),
});
export type ServiceAccount = z.infer<typeof serviceAccountSchema>;

/** Accepts the service-account JSON as is or base64-encoded (the README asked for base64 before). Null when unusable. */
export function parseServiceAccount(raw: string): ServiceAccount | null {
  const text = raw.trim();
  const candidates = text.startsWith('{') ? [text] : [Buffer.from(text, 'base64').toString('utf8')];
  for (const c of candidates) {
    try {
      const parsed = serviceAccountSchema.safeParse(JSON.parse(c));
      if (parsed.success) return parsed.data;
    } catch {
      /* not JSON */
    }
  }
  return null;
}

/** Android channel the staff app created for this message kind (staff-app #70). */
export function channelFor(type: string): 'tracking_alerts' | 'promises' | 'general' {
  if (type.startsWith('tracking.')) return 'tracking_alerts';
  if (type === 'promise' || type.startsWith('promise.')) return 'promises';
  return 'general';
}

/** The FCM v1 `message` for one device. Data values are strings (FCM requires it); `type` is always in data. */
export function fcmMessage(token: string, m: PushMessage): Record<string, unknown> {
  const data = { ...m.data, type: m.data.type ?? m.type };
  const android: Record<string, unknown> = {
    // HIGH is what lets a data message wake the app from Doze (tracking.wake); visible tracking alerts too.
    priority: m.dataOnly || m.type.startsWith('tracking.') ? 'HIGH' : 'NORMAL',
    ...(m.collapseKey ? { collapse_key: m.collapseKey } : {}),
  };
  if (m.dataOnly) return { token, data, android };
  return { token, data, notification: { title: m.title, body: m.body }, android: { ...android, notification: { channel_id: channelFor(m.type) } } };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export interface FcmOptions {
  projectId: string;
  account: ServiceAccount;
  now: () => Date;
  fetch?: FcmFetch;
  sleep?: (ms: number) => Promise<void>;
}

type Outcome = 'ok' | 'invalid' | 'failed';

export class FcmPushSender implements PushSender {
  private token: { value: string; refreshAt: number } | null = null;
  private minting: Promise<string> | null = null;
  private readonly fetch: FcmFetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: FcmOptions) {
    this.fetch = o.fetch ?? (globalThis.fetch as unknown as FcmFetch);
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async send(tokens: string[], message: PushMessage): Promise<{ invalidTokens: string[]; failedTokens: string[] }> {
    const invalidTokens: string[] = [];
    const failedTokens: string[] = [];
    for (let i = 0; i < tokens.length; i += CONCURRENCY) {
      const chunk = tokens.slice(i, i + CONCURRENCY);
      const outcomes = await Promise.all(chunk.map((t) => this.sendOne(t, message)));
      outcomes.forEach((o, j) => {
        if (o === 'invalid') invalidTokens.push(chunk[j]!);
        if (o === 'failed') failedTokens.push(chunk[j]!);
      });
    }
    ctx().logger.info({ type: message.type, tokens: tokens.length, invalid: invalidTokens.length, failed: failedTokens.length }, 'push (fcm)');
    return { invalidTokens, failedTokens };
  }

  /** Mints (or reuses) the OAuth2 access token; concurrent callers share one mint. */
  async accessToken(): Promise<string> {
    if (this.token && this.o.now().getTime() < this.token.refreshAt) return this.token.value;
    this.minting ??= this.mint().finally(() => {
      this.minting = null;
    });
    return this.minting;
  }

  private async mint(): Promise<string> {
    const iat = Math.floor(this.o.now().getTime() / 1000);
    const aud = this.o.account.token_uri ?? DEFAULT_TOKEN_URI;
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: this.o.account.client_email, scope: FCM_SCOPE, aud, iat, exp: iat + 3600 }));
    const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(this.o.account.private_key).toString('base64url');
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${signature}` }).toString();
    const res = await this.fetch(aud, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`FCM token request failed: HTTP ${res.status}`);
    const json = z.object({ access_token: z.string(), expires_in: z.number().optional() }).parse(await res.json());
    const ttlMs = (json.expires_in ?? 3600) * 1000;
    this.token = { value: json.access_token, refreshAt: this.o.now().getTime() + Math.max(0, ttlMs - TOKEN_MARGIN_MS) };
    return json.access_token;
  }

  private async sendOne(deviceToken: string, m: PushMessage): Promise<Outcome> {
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.o.projectId)}/messages:send`;
    const body = JSON.stringify({ message: fcmMessage(deviceToken, m) });
    let reauthed = false;
    for (let attempt = 0; ; attempt++) {
      let status: number;
      let json: unknown = null;
      let retryAfter: string | null = null;
      try {
        const access = await this.accessToken();
        const res = await this.fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.ok) return 'ok';
        status = res.status;
        retryAfter = res.headers?.get('retry-after') ?? null;
        json = await res.json().catch(() => null);
      } catch {
        status = 0; // network error, timeout or token mint failure
      }
      if (status === 401 && !reauthed) {
        this.token = null; // revoked or expired early: mint once more
        reauthed = true;
        continue;
      }
      if (isInvalidToken(status, json)) return 'invalid';
      if ((status === 0 || status === 429 || status >= 500) && attempt < MAX_RETRIES) {
        const hinted = Number(retryAfter);
        await this.sleep(Number.isFinite(hinted) && hinted > 0 ? Math.min(hinted * 1000, 5000) : 500 * 3 ** attempt);
        continue;
      }
      ctx().logger.warn({ type: m.type, status, code: fcmErrorCode(json) }, 'fcm send failed');
      return 'failed';
    }
  }
}

function fcmErrorCode(json: unknown): string | null {
  const err = (json as { error?: { status?: string; details?: { errorCode?: string }[] } } | null)?.error;
  return err?.details?.find((d) => d.errorCode)?.errorCode ?? err?.status ?? null;
}

/**
 * A token is dropped only when FCM says the token itself is bad: UNREGISTERED (app removed / token rotated),
 * SENDER_ID_MISMATCH, or INVALID_ARGUMENT that names the token. A bad payload is also INVALID_ARGUMENT; dropping
 * every device for it would be far worse than one failed push, so that case is only logged.
 */
export function isInvalidToken(status: number, json: unknown): boolean {
  const code = fcmErrorCode(json);
  if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH') return true;
  if (status === 400 && code === 'INVALID_ARGUMENT') {
    const err = (json as { error?: { message?: string; details?: { fieldViolations?: { field?: string }[] }[] } }).error;
    const fields = (err?.details ?? []).flatMap((d) => d.fieldViolations ?? []).map((v) => v.field ?? '');
    return fields.some((f) => f.includes('token')) || /registration token/i.test(err?.message ?? '');
  }
  return false;
}
