// Copyright (c) 2026 Tiltshift contributors (MIT License)
// Ported and adapted for Endure / ImmersiveMapWeb (2026).
// SPDX-License-Identifier: MIT
// Reference: https://github.com/tiltshift-maps/tiltshift/blob/main/src/tiles/pace.ts

/**
 * Learns how many concurrent transfers (2..24) the connection can carry from
 * observed tile arrival timings and byte sizes.
 */
export class TilePace {
  static readonly minWindow = 2;
  static readonly maxWindow = 24;

  /** Transfers that can share the link without holding each other up. */
  window = 3;
  private since = 0;
  private small = 0;

  get roomy(): boolean {
    return this.window >= 6;
  }

  arrived(ms: number, bytes: number, url = "", model = false, nowMs = performance.now()): void {
    const entry = url ? latestResourceEntry(url) : undefined;
    if (entry && entry.startTime >= nowMs - ms - 5 ? isCachedResource(entry) : ms < 20) return;

    const due = 120 + bytes / 200;
    if (ms > 2 * due) {
      this.stalled();
    } else if (model && bytes < 12_000 && ms >= 20 && ms <= 80 && this.window < 16) {
      if (!this.since || nowMs - this.since > 120) {
        this.since = nowMs - ms;
        this.small = 0;
      }
      this.since = Math.min(this.since, nowMs - ms);
      this.small += bytes;
      if (this.small >= 40_000) {
        this.window = Math.min(16, Math.max(6, this.window) + 4);
        this.small = 0;
      }
    } else if (bytes >= 12_000) {
      const quick = ms <= 80 + bytes / 400;
      if (this.window >= 8) {
        this.window = quick ? Math.min(TilePace.maxWindow, this.window + 2) : Math.max(8, this.window - 2);
      } else if (ms <= due) {
        this.window += 1;
      }
    }
  }

  stalled(): void {
    this.small = 0;
    this.window = Math.max(TilePace.minWindow, this.window >> 1);
  }

  seed(url: string): void {
    if (typeof globalThis.location === "undefined") return;
    try {
      const entry = latestResourceEntry(new URL(url, globalThis.location.href).href);
      if (!entry?.transferSize || isCachedResource(entry) || entry.encodedBodySize < 30_000) return;
      if (entry.encodedBodySize / Math.max(1, entry.responseEnd - entry.responseStart) > 400) {
        this.window = Math.max(6, this.window);
      }
    } catch {
      // Invalid URL in non-browser test environments.
    }
  }
}

function latestResourceEntry(url: string): PerformanceResourceTiming | undefined {
  if (typeof performance === "undefined" || typeof performance.getEntriesByName !== "function") return undefined;
  const entries = performance.getEntriesByName(url);
  return entries.length > 0 ? (entries[entries.length - 1] as PerformanceResourceTiming) : undefined;
}

function isCachedResource(entry?: PerformanceResourceTiming): boolean {
  return !!entry && entry.encodedBodySize > 0 && entry.transferSize < entry.encodedBodySize;
}
