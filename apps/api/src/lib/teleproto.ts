import { randomUUID } from "node:crypto";
import { LOCK_KEYS, LOCK_TTL } from "@gmp/shared";
import {
  closeMtClient,
  connectAccount,
  createMtClient,
  type MtAccount,
  type TelegramClient,
} from "@gmp/shared/mtproto";
import type { Api } from "@gmp/shared/mtproto";
import { getSettings } from "./settings";
import { redis } from "./redis";

const RELEASE_LUA = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/**
 * Run fn while holding the same per-account lock the worker uses, so a health
 * check never shares a session with a running order (two live connections on
 * one auth key can get the session revoked with AUTH_KEY_DUPLICATED).
 * Returns null when the account is busy.
 */
export async function withAccountLock<T>(accountId: string, fn: () => Promise<T>): Promise<T | null> {
  const key = LOCK_KEYS.account(accountId);
  const token = randomUUID();
  const ok = await redis.set(key, token, "EX", LOCK_TTL.accountSec, "NX");
  if (!ok) return null;
  try {
    return await fn();
  } finally {
    await redis.eval(RELEASE_LUA, 1, key, token).catch(() => undefined);
  }
}

/** Connect, verify the login, run fn, always destroy the client. */
export async function withMtClient<T>(
  account: MtAccount,
  fn: (client: TelegramClient, me: Api.User) => Promise<T>,
  timeoutMs = 45_000,
): Promise<T> {
  const settings = await getSettings();
  const client = createMtClient(account, settings);
  try {
    const me = await connectAccount(client, timeoutMs);
    return await fn(client, me);
  } finally {
    await closeMtClient(client);
  }
}
