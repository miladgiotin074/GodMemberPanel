/**
 * Shared teleproto connection layer for the API and the worker (Node only;
 * imported as "@gmp/shared/mtproto", never from the browser bundle).
 *
 * Why this exists — teleproto behaviours that bit us:
 *  - client.isUserAuthorized() swallows *every* error and returns false, so a
 *    proxy hiccup looked like a dead session. We call users.getUsers(self)
 *    ourselves and classify the error instead.
 *  - client.disconnect() keeps the network pool and a config-refresh timer
 *    alive; only destroy() releases everything. Clients here are single-use.
 *  - Wrapping invoke() in Promise.race leaves the request running. invoke()
 *    takes { timeout, floodSleepThreshold } and aborts properly.
 *  - With catchUp enabled every connect fetches missed updates; a worker that
 *    only invites does not need them.
 */
import { Api, TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { Logger } from "teleproto/extensions";
import { accountFailureStatus, tgError } from "./tg-errors";

export { Api, TelegramClient };

export interface MtSettings {
  apiId: number;
  apiHash: string;
  proxyHost: string;
  proxyPort: number;
  proxyUsername?: string | null;
  proxyPassword?: string | null;
  floodSleepThresholdSec: number;
}

/** Per-account overrides; fall back to the panel-wide api_id / api_hash. */
export interface MtAccount {
  sessionString: string;
  apiId?: number | null;
  apiHash?: string | null;
  deviceModel?: string | null;
  systemVersion?: string | null;
  appVersion?: string | null;
  langCode?: string | null;
  systemLangCode?: string | null;
}

export class MtError extends Error {
  constructor(
    public errorMessage: string,
    message: string,
  ) {
    super(message);
  }
}

/** Telegram's own flood sleep is capped so a single call never stalls a worker for minutes. */
export const MAX_FLOOD_SLEEP_SEC = 120;

const logger = new Logger("error" as never);

export function createMtClient(account: MtAccount, settings: MtSettings): TelegramClient {
  const ownCreds = Boolean(account.apiId && account.apiHash);
  const apiId = ownCreds ? Number(account.apiId) : settings.apiId;
  const apiHash = ownCreds ? String(account.apiHash) : settings.apiHash;
  if (!apiId || !apiHash) {
    throw new MtError("API_CREDENTIALS", "Telegram api_id / api_hash is not configured");
  }
  if (!settings.proxyHost || !settings.proxyPort) {
    throw new MtError("PROXY_NOT_CONFIGURED", "SOCKS5 proxy is not configured");
  }

  const proxy: {
    ip: string;
    port: number;
    socksType: 5;
    username?: string;
    password?: string;
    timeout: number;
  } = { ip: settings.proxyHost, port: settings.proxyPort, socksType: 5, timeout: 15 };
  if (settings.proxyUsername) proxy.username = settings.proxyUsername;
  if (settings.proxyPassword) proxy.password = settings.proxyPassword;

  return new TelegramClient(new StringSession(account.sessionString), apiId, apiHash, {
    proxy,
    baseLogger: logger,
    // connect: 2 attempts of 15 s; a dropped link reconnects a few times, then calls fail fast
    connectionRetries: 2,
    reconnectRetries: 3,
    retryDelay: 2000,
    timeout: 15,
    requestRetries: 3,
    autoReconnect: true,
    catchUp: false,
    floodSleepThreshold: Math.min(Math.max(settings.floodSleepThresholdSec, 0), MAX_FLOOD_SLEEP_SEC),
    ...(account.deviceModel ? { deviceModel: account.deviceModel } : {}),
    ...(account.systemVersion ? { systemVersion: account.systemVersion } : {}),
    ...(account.appVersion ? { appVersion: account.appVersion } : {}),
    ...(account.langCode ? { langCode: account.langCode } : {}),
    ...(account.systemLangCode ? { systemLangCode: account.systemLangCode } : {}),
  });
}

export interface CallOptions {
  /** Deadline for the whole call in ms (flood sleeps included) */
  timeout?: number;
  /** Sleep through FLOOD_WAIT up to this many seconds; 0 = throw immediately */
  floodSleepThreshold?: number;
  maxRetryCount?: number;
}

/** invoke() with a real, aborting deadline that accounts for teleproto's flood sleeps. */
export function mtCall<R extends Api.AnyRequest>(
  client: TelegramClient,
  request: R,
  opts: CallOptions = {},
): Promise<R["__response"]> {
  const flood = Math.min(opts.floodSleepThreshold ?? client.floodSleepThreshold, MAX_FLOOD_SLEEP_SEC);
  const timeout = (opts.timeout ?? 30_000) + flood * 1000;
  return client.invoke(request, undefined, {
    timeout,
    floodSleepThreshold: flood,
    ...(opts.maxRetryCount != null ? { maxRetryCount: opts.maxRetryCount } : {}),
  });
}

function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new MtError("TIMEOUT", `${what} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Connect and prove the session is logged in. Returns the account's own user.
 * Throws a classified error: 401-family → dead session, ban/freeze codes →
 * banned, anything else (proxy, timeout…) is a connection problem.
 */
export async function connectAccount(client: TelegramClient, timeoutMs = 45_000): Promise<Api.User> {
  await withDeadline(client.connect(), timeoutMs, "Telegram connection");
  const users = await mtCall(client, new Api.users.GetUsers({ id: [new Api.InputUserSelf()] }), {
    timeout: 20_000,
    floodSleepThreshold: 0,
  });
  const me = users?.[0];
  if (!(me instanceof Api.User)) {
    throw new MtError("SESSION_DEAD", "The session is not logged in");
  }
  if (me.bot) throw new MtError("SESSION_DEAD", "Bot sessions cannot be used");
  return me;
}

export interface FreezeInfo {
  frozen: boolean;
  since?: Date;
  until?: Date;
  appealUrl?: string;
}

function jsonToPlain(value: unknown): unknown {
  if (value instanceof Api.JsonObject) return Object.fromEntries(value.value.map((e) => [e.key, jsonToPlain(e.value)]));
  if (value instanceof Api.JsonArray) return value.value.map(jsonToPlain);
  if (value instanceof Api.JsonNull) return null;
  return (value as { value?: unknown })?.value;
}

/**
 * Frozen accounts can still log in and call getMe but fail on almost everything
 * else (FROZEN_METHOD_INVALID). Telegram announces the freeze in the app config.
 */
export async function getFreezeInfo(client: TelegramClient): Promise<FreezeInfo> {
  try {
    const res = await mtCall(client, new Api.help.GetAppConfig({ hash: 0 }), { timeout: 15_000, floodSleepThreshold: 0 });
    if (!(res instanceof Api.help.AppConfig)) return { frozen: false };
    const cfg = (jsonToPlain(res.config) || {}) as Record<string, unknown>;
    const since = Number(cfg.freeze_since_date) || 0;
    if (!since) return { frozen: false };
    const until = Number(cfg.freeze_until_date) || 0;
    return {
      frozen: true,
      since: new Date(since * 1000),
      until: until ? new Date(until * 1000) : undefined,
      appealUrl: typeof cfg.freeze_appeal_url === "string" ? cfg.freeze_appeal_url : undefined,
    };
  } catch {
    return { frozen: false };
  }
}

/** Release sockets, timers and the network pool. Never throws. */
export async function closeMtClient(client: TelegramClient | null | undefined, timeoutMs = 10_000) {
  if (!client) return;
  try {
    await withDeadline(client.destroy(), timeoutMs, "Disconnect");
  } catch {
    /* the socket dies with the process at worst */
  }
}

/** Classify an error from connectAccount() into an account status change. */
export function connectFailureStatus(err: unknown) {
  return accountFailureStatus(tgError(err));
}

export function phoneOf(me: { phone?: string | null }) {
  return me.phone ? (me.phone.startsWith("+") ? me.phone : `+${me.phone}`) : undefined;
}
