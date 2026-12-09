export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomBetween(min: number, max: number) {
  const a = Math.min(min, max);
  const b = Math.max(min, max);
  return Math.floor(a + Math.random() * (b - a + 1));
}

export function parseGroupLink(link: string): { username?: string; hash?: string; raw: string } {
  const raw = link.trim();
  // t.me/+HASH or t.me/joinchat/HASH
  const inviteMatch = raw.match(/(?:t\.me\/\+|t\.me\/joinchat\/|telegram\.me\/joinchat\/)([A-Za-z0-9_-]+)/i);
  if (inviteMatch) return { hash: inviteMatch[1], raw };

  // t.me/username
  const userMatch = raw.match(/(?:t\.me\/|telegram\.me\/)([A-Za-z0-9_]+)/i);
  if (userMatch && !["joinchat", "addstickers", "share"].includes(userMatch[1].toLowerCase())) {
    return { username: userMatch[1], raw };
  }

  // bare username
  if (/^[A-Za-z][\w\d_]{3,31}$/.test(raw.replace(/^@/, ""))) {
    return { username: raw.replace(/^@/, ""), raw };
  }

  // bare invite hash
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) {
    return { hash: raw, raw };
  }

  return { raw };
}
