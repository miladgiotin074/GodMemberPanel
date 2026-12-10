import type { FastifyReply } from "fastify";
import type { ZodError } from "zod";
import { ERROR_FA } from "@gmp/shared";

/**
 * Every error answer is { error, code, details? }: `code` is stable (the panel
 * and the bot translate it with ERROR_FA), `error` a readable fallback.
 */
export function fail(reply: FastifyReply, status: number, code: string, details?: unknown, message?: string) {
  return reply.code(status).send({ error: message ?? ERROR_FA[code] ?? code, code, ...(details !== undefined ? { details } : {}) });
}

/** Zod issues → { field: message } (first message per field). */
export function zodFields(err: ZodError) {
  const fields: Record<string, string> = {};
  for (const issue of err.issues) {
    const key = issue.path.join(".") || "_";
    if (!fields[key]) fields[key] = issue.message;
  }
  return fields;
}

export function validationFail(reply: FastifyReply, err: ZodError) {
  return fail(reply, 400, "VALIDATION", { fields: zodFields(err) });
}

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message?: string,
    public details?: unknown,
  ) {
    super(message ?? ERROR_FA[code] ?? code);
  }
}
