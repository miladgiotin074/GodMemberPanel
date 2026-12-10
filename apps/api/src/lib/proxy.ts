import net from "node:net";
import { redis } from "./redis";

/** Open a TCP connection to the SOCKS5 proxy and run the method negotiation. */
export function testSocks5(host: string, port: number, withAuth: boolean, timeoutMs = 6000) {
  return new Promise<{ ok: boolean; ms: number; error?: string }>((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    let done = false;
    const finish = (ok: boolean, error?: string) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, ms: Date.now() - started, ...(error ? { error } : {}) });
    };
    socket.setTimeout(timeoutMs, () => finish(false, "timeout"));
    socket.once("error", (err) => finish(false, err.message));
    socket.once("connect", () => {
      // VER=5, NMETHODS, METHODS (0x00 no-auth, 0x02 user/pass)
      socket.write(withAuth ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
    });
    socket.once("data", (buf) => {
      if (buf[0] !== 5) return finish(false, "Not a SOCKS5 proxy");
      if (buf[1] === 0xff) return finish(false, "Proxy rejected the auth methods");
      finish(true);
    });
  });
}


/** Proxy reachability for the dashboard chip, cached for a minute. */
export async function proxyHealthCached(host: string, port: number, withAuth: boolean) {
  const key = "gmp:cache:proxy-health";
  try {
    const hit = await redis.get(key);
    if (hit) return JSON.parse(hit) as { ok: boolean; ms: number; error?: string; at: number };
  } catch {
    /* fall through */
  }
  const res = { ...(await testSocks5(host, port, withAuth, 4000)), at: Date.now() };
  await redis.set(key, JSON.stringify(res), "EX", 60).catch(() => undefined);
  return res;
}
