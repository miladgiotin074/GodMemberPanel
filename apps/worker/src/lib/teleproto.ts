import { TelegramClient, Api } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { getSettings } from "./settings";

export async function createMtClient(sessionString: string) {
  const settings = await getSettings();
  if (!settings.apiId || !settings.apiHash) {
    throw new Error("Telegram api_id / api_hash is not configured");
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
    timeout: 20,
  };
  if (settings.proxyUsername) proxy.username = settings.proxyUsername;
  if (settings.proxyPassword) proxy.password = settings.proxyPassword;

  return new TelegramClient(new StringSession(sessionString), settings.apiId, settings.apiHash, {
    connectionRetries: 2,
    floodSleepThreshold: settings.floodSleepThresholdSec,
    proxy,
  });
}

export { Api, TelegramClient };
