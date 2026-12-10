/**
 * Session string import (Node only — uses Buffer, not exported from the index).
 *
 * Accepted inputs:
 *  - teleproto / GramJS StringSession  "1" + base64(dc, ipv4, port, authKey)
 *  - Telethon StringSession            same layout (url-safe base64), IPv4 or IPv6
 *  - Pyrogram string session           base64url, old and new (with api_id) layouts
 *
 * Everything is converted to one canonical GramJS string (IPv4 address of the
 * session's DC, port 443) so the same auth key is always stored the same way
 * and duplicates can be detected whatever format they were imported in.
 */

import { createHash } from "node:crypto";
/** Production DC addresses (teleproto switches to the live config after connecting). */
export const DC_IPV4: Record<number, string> = {
  1: "149.154.175.53",
  2: "149.154.167.51",
  3: "149.154.175.100",
  4: "149.154.167.91",
  5: "91.108.56.130",
};

const KEY_LEN = 256;

export type SessionFormat = "gramjs" | "telethon" | "pyrogram";

export interface ParsedSession {
  /** Canonical teleproto StringSession */
  session: string;
  dcId: number;
  format: SessionFormat;
  /** api_id the session was created with (Pyrogram v2 strings carry it) */
  apiId?: number;
  /** Telegram user id (Pyrogram strings carry it) */
  userId?: string;
}

export class SessionFormatError extends Error {}

function fromBase64(value: string) {
  // Node's base64 decoder accepts both the standard and the url-safe alphabet.
  return Buffer.from(value.replace(/\s+/g, ""), "base64");
}

function encodeGramJs(dcId: number, authKey: Buffer) {
  const ip = DC_IPV4[dcId];
  if (!ip) throw new SessionFormatError(`Unknown data center ${dcId}`);
  const buf = Buffer.alloc(1 + 4 + 2 + KEY_LEN);
  buf.writeUInt8(dcId, 0);
  ip.split(".").forEach((part, i) => buf.writeUInt8(Number(part), 1 + i));
  buf.writeUInt16BE(443, 5);
  authKey.copy(buf, 7);
  return `1${buf.toString("base64")}`;
}

function checkKey(dcId: number, key: Buffer) {
  if (!DC_IPV4[dcId]) throw new SessionFormatError(`Invalid data center id ${dcId}`);
  if (key.length !== KEY_LEN) throw new SessionFormatError("Auth key has the wrong length");
  if (key.every((b) => b === 0)) throw new SessionFormatError("Auth key is empty");
}

function parseVersioned(raw: string): ParsedSession {
  const data = fromBase64(raw.slice(1));
  const dcId = data[0];
  let key: Buffer;
  let format: SessionFormat = "gramjs";

  if (data.length === 1 + 4 + 2 + KEY_LEN) {
    key = data.subarray(7);
  } else if (data.length === 1 + 16 + 2 + KEY_LEN && data.readUInt16BE(1) !== data.length - 261) {
    // Telethon with an IPv6 address — GramJS would misread this layout
    key = data.subarray(19);
    format = "telethon";
  } else if (data.length > 1 + 2 + 2 + KEY_LEN) {
    // GramJS with a host name / IPv6 text address: dc, len(2), address, port(2), key
    const len = data.readUInt16BE(1);
    if (data.length !== 1 + 2 + len + 2 + KEY_LEN && !(len > 100 && data.length === 1 + 2 + 16 + 2 + KEY_LEN)) {
      throw new SessionFormatError("Unrecognised session layout");
    }
    key = data.subarray(data.length - KEY_LEN);
  } else {
    throw new SessionFormatError("Session string is too short");
  }

  checkKey(dcId, key);
  return { session: encodeGramJs(dcId, key), dcId, format };
}

function parsePyrogram(raw: string): ParsedSession {
  const data = fromBase64(raw);
  let dcId: number;
  let testMode: boolean;
  let key: Buffer;
  let userId: bigint;
  let isBot: boolean;
  let apiId: number | undefined;

  if (data.length === 271) {
    // >B I ? 256s Q ?   (dc, api_id, test_mode, key, user_id, is_bot)
    dcId = data[0];
    apiId = data.readUInt32BE(1);
    testMode = data[5] !== 0;
    key = data.subarray(6, 6 + KEY_LEN);
    userId = data.readBigUInt64BE(262);
    isBot = data[270] !== 0;
  } else if (data.length === 267) {
    // >B ? 256s Q ?
    dcId = data[0];
    testMode = data[1] !== 0;
    key = data.subarray(2, 2 + KEY_LEN);
    userId = data.readBigUInt64BE(258);
    isBot = data[266] !== 0;
  } else if (data.length === 263) {
    // >B ? 256s I ?
    dcId = data[0];
    testMode = data[1] !== 0;
    key = data.subarray(2, 2 + KEY_LEN);
    userId = BigInt(data.readUInt32BE(258));
    isBot = data[262] !== 0;
  } else {
    throw new SessionFormatError("Not a recognised session string");
  }

  if (testMode) throw new SessionFormatError("Test-server sessions cannot be used");
  if (isBot) throw new SessionFormatError("Bot sessions cannot invite users");
  checkKey(dcId, key);
  return {
    session: encodeGramJs(dcId, key),
    dcId,
    format: "pyrogram",
    apiId: apiId || undefined,
    userId: userId > 0n ? userId.toString() : undefined,
  };
}

/** Validate and normalise a session string. Throws SessionFormatError with a readable reason. */
export function parseSessionString(input: string): ParsedSession {
  const raw = input.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (raw.length < 300) throw new SessionFormatError("Session string is too short");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(raw)) throw new SessionFormatError("Session string contains invalid characters");
  return raw.startsWith("1") ? parseVersioned(raw) : parsePyrogram(raw);
}

/** Canonical form or null — handy for duplicate detection against stored sessions. */
export function canonicalSession(input: string): string | null {
  try {
    return parseSessionString(input).session;
  } catch {
    return null;
  }
}

/** Duplicate-detection key of a session (stored as Account.sessionKey): sha256 of the canonical form. */
export function sessionKeyOf(session: string): string {
  return createHash("sha256").update(canonicalSession(session) ?? session.trim()).digest("hex");
}
