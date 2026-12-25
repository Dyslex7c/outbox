import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { getEnvInt, loadDotEnv } from "./src/db/env";
import { createPool } from "./src/db/pool";
import {
  claimDeliveries,
  finishDeliveryFailure,
  finishDeliverySuccess,
  sendDeliveryHttp,
  sweepExpiredExhaustedLeases,
} from "./src/lib/deliveries";
import type { ClaimedDelivery } from "./src/lib/types";
import type { LookupFn } from "./src/lib/url-safety";

export interface WorkerOptions {
  workerId?: string;
  pool?: Pool;
  maxInFlight?: number;
  leaseSeconds?: number;
  pollMs?: number;
  idlePollMs?: number;
  outageThreshold?: number;
  baseBackoffMs?: number;
  capBackoffMs?: number;
  endpointIds?: string[];
  fetchFn?: typeof fetch;
  allowPrivateHosts?: boolean;
  lookupFn?: LookupFn;
  logger?: Pick<Console, "log" | "error">;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OutboxWorker {
  readonly workerId: string;
  private readonly pool: Pool;
  private readonly maxInFlight: number;
  private readonly leaseSeconds: number;
  private readonly pollMs: number;
  private readonly idlePollMs: number;
  private readonly outageThreshold?: number;
  private readonly baseBackoffMs?: number;
  private readonly capBackoffMs?: number;
  private readonly endpointIds?: string[];
  private readonly fetchFn?: typeof fetch;
  private readonly allowPrivateHosts?: boolean;
  private readonly lookupFn?: LookupFn;
  private readonly logger: Pick<Console, "log" | "error">;

  private stopping = false;
  private inFlight = new Set<Promise<void>>();

  constructor(options: WorkerOptions = {}) {
    loadDotEnv();
    this.workerId = options.workerId ?? `${os.hostname()}-${process.pid}`;
    this.pool = options.pool ?? createPool();
    this.maxInFlight =
      options.maxInFlight ?? getEnvInt("OUTBOX_WORKER_MAX_IN_FLIGHT", 12, 1);
    this.leaseSeconds =
      options.leaseSeconds ?? getEnvInt("OUTBOX_WORKER_LEASE_SECONDS", 30, 5);
    this.pollMs = options.pollMs ?? getEnvInt("OUTBOX_WORKER_POLL_MS", 250, 20);
    this.idlePollMs =
      options.idlePollMs ?? getEnvInt("OUTBOX_WORKER_IDLE_POLL_MS", 1000, 50);
    this.outageThreshold = options.outageThreshold;
    this.baseBackoffMs = options.baseBackoffMs;
    this.capBackoffMs = options.capBackoffMs;
    this.endpointIds = options.endpointIds;
    this.fetchFn = options.fetchFn;
    this.allowPrivateHosts = options.allowPrivateHosts;
    this.lookupFn = options.lookupFn;
    this.logger = options.logger ?? console;
  }

  get activeCount(): number {
    return this.inFlight.size;
  }

  async runOnce(): Promise<number> {
    await sweepExpiredExhaustedLeases(this.pool, this.outageThreshold);

    const freeSlots = this.maxInFlight - this.inFlight.size;
    if (freeSlots <= 0) return 0;

    const claimed = await claimDeliveries({
      workerId: this.workerId,
      limit: freeSlots,
      leaseSeconds: this.leaseSeconds,
      pool: this.pool,
      endpointIds: this.endpointIds,
    });

    for (const item of claimed) {
      const task = this.processOne(item).finally(() => {
        this.inFlight.delete(task);
      });
      this.inFlight.add(task);
    }

    return claimed.length;
  }

  private async processOne(item: ClaimedDelivery): Promise<void> {
    const outcome = await sendDeliveryHttp(item, {
      fetchFn: this.fetchFn,
      allowPrivateHosts: this.allowPrivateHosts,
      lookupFn: this.lookupFn,
    });

    try {
      if (outcome.ok && outcome.httpStatus !== null) {
        const res = await finishDeliverySuccess({
          deliveryId: item.id,
          endpointId: item.endpoint_id,
          leaseToken: item.lease_token,
          attemptNumber: item.attempt_count,
          httpStatus: outcome.httpStatus,
          latencyMs: outcome.latencyMs,
          responseSnippet: outcome.responseSnippet,
          pool: this.pool,
        });
        if (!res.applied) {
          this.logger.log(
            `[${this.workerId}] ignored stale success for delivery ${item.id} (${res.reason})`,
          );
        } else if (res.outageResolved) {
          this.logger.log(
            `[${this.workerId}] outage resolved for ${item.endpoint_name}; draining ${res.releasedFromOutage} held event(s) sequentially`,
          );
        }
        return;
      }

      const res = await finishDeliveryFailure({
        deliveryId: item.id,
        endpointId: item.endpoint_id,
        leaseToken: item.lease_token,
        attemptNumber: item.attempt_count,
        httpStatus: outcome.httpStatus,
        latencyMs: outcome.latencyMs,
        errorKind: outcome.errorKind ?? "network_error",
        errorMessage: outcome.errorMessage ?? "Delivery failed",
        responseSnippet: outcome.responseSnippet,
        retryAfterHeader: outcome.retryAfterHeader,
        outageThreshold: this.outageThreshold,
        baseBackoffMs: this.baseBackoffMs,
        capBackoffMs: this.capBackoffMs,
        pool: this.pool,
      });
      if (!res.applied) {
        this.logger.log(
          `[${this.workerId}] ignored stale failure for delivery ${item.id} (${res.reason})`,
        );
      } else if (res.outageOpened) {
        this.logger.log(
          `[${this.workerId}] outage opened for ${item.endpoint_name} (${res.outageId}) after ${res.consecutiveFailures} consecutive failures`,
        );
      }
    } catch (err) {
      this.logger.error(
        `[${this.workerId}] failed to commit outcome for delivery ${item.id}:`,
        err,
      );
    }
  }

  async start(): Promise<void> {
    this.logger.log(
      `[${this.workerId}] worker started (maxInFlight=${this.maxInFlight}, leaseSeconds=${this.leaseSeconds})`,
    );

    while (!this.stopping) {
      try {
        const claimedCount = await this.runOnce();
        if (this.stopping) break;
        const waitMs =
          claimedCount > 0 || this.inFlight.size > 0
            ? this.pollMs
            : this.idlePollMs;
        await sleep(waitMs);
      } catch (err) {
        this.logger.error(`[${this.workerId}] worker loop error:`, err);
        if (!this.stopping) {
          await sleep(this.idlePollMs);
        }
      }
    }

    await this.waitForInFlight(10_000);
  }

  stop(): void {
    this.stopping = true;
  }

  async waitForInFlight(timeoutMs: number): Promise<void> {
    if (this.inFlight.size === 0) return;
    const drain = Promise.allSettled([...this.inFlight]);
    await Promise.race([drain, sleep(timeoutMs)]);
  }
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const pool = createPool();
  const worker = new OutboxWorker({ pool });

  const shutdown = (signal: string) => {
    console.log(`[${worker.workerId}] received ${signal}, draining...`);
    worker.stop();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  worker
    .start()
    .catch((err) => {
      console.error(`[${worker.workerId}] fatal error:`, err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end();
    });
}
