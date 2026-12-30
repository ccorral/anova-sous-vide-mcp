import { STATUS_FRESHNESS_MS } from "../config.js";
import type { CookerStatus } from "../anova/types.js";

export interface CachedStatus {
  status: CookerStatus;
  fetchedAt: number;
}

export class StatusCache {
  private readonly entries = new Map<string, CachedStatus>();

  record(status: CookerStatus, fetchedAt = Date.now()): void {
    this.entries.set(status.cookerId, { status, fetchedAt });
  }

  get(cookerId: string): CachedStatus | undefined {
    return this.entries.get(cookerId);
  }

  isFresh(cookerId: string, now = Date.now(), maxAgeMs = STATUS_FRESHNESS_MS): boolean {
    const entry = this.entries.get(cookerId);
    return Boolean(entry && now - entry.fetchedAt <= maxAgeMs);
  }
}
