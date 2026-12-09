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

  const client = new TelegramClient(
    new StringSession(sessionString),
    settings.apiId,
    settings.apiHash,
    {
      connectionRetries: 5,
      floodSleepThreshold: settings.floodSleepThresholdSec,
      proxy,
    },
  );

  return client;
}

export async function withMtClient<T>(
  sessionString: string,
  fn: (client: TelegramClient) => Promise<T>,
): Promise<T> {
  const client = await createMtClient(sessionString);
  try {
    await client.connect();
    if (!(await client.isUserAuthorized())) {
      throw new Error("SESSION_DEAD");
    }
    return await fn(client);
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}
