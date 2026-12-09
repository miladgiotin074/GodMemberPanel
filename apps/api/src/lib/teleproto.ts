import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { getSettings } from "./settings";

export async function createMtClient(sessionString: string) {
  const settings = await getSettings();
  if (!settings.apiId || !settings.apiHash) {
    throw new Error("Telegram api_id / api_hash is not configured in settings");
  }

  const proxy: {
    ip: string;
    port: number;
    socksType: 5;
    username?: string;
    password?: string;
    timeout: number;
  } = {
    ip: settings.proxyHost,
    port: settings.proxyPort,
    socksType: 5,
    timeout: 15,
  };

  if (settings.proxyUsername) proxy.username = settings.proxyUsername;
  if (settings.proxyPassword) proxy.password = settings.proxyPassword;

  return new TelegramClient(new StringSession(sessionString), settings.apiId, settings.apiHash, {
    connectionRetries: 2,
    floodSleepThreshold: settings.floodSleepThresholdSec,
    proxy,
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function withMtClient<T>(
  sessionString: string,
  fn: (client: TelegramClient) => Promise<T>,
  timeoutMs = 45_000,
): Promise<T> {
  const client = await createMtClient(sessionString);
  try {
    await withTimeout(client.connect(), timeoutMs, "Telegram connection");
    if (!(await withTimeout(client.isUserAuthorized(), timeoutMs, "Authorization check"))) {
      throw Object.assign(new Error("Session is not authorized"), { errorMessage: "SESSION_DEAD" });
    }
    return await withTimeout(fn(client), timeoutMs, "Telegram request");
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}
