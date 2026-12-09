"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

/**
 * Tiny stale-while-revalidate cache: going back to a page shows the last data
 * instantly and refreshes it in the background. Also refetches when the Mini
 * App becomes visible again and (optionally) on an interval.
 */
const cache = new Map<string, { data: unknown; at: number }>();
const inflight = new Map<string, Promise<unknown>>();

export function invalidate(prefix: string) {
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}

export function useApi<T>(
  path: string | null,
  opts: { refreshMs?: number | ((data: T | undefined) => number | undefined) } = {},
) {
  const cached = path ? (cache.get(path)?.data as T | undefined) : undefined;
  const [data, setData] = useState<T | undefined>(cached);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!cached && Boolean(path));
  const dataRef = useRef(data);
  dataRef.current = data;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const load = useCallback(async () => {
    if (!path) return;
    try {
      let p = inflight.get(path) as Promise<T> | undefined;
      if (!p) {
        p = api<T>(path);
        inflight.set(path, p);
        p.finally(() => inflight.delete(path)).catch(() => undefined);
      }
      const res = await p;
      cache.set(path, { data: res, at: Date.now() });
      setData(res);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "خطا");
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    if (!path) return;
    const hit = cache.get(path);
    setData(hit?.data as T | undefined);
    setLoading(!hit);
    void load();
  }, [path, load]);

  // Polling (interval can depend on current data, e.g. only while orders run)
  useEffect(() => {
    if (!path) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const schedule = () => {
      const r = optsRef.current.refreshMs;
      const ms = typeof r === "function" ? r(dataRef.current) : r;
      if (!ms) {
        timer = setTimeout(schedule, 5000);
        return;
      }
      timer = setTimeout(async () => {
        if (document.visibilityState === "visible") await load();
        if (!stopped) schedule();
      }, ms);
    };
    schedule();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [path, load]);

  const mutate = useCallback(
    (next: T | ((prev: T | undefined) => T | undefined)) => {
      setData((prev) => {
        const value = typeof next === "function" ? (next as (p: T | undefined) => T | undefined)(prev) : next;
        if (path && value !== undefined) cache.set(path, { data: value, at: Date.now() });
        return value;
      });
    },
    [path],
  );

  return { data, error, loading, reload: load, mutate };
}
