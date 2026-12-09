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

    const s = await prisma.settings.update({
      where: { id: 1 },
      data: updateData,
    });

    await invalidateSettingsCache();
    return { settings: settingsToPublic(s) };
  });
};

export default settingsRoutes;
