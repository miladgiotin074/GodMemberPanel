/**
 * Control of running rounds: the API publishes pause / cancel / delete / edit on
 * a Redis channel and the worker aborts the matching BullMQ job through its
 * AbortSignal within ~1 s. Pub/sub can drop a message, so rounds also re-read
 * the order status from the database every few seconds (see RoundCtx.check).
 */
import type { Worker } from "bullmq";
import type Redis from "ioredis";
import { REDIS_CHANNELS, type OrderControlMessage } from "@gmp/shared";
import { createRedis } from "../lib/redis";

type Listener = (msg: OrderControlMessage) => void;

class Control {
  /** Aborted on SIGTERM: every round stops after its current request */
  readonly drain = new AbortController();
  private worker: Worker | null = null;
  private sub: Redis | null = null;
  private active = new Map<string, string>();
  private listeners = new Map<string, Set<Listener>>();

  get draining() {
    return this.drain.signal.aborted;
  }

  attach(worker: Worker) {
    this.worker = worker;
  }

  async start() {
    if (this.sub) return;
    this.sub = createRedis();
    this.sub.on("message", (_channel, raw) => {
      let msg: OrderControlMessage;
      try {
        msg = JSON.parse(raw) as OrderControlMessage;
      } catch {
        return;
      }
      if (!msg?.orderId) return;
      for (const fn of this.listeners.get(msg.orderId) ?? []) {
        try {
          fn(msg);
        } catch {
          /* ignore */
        }
      }
      if (["pause", "cancel", "delete"].includes(msg.action)) {
        const jobId = this.active.get(msg.orderId);
        if (jobId && this.worker) this.worker.cancelJob(jobId, msg.action);
      }
    });
    await this.sub.subscribe(REDIS_CHANNELS.ORDER_CONTROL);
  }

  register(orderId: string, jobId: string) {
    this.active.set(orderId, jobId);
  }

  unregister(orderId: string, jobId: string) {
    if (this.active.get(orderId) === jobId) this.active.delete(orderId);
  }

  isActive(orderId: string) {
    return this.active.has(orderId);
  }

  activeOrders() {
    return [...this.active.keys()];
  }

  /** Listen for control messages of one order (edit → reload options). */
  on(orderId: string, fn: Listener) {
    let set = this.listeners.get(orderId);
    if (!set) {
      set = new Set();
      this.listeners.set(orderId, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (!set!.size) this.listeners.delete(orderId);
    };
  }

  startDrain() {
    if (!this.drain.signal.aborted) this.drain.abort("drain");
    this.worker?.cancelAllJobs("drain");
  }

  async close() {
    await this.sub?.quit().catch(() => undefined);
    this.sub = null;
  }
}

export const control = new Control();
