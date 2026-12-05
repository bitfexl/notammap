/**
 * Runtime state of one upstream mirror: load balancing score, circuit breaker (pausing) and
 * detection of frequent non-200 responses.
 */

import type { MirrorConfig } from "./config";
import { log } from "./logger";

// --- circuit breaker tuning ---
/** Number of recent attempts considered for the failure rate. */
const HEALTH_WINDOW = 20;
/** Minimum attempts in the window before the failure rate can pause a mirror. */
const HEALTH_MIN_SAMPLES = 10;
/** Pause if at least this share of the recent attempts failed. */
const HEALTH_FAILURE_RATIO = 0.5;
/** Pause after this many failures in a row, regardless of the window. */
const HEALTH_CONSECUTIVE_FAILURES = 5;
const PAUSE_BASE_MS = 15_000;
const PAUSE_MAX_MS = 10 * 60_000;

// --- frequent status code detection ---
/** Length of one bucket; counts are estimated over a sliding window of this length. */
const WATCH_BUCKET_MS = 10 * 60_000;
/** A code is "frequent" if it occurred at least this many times in the window... */
const WATCH_MIN_COUNT = 10;
/** ...and makes up at least this share of the responses in the window. */
const WATCH_MIN_RATIO = 0.01;
/** Log the same mirror/code combination at most this often. */
const WATCH_LOG_EVERY_MS = 5 * 60_000;

const LATENCY_EWMA_ALPHA = 0.2;
/**
 * Latencies below this are treated as equal for balancing, so a few ms difference doesn't starve a mirror.
 * Also the (optimistic) starting value, so new mirrors get traffic and a real measurement quickly.
 */
const LATENCY_FLOOR_MS = 40;

/**
 * Health outcome of one attempt:
 * - "ok": the mirror works (200, but also 204/404/...: the mirror answered properly, the tile just may not exist).
 * - "failure": the mirror misbehaves (network error, timeout, 5xx, 429, 401/403, ...).
 * - "neutral": says nothing about the mirror (e.g. the client went away).
 */
export type HealthOutcome = "ok" | "failure" | "neutral";

export type MirrorStateName = "active" | "paused" | "probing";

export class Mirror {
  readonly id: string;
  readonly config: MirrorConfig;
  private readonly tilesetId: string;

  inflight = 0;
  latencyEwmaMs = LATENCY_FLOOR_MS;

  // ring buffer of recent outcomes, true = failure
  private readonly recent: boolean[] = [];
  private recentPos = 0;
  private recentFailures = 0;
  consecutiveFailures = 0;

  /** 0 = not paused. Otherwise the time the pause ends; after that one probe request is let through. */
  pausedUntil = 0;
  pauseCount = 0;
  private probeInFlight = false;

  private readonly watcher = new FrequentCodeWatcher();

  constructor(tilesetId: string, config: MirrorConfig) {
    this.tilesetId = tilesetId;
    this.id = config.mirrorId;
    this.config = config;
  }

  get state(): MirrorStateName {
    if (this.pausedUntil === 0) return "active";
    return Date.now() < this.pausedUntil ? "paused" : "probing";
  }

  get recentFailureRate(): number {
    return this.recent.length === 0
      ? 0
      : this.recentFailures / this.recent.length;
  }

  isAvailable(now: number): boolean {
    if (this.pausedUntil === 0) return true;
    if (now < this.pausedUntil) return false;
    // pause is over: half-open, let exactly one probe through
    return !this.probeInFlight;
  }

  /**
   * Selection weight, higher is better. Mirrors are picked randomly in proportion to it: load is spread
   * over all mirrors, with more going to fast, idle and reliable ones.
   */
  weight(): number {
    const latency = Math.max(LATENCY_FLOOR_MS, this.latencyEwmaMs);
    const failureRate = this.recentFailureRate;
    return (
      1 / ((this.inflight + 1) * latency * (1 + 9 * failureRate * failureRate))
    );
  }

  /** Marks the start of an attempt. Returns true if this attempt is the probe of a paused mirror. */
  begin(now: number): boolean {
    this.inflight++;
    if (this.pausedUntil !== 0 && now >= this.pausedUntil) {
      this.probeInFlight = true;
      return true;
    }
    return false;
  }

  end(
    isProbe: boolean,
    outcome: HealthOutcome,
    latencyMs: number | undefined,
    retryAfterMs: number | undefined,
  ): void {
    this.inflight--;
    if (isProbe) this.probeInFlight = false;

    if (latencyMs !== undefined) {
      this.latencyEwmaMs +=
        LATENCY_EWMA_ALPHA * (latencyMs - this.latencyEwmaMs);
    }
    if (outcome === "neutral") return;

    const failed = outcome === "failure";
    this.pushRecent(failed);
    this.consecutiveFailures = failed ? this.consecutiveFailures + 1 : 0;

    if (isProbe) {
      if (failed) {
        this.pause(
          retryAfterMs,
          "the probe request after the last pause failed",
        );
      } else {
        log.info(
          `Mirror "${this.id}" of tileset "${this.tilesetId}" works again, resuming it.`,
        );
        this.pausedUntil = 0;
        this.pauseCount = 0;
        this.resetRecent();
      }
      return;
    }

    if (!failed || this.pausedUntil !== 0) return;

    if (retryAfterMs !== undefined) {
      this.pause(retryAfterMs, "upstream asked to back off (Retry-After)");
    } else if (this.consecutiveFailures >= HEALTH_CONSECUTIVE_FAILURES) {
      this.pause(undefined, `${this.consecutiveFailures} failures in a row`);
    } else if (
      this.recent.length >= HEALTH_MIN_SAMPLES &&
      this.recentFailureRate >= HEALTH_FAILURE_RATIO
    ) {
      this.pause(
        undefined,
        `${this.recentFailures} of the last ${this.recent.length} requests failed`,
      );
    }
  }

  /** Records the result code of an attempt and logs if a non-200 code is frequent. */
  watchCode(code: string, now: number): void {
    const frequent = this.watcher.record(code, now);
    if (frequent) {
      log.warn(
        `Mirror "${this.id}" of tileset "${this.tilesetId}" frequently returns ${code}: ` +
          `~${frequent.count} of ~${frequent.total} responses (${(frequent.ratio * 100).toFixed(1)}%) in the last ${WATCH_BUCKET_MS / 60_000} minutes.`,
      );
    }
  }

  private pause(retryAfterMs: number | undefined, reason: string): void {
    const backoff = Math.min(
      PAUSE_MAX_MS,
      PAUSE_BASE_MS * 2 ** this.pauseCount,
    );
    const duration = Math.min(
      PAUSE_MAX_MS,
      Math.max(backoff, retryAfterMs ?? 0),
    );
    this.pauseCount++;
    this.pausedUntil = Date.now() + duration;
    this.consecutiveFailures = 0;
    this.resetRecent();
    log.warn(
      `Pausing mirror "${this.id}" of tileset "${this.tilesetId}" for ${Math.round(duration / 1000)}s (pause #${this.pauseCount}): ${reason}.`,
    );
  }

  private pushRecent(failed: boolean): void {
    if (this.recent.length < HEALTH_WINDOW) {
      this.recent.push(failed);
    } else {
      if (this.recent[this.recentPos]) this.recentFailures--;
      this.recent[this.recentPos] = failed;
      this.recentPos = (this.recentPos + 1) % HEALTH_WINDOW;
    }
    if (failed) this.recentFailures++;
  }

  private resetRecent(): void {
    this.recent.length = 0;
    this.recentPos = 0;
    this.recentFailures = 0;
  }
}

/**
 * Counts result codes per mirror over a sliding window (approximated with two buckets) and reports
 * non-200 codes that are frequent. Thresholds are low on purpose: with little traffic, 10 errors in
 * 10 minutes is already worth a log line.
 */
class FrequentCodeWatcher {
  private bucketStart = Date.now();
  private current = new Map<string, number>();
  private currentTotal = 0;
  private previous = new Map<string, number>();
  private previousTotal = 0;
  private readonly lastLogged = new Map<string, number>();

  record(
    code: string,
    now: number,
  ): { count: number; total: number; ratio: number } | undefined {
    this.rotate(now);
    this.currentTotal++;
    this.current.set(code, (this.current.get(code) ?? 0) + 1);
    if (code === "200") return undefined;

    const prevWeight = 1 - (now - this.bucketStart) / WATCH_BUCKET_MS;
    const count =
      (this.current.get(code) ?? 0) +
      (this.previous.get(code) ?? 0) * prevWeight;
    const total = this.currentTotal + this.previousTotal * prevWeight;
    const ratio = count / total;
    if (count < WATCH_MIN_COUNT || ratio < WATCH_MIN_RATIO) return undefined;

    const last = this.lastLogged.get(code);
    if (last !== undefined && now - last < WATCH_LOG_EVERY_MS) return undefined;
    this.lastLogged.set(code, now);
    return { count: Math.round(count), total: Math.round(total), ratio };
  }

  private rotate(now: number): void {
    const elapsed = now - this.bucketStart;
    if (elapsed < WATCH_BUCKET_MS) return;
    if (elapsed < 2 * WATCH_BUCKET_MS) {
      this.previous = this.current;
      this.previousTotal = this.currentTotal;
      this.bucketStart += WATCH_BUCKET_MS;
    } else {
      this.previous = new Map();
      this.previousTotal = 0;
      this.bucketStart = now;
    }
    this.current = new Map();
    this.currentTotal = 0;
  }
}
