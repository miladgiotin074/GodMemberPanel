import net from "node:net";
import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { updateSettingsSchema } from "@gmp/shared";
import { ensureSettings, getSettings, settingsToPublic } from "../lib/settings";
import { invalidateSettingsCache } from "../lib/settings-cache";

const settingsRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async () => {
    const s = await getSettings();
    return { settings: settingsToPublic(s) };
  });

  app.patch("/", async (req, reply) => {
    if (req.user.role !== "SUPER_ADMIN") {
      return reply.code(403).send({ error: "Only SUPER_ADMIN can update settings" });
    }

    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    await ensureSettings();
    const data = parsed.data;

    // Don't overwrite secrets with masked placeholders
    const updateData: Record<string, unknown> = {};
    if (data.host !== undefined) updateData.proxyHost = data.host;
    if (data.port !== undefined) updateData.proxyPort = data.port;
    if (data.username !== undefined) updateData.proxyUsername = data.username || null;
    if (data.password !== undefined && data.password !== "********") {
      updateData.proxyPassword = data.password || null;
    }
    if (data.apiId !== undefined) updateData.apiId = data.apiId;
    if (data.apiHash !== undefined && !data.apiHash.includes("…")) {
      updateData.apiHash = data.apiHash;
    }

    const rateKeys = [
      "inviteDelayMinMs",
      "inviteDelayMaxMs",
      "joinDelayMs",
      "leaveDelayMs",
      "accountSwitchDelayMs",
      "maxInvitesPerAccountPerHour",
      "maxInvitesPerAccountPerDay",
      "maxAddsPerAccount24h",
      "maxJoinsPerAccount24h",
      "parallelAccountsPerOrder",
      "leaveAfterOrder",
      "maxConcurrentAccountsGlobal",
      "maxAccountsPerOrder",
      "floodSleepThresholdSec",
      "floodCooldownMultiplier",
      "peerFloodDisableHours",
      "maxJoinRetries",
    ] as const;

    for (const key of rateKeys) {
      if (data[key] !== undefined) updateData[key] = data[key];
    }

    // Cross-field checks against the values that will be stored
    const current = await getSettings();
    const merged = { ...current, ...updateData } as typeof current;
    if (merged.inviteDelayMinMs > merged.inviteDelayMaxMs) {
      return reply.code(400).send({ error: "Minimum invite delay cannot be larger than the maximum" });
    }
    if (merged.maxInvitesPerAccountPerHour > merged.maxInvitesPerAccountPerDay) {
      return reply.code(400).send({ error: "Hourly limit cannot be larger than the daily limit" });
    }

    const s = await prisma.settings.update({
      where: { id: 1 },
      data: updateData,
    });

    await invalidateSettingsCache();
    return { settings: settingsToPublic(s) };
  });

  app.post("/test-proxy", async () => {
    const s = await getSettings();
    return testSocks5(s.proxyHost, s.proxyPort, Boolean(s.proxyUsername));
  });
};

/** Open a TCP connection to the SOCKS5 proxy and run the method negotiation. */
function testSocks5(host: string, port: number, withAuth: boolean, timeoutMs = 6000) {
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

export default settingsRoutes;
