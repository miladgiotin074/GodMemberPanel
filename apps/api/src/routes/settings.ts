import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import {
  BOOL_SETTING_KEYS,
  checkSettings,
  NUMBER_RULES,
  PACING_PRESETS,
  toEnDigits,
  type PresetName,
} from "@gmp/shared";
import { ensureSettings, getSettings, settingsToPublic } from "../lib/settings";
import { invalidateSettingsCache } from "../lib/settings-cache";
import { fail } from "../lib/errors";
import { audit } from "../lib/audit";
import { testSocks5 } from "../lib/proxy";

/** Old panel builds sent proxy fields as host/port/username/password */
const ALIASES: Record<string, string> = { host: "proxyHost", port: "proxyPort", username: "proxyUsername", password: "proxyPassword" };

const MASKED_PASSWORD = "********";

function toNumber(v: unknown) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "") return Number(toEnDigits(v).trim());
  return Number.NaN;
}

const settingsRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async () => {
    const s = await getSettings();
    return { settings: settingsToPublic(s), presets: PACING_PRESETS };
  });

  app.patch("/", { preHandler: app.requireSuperAdmin }, async (req, reply) => {
    const raw = (req.body || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) body[ALIASES[k] ?? k] = v;

    // A preset fills the pacing fields (explicit fields in the same request win)
    const preset = typeof body.preset === "string" ? (body.preset as PresetName) : null;
    const patch: Record<string, unknown> = preset && PACING_PRESETS[preset] ? { ...PACING_PRESETS[preset] } : {};

    for (const key of Object.keys(NUMBER_RULES)) {
      if (body[key] !== undefined && body[key] !== null && body[key] !== "") patch[key] = toNumber(body[key]);
    }
    for (const key of BOOL_SETTING_KEYS) if (body[key] !== undefined) patch[key] = body[key];
    if (body.proxyHost !== undefined) patch.proxyHost = typeof body.proxyHost === "string" ? body.proxyHost.trim() : body.proxyHost;
    if (body.proxyUsername !== undefined) patch.proxyUsername = typeof body.proxyUsername === "string" ? body.proxyUsername.trim() || null : null;
    // The masked placeholder means "unchanged"; an empty string clears the password
    if (body.proxyPassword !== undefined && body.proxyPassword !== MASKED_PASSWORD) {
      patch.proxyPassword = typeof body.proxyPassword === "string" && body.proxyPassword !== "" ? body.proxyPassword : null;
    }
    if (body.clearProxyPassword === true) patch.proxyPassword = null;
    if (typeof body.apiHash === "string" && !body.apiHash.includes("…")) patch.apiHash = body.apiHash.trim();
    if (typeof body.timezone === "string") patch.timezone = body.timezone.trim();
    if (typeof body.defaultCountryCode === "string") patch.defaultCountryCode = toEnDigits(body.defaultCountryCode).replace(/[^\d]/g, "");

    await ensureSettings();
    const current = await getSettings();
    const issues = checkSettings(patch, current as unknown as Record<string, unknown>);
    if (issues.length) {
      const fields = Object.fromEntries(issues.map((i) => [i.field, i.message]));
      const code = issues.find((i) => i.code !== "VALIDATION")?.code ?? "VALIDATION";
      return fail(reply, 400, code, { fields });
    }

    const s = await prisma.settings.update({ where: { id: 1 }, data: patch });
    await invalidateSettingsCache();
    const changed = Object.keys(patch).filter((k) => k !== "proxyPassword" && k !== "apiHash");
    await audit(req, "settings.update", { type: "settings" }, {
      fields: changed,
      ...(preset ? { preset } : {}),
      ...("proxyPassword" in patch ? { proxyPassword: patch.proxyPassword ? "changed" : "cleared" } : {}),
      ...("apiHash" in patch ? { apiHash: "changed" } : {}),
    });
    return { settings: settingsToPublic(s), presets: PACING_PRESETS };
  });

  app.post("/test-proxy", async () => {
    const s = await getSettings();
    return testSocks5(s.proxyHost, s.proxyPort, Boolean(s.proxyUsername));
  });
};

export default settingsRoutes;
