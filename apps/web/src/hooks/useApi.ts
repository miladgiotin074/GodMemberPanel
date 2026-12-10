"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

/**
 * Small stale-while-revalidate cache: going back to a page shows the last data
 * instantly and refreshes it in the background. Refetches when the Mini App
 * becomes visible again and (optionally) on an interval.
 *
 *  - an answer for a path that is no longer current is ignored (no flicker of
 *    old filter results after typing fast)
 *  - while a new path loads, the previous data stays on screen (keepPrevious)
 *  - `stale` / `error` tell the page that what it shows may be old
 */
const MAX_ENTRIES = 80;
const cache = new Map<string, { data: unknown; at: number }>();
const inflight = new Map<string, Promise<unknown>>();

function remember(path: string, data: unknown) {
  cache.delete(path);
  cache.set(path, { data, at: Date.now() });
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
}

export function invalidate(prefix: string) {
  for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
}

export function useApi<T>(
  path: string | null,
  opts: { refreshMs?: number | ((data: T | undefined) => number | undefined); keepPrevious?: boolean } = {},
) {
  const cached = path ? (cache.get(path)?.data as T | undefined) : undefined;
  const [data, setData] = useState<T | undefined>(cached);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!cached && Boolean(path));
  const [updatedAt, setUpdatedAt] = useState<number | null>(path ? (cache.get(path)?.at ?? null) : null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const pathRef = useRef(path);
  pathRef.current = path;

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
      remember(path, res);
      if (pathRef.current !== path) return;
      setData(res);
      setError(null);
      setUpdatedAt(Date.now());
    } catch (e) {
      if (pathRef.current !== path) return;
      setError(e instanceof Error ? e.message : "خطا");
    } finally {
      if (pathRef.current === path) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    if (!path) return;
    const hit = cache.get(path);
    if (hit) {
      setData(hit.data as T);
      setUpdatedAt(hit.at);
      setLoading(false);
    } else {
      if (!optsRef.current.keepPrevious) setData(undefined);
      setLoading(true);
    }
    setError(null);
    void load();
  }, [path, load]);

  // Polling (interval can depend on the current data, e.g. only while orders run)
  useEffect(() => {
    if (!path) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const schedule = () => {
      const r = optsRef.current.refreshMs;
      const ms = typeof r === "function" ? r(dataRef.current) : r;
      if (!ms) return;
      timer = setTimeout(async () => {
        if (document.visibilityState === "visible") await load();
        if (!stopped) schedule();
      }, ms);
    };
    schedule();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void load();
      // the interval may have changed with the data
      if (timer) clearTimeout(timer);
      schedule();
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
        if (path && value !== undefined) remember(path, value);
        return value;
      });
    },
    [path],
  );

  return { data, error, loading, stale: Boolean(error && data), updatedAt, reload: load, mutate };
}
