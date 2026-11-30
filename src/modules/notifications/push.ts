import { ctx } from '../../core/context/index.js';
import type { Config } from '../../core/config/index.js';
import { FcmPushSender, parseServiceAccount, type FcmFetch } from './fcm.js';

export interface PushMessage {
  type: string;
  title: string;
  body: string;
  data: Record<string, string>;
  /**
   * 1.56.0 (ADR-074): send as an FCM data-only message (no notification shown; the app acts on `data`), e.g. the
   * `sync` nudge. The provider sends no title/body for it.
   */
  dataOnly?: boolean;
  /** FCM collapse key: newer messages with the same key replace older undelivered ones. */
  collapseKey?: string;
}

/**
 * Port to the push provider (FCM in production). No provider credentials live in this repo; the
 * default sender only logs, and tests install a recording sender.
 */
export interface PushSender {
  /** Returns the tokens the provider reported as permanently invalid. */
  send(tokens: string[], message: PushMessage): Promise<{ invalidTokens: string[] }>;
}

/** Logs type and token count only — never tokens or message text (may contain customer names). */
export class LogPushSender implements PushSender {
  async send(tokens: string[], message: PushMessage) {
    ctx().logger.info({ type: message.type, tokens: tokens.length }, 'push (log sender)');
    return { invalidTokens: [] };
  }
}

export class MemoryPushSender implements PushSender {
  sent: { tokens: string[]; message: PushMessage }[] = [];
  invalid = new Set<string>();
  async send(tokens: string[], message: PushMessage) {
    this.sent.push({ tokens, message });
    return { invalidTokens: tokens.filter((t) => this.invalid.has(t)) };
  }
}

let sender: PushSender = new LogPushSender();
export const pushSender = () => sender;
export const setPushSender = (s: PushSender) => {
  sender = s;
};

export type PushProvider = 'fcm' | 'log';
let provider: PushProvider = 'log';
export const pushProvider = () => provider;

/**
 * ADR-078: FCM when FCM_PROJECT_ID and FCM_SERVICE_ACCOUNT_JSON are both set and the JSON is usable, else the log
 * sender (a warning names which setting is wrong, never its value). Called once at startup from the manifest init.
 */
export function pushSenderFromConfig(c: Pick<Config, 'FCM_PROJECT_ID' | 'FCM_SERVICE_ACCOUNT_JSON'>, now: () => Date, fetch?: FcmFetch): { sender: PushSender; provider: PushProvider } {
  if (!c.FCM_PROJECT_ID || !c.FCM_SERVICE_ACCOUNT_JSON) return { sender: new LogPushSender(), provider: 'log' };
  const account = parseServiceAccount(c.FCM_SERVICE_ACCOUNT_JSON);
  if (!account) {
    ctx().logger.warn('FCM_SERVICE_ACCOUNT_JSON is not a service-account JSON (client_email, private_key): push is only logged');
    return { sender: new LogPushSender(), provider: 'log' };
  }
  return { sender: new FcmPushSender({ projectId: c.FCM_PROJECT_ID, account, now, ...(fetch ? { fetch } : {}) }), provider: 'fcm' };
}

export function installPushSenderFromConfig(): void {
  const chosen = pushSenderFromConfig(ctx().config, () => ctx().clock.now());
  sender = chosen.sender;
  provider = chosen.provider;
}
