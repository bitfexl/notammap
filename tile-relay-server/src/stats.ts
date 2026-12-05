/**
 * Request statistics. Counters are kept twice: since start and for the current log interval
 * (reset each time the statistics are logged). Only mirror ids are used, never mirror URLs or headers.
 */

import type { Tileset } from "./relay";

type CountMap = Record<string, number>;

function countMap(): CountMap {
  return Object.create(null) as CountMap;
}

function inc(map: CountMap, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

export class MirrorCounters {
  /** Upstream requests sent to this mirror. */
  attempts = 0;
  /** Upstream responses by HTTP status code. */
  responses = countMap();
  /** Attempts without an HTTP response, by kind ("timeout", "network:<code>"). */
  errors = countMap();
  /** Attempts aborted because the client went away. */
  clientAborted = 0;
  bytes = 0;
  latencyMsSum = 0;
  latencyCount = 0;

  toJSON() {
    return {
      attempts: this.attempts,
      responses: this.responses,
      errors: this.errors,
      clientAborted: this.clientAborted,
      bytes: this.bytes,
      latencyMsAvg:
        this.latencyCount === 0
          ? null
          : Math.round(this.latencyMsSum / this.latencyCount),
    };
  }
}

export class TilesetCounters {
  /** Valid tile requests (passed the z/x/y checks). */
  requests = 0;
  /** Responses sent to clients, by status code (includes invalid requests). */
  responses = countMap();
  /** Requests rejected before contacting an upstream, by reason. */
  rejected = countMap();
  /** Additional attempts at another mirror after a failed one. */
  retries = 0;
  /** Requests answered with 503 because every mirror was paused. */
  noMirrorAvailable = 0;
  /** Requests where the client disconnected before the tile was ready. */
  clientAborted = 0;
  bytesServed = 0;
  mirrors: Record<string, MirrorCounters> = {};

  constructor(mirrorIds: string[]) {
    for (const id of mirrorIds) this.mirrors[id] = new MirrorCounters();
  }
}

export class GlobalCounters {
  unknownTileset = 0;
  unknownRoute = 0;
  methodNotAllowed = 0;
}

class Period {
  readonly startedAt = Date.now();
  readonly global = new GlobalCounters();
  readonly tilesets: Record<string, TilesetCounters> = {};

  constructor(tilesets: Tileset[]) {
    for (const t of tilesets) {
      this.tilesets[t.id] = new TilesetCounters(t.mirrors.map((m) => m.id));
    }
  }

  toJSON() {
    const now = Date.now();
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      durationS: Math.round((now - this.startedAt) / 1000),
      ...this.global,
      tilesets: this.tilesets,
    };
  }
}

export class Stats {
  private readonly startedAt = Date.now();
  private readonly tilesetList: Tileset[];
  private total: Period;
  private interval: Period;

  constructor(tilesets: Tileset[]) {
    this.tilesetList = tilesets;
    this.total = new Period(tilesets);
    this.interval = new Period(tilesets);
  }

  tileset(id: string, fn: (c: TilesetCounters) => void): void {
    fn(this.total.tilesets[id]!);
    fn(this.interval.tilesets[id]!);
  }

  mirror(
    tilesetId: string,
    mirrorId: string,
    fn: (c: MirrorCounters) => void,
  ): void {
    fn(this.total.tilesets[tilesetId]!.mirrors[mirrorId]!);
    fn(this.interval.tilesets[tilesetId]!.mirrors[mirrorId]!);
  }

  global(fn: (c: GlobalCounters) => void): void {
    fn(this.total.global);
    fn(this.interval.global);
  }

  response(tilesetId: string, status: number, bytes: number): void {
    this.tileset(tilesetId, (c) => {
      inc(c.responses, String(status));
      c.bytesServed += bytes;
    });
  }

  rejected(tilesetId: string, reason: string, status: number): void {
    this.tileset(tilesetId, (c) => {
      inc(c.rejected, reason);
      inc(c.responses, String(status));
    });
  }

  mirrorResponse(
    tilesetId: string,
    mirrorId: string,
    status: number,
    bytes: number,
    latencyMs: number,
  ): void {
    this.mirror(tilesetId, mirrorId, (c) => {
      inc(c.responses, String(status));
      c.bytes += bytes;
      c.latencyMsSum += latencyMs;
      c.latencyCount++;
    });
  }

  mirrorError(tilesetId: string, mirrorId: string, kind: string): void {
    this.mirror(tilesetId, mirrorId, (c) => inc(c.errors, kind));
  }

  /** Full statistics, as served by /statistics. */
  snapshot() {
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
      mirrorState: this.mirrorState(),
      currentInterval: this.interval,
      sinceStart: this.total,
    };
  }

  /** Returns the statistics of the interval that just ended and starts a new interval. */
  rotateInterval() {
    const ended = this.interval;
    this.interval = new Period(this.tilesetList);
    return {
      interval: ended,
      mirrorState: this.mirrorState(),
    };
  }

  private mirrorState() {
    const result: Record<string, Record<string, unknown>> = {};
    for (const t of this.tilesetList) {
      const mirrors: Record<string, unknown> = {};
      for (const m of t.mirrors) {
        mirrors[m.id] = {
          state: m.state,
          pausedUntil:
            m.pausedUntil === 0 ? null : new Date(m.pausedUntil).toISOString(),
          pauseCount: m.pauseCount,
          inflight: m.inflight,
          consecutiveFailures: m.consecutiveFailures,
          recentFailureRate: Math.round(m.recentFailureRate * 100) / 100,
          latencyMsEwma: Math.round(m.latencyEwmaMs),
        };
      }
      result[t.id] = mirrors;
    }
    return result;
  }
}
