import { parseGroupLink as parseShared } from "@gmp/shared";

/** Stored links of older orders may be a bare name / hash: the worker keeps accepting them. */
export function parseGroupLink(link: string) {
  return parseShared(link, { lenient: true });
}

/** Sleep that ends early (without throwing) when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function randomBetween(min: number, max: number) {
  const a = Math.min(min, max);
  const b = Math.max(min, max);
  return Math.floor(a + Math.random() * (b - a + 1));
}

export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * One controller that aborts when any of the given signals aborts
 * (AbortSignal.any needs Node 20.3+). dispose() detaches the listeners.
 */
export function linkSignals(...signals: Array<AbortSignal | null | undefined>) {
  const ctl = new AbortController();
  const list = signals.filter((s): s is AbortSignal => Boolean(s));
  const onAbort = (s: AbortSignal) => () => {
    if (!ctl.signal.aborted) ctl.abort(s.reason);
  };
  const handlers = list.map((s) => {
    const h = onAbort(s);
    if (s.aborted) h();
    else s.addEventListener("abort", h, { once: true });
    return { s, h };
  });
  return {
    controller: ctl,
    signal: ctl.signal,
    dispose() {
      for (const { s, h } of handlers) s.removeEventListener("abort", h);
    },
  };
}

/** Reason text of an aborted signal ("pause", "drain"…). */
export function abortReason(signal: AbortSignal | null | undefined): string | null {
  if (!signal?.aborted) return null;
  const r = signal.reason as unknown;
  if (typeof r === "string") return r;
  if (r instanceof Error) return r.message;
  return "aborted";
}

export function turnToken() {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
