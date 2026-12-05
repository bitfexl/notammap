/**
 * Fetching a tile from the upstream mirrors of a tileset.
 *
 * Nothing is cached here. Upstream response headers are never passed on: a tile response only carries
 * Cache-Control, Content-Type and (if configured) Access-Control-Allow-Origin. Error responses have an
 * empty body, so nothing from an upstream error page (which might echo the URL incl. API key) leaks.
 */

import { contentTypeFor, type TilesetConfig } from "./config";
import { log } from "./logger";
import { Mirror, type HealthOutcome } from "./mirror";
import type { Stats } from "./stats";

export class Tileset {
  readonly id: string;
  readonly config: TilesetConfig;
  readonly mirrors: Mirror[];
  /** The only valid file name of a tile, e.g. "tile.png". */
  readonly tileFileName: string;
  readonly okHeaders: Record<string, string>;
  readonly errorHeaders: Record<string, string>;

  constructor(config: TilesetConfig, corsHeaders: Record<string, string>) {
    this.id = config.id;
    this.config = config;
    this.mirrors = config.mirrors.map((m) => new Mirror(config.id, m));
    this.tileFileName = `tile.${config.fileExtension}`;
    this.okHeaders = {
      "Cache-Control": `public, max-age=${config.cacheTimeS}, immutable`,
      "Content-Type": contentTypeFor(config.fileExtension),
      ...corsHeaders,
    };
    this.errorHeaders = {
      "Cache-Control": `public, max-age=${config.cacheTimeSError}`,
      ...corsHeaders,
    };
  }
}

type AttemptResult =
  | { kind: "ok"; body: ArrayBuffer }
  | { kind: "http"; status: number; retryable: boolean }
  | { kind: "timeout" }
  | { kind: "network" }
  | { kind: "aborted" };

export class Relay {
  private readonly stats: Stats;
  private readonly timeoutMs: number;

  constructor(stats: Stats, timeoutMs: number) {
    this.stats = stats;
    this.timeoutMs = timeoutMs;
  }

  /** z/x/y must already be validated. */
  async relayTile(
    ts: Tileset,
    z: number,
    x: number,
    y: number,
    clientSignal: AbortSignal,
  ): Promise<Response> {
    this.stats.tileset(ts.id, (c) => c.requests++);

    const tried: Mirror[] = [];
    let last: AttemptResult | undefined;

    for (let i = 0; i < ts.config.tryMirrors; i++) {
      const mirror = pickMirror(ts, tried);
      if (!mirror) break;
      tried.push(mirror);
      if (i > 0) this.stats.tileset(ts.id, (c) => c.retries++);

      const result = await this.attempt(
        ts,
        mirror,
        mirror.config.buildUrl(z, x, y),
        clientSignal,
      );

      if (result.kind === "ok") {
        this.stats.response(ts.id, 200, result.body.byteLength);
        return new Response(result.body, {
          status: 200,
          headers: ts.okHeaders,
        });
      }
      if (result.kind === "aborted") {
        // nobody is listening anymore, the response is discarded
        this.stats.tileset(ts.id, (c) => c.clientAborted++);
        return new Response(null, { status: 503, headers: ts.errorHeaders });
      }
      last = result;
      if (result.kind === "http" && !result.retryable) break;
    }

    let status: number;
    if (!last) {
      this.stats.tileset(ts.id, (c) => c.noMirrorAvailable++);
      status = 503;
    } else if (last.kind === "http") {
      status = last.status;
    } else if (last.kind === "timeout") {
      status = 504;
    } else {
      status = 502;
    }
    this.stats.response(ts.id, status, 0);
    return new Response(null, { status, headers: ts.errorHeaders });
  }

  private async attempt(
    ts: Tileset,
    mirror: Mirror,
    url: string,
    clientSignal: AbortSignal,
  ): Promise<AttemptResult> {
    const start = performance.now();
    const isProbe = mirror.begin(Date.now());
    this.stats.mirror(ts.id, mirror.id, (c) => c.attempts++);

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    let outcome: HealthOutcome = "neutral";
    let latencyMs: number | undefined;
    let retryAfterMs: number | undefined;

    try {
      const res = await fetch(url, {
        headers: mirror.config.headers,
        signal: AbortSignal.any([clientSignal, timeoutSignal]),
      });

      if (res.status === 200) {
        const body = await res.arrayBuffer();
        latencyMs = performance.now() - start;
        outcome = "ok";
        this.stats.mirrorResponse(
          ts.id,
          mirror.id,
          200,
          body.byteLength,
          latencyMs,
        );
        mirror.watchCode("200", Date.now());
        return { kind: "ok", body };
      }

      // error body is never used; release the connection
      res.body?.cancel().catch(() => {});
      latencyMs = performance.now() - start;
      const status = res.status >= 200 && res.status <= 599 ? res.status : 502;
      const { retryable, healthFailure } = classifyStatus(status);
      outcome = healthFailure ? "failure" : "ok";
      if (status === 429 || status === 503)
        retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      this.stats.mirrorResponse(ts.id, mirror.id, status, 0, latencyMs);
      mirror.watchCode(String(status), Date.now());
      return { kind: "http", status, retryable };
    } catch (e) {
      if (clientSignal.aborted) {
        this.stats.mirror(ts.id, mirror.id, (c) => c.clientAborted++);
        return { kind: "aborted" };
      }
      outcome = "failure";
      if (timeoutSignal.aborted) latencyMs = this.timeoutMs;
      const kind = timeoutSignal.aborted
        ? "timeout"
        : `network:${errorCode(e)}`;
      this.stats.mirrorError(ts.id, mirror.id, kind);
      mirror.watchCode(kind, Date.now());
      return timeoutSignal.aborted ? { kind: "timeout" } : { kind: "network" };
    } finally {
      mirror.end(isProbe, outcome, latencyMs, retryAfterMs);
    }
  }
}

/**
 * Picks an available mirror that wasn't tried yet (weighted random, see Mirror.weight),
 * or undefined if all are paused/tried.
 */
function pickMirror(ts: Tileset, exclude: Mirror[]): Mirror | undefined {
  const mirrors = ts.mirrors;
  if (mirrors.length === 1) {
    const m = mirrors[0]!;
    return exclude.length === 0 && m.isAvailable(Date.now()) ? m : undefined;
  }

  const now = Date.now();
  const weights = new Array<number>(mirrors.length);
  let total = 0;
  for (let i = 0; i < mirrors.length; i++) {
    const m = mirrors[i]!;
    const w = exclude.includes(m) || !m.isAvailable(now) ? 0 : m.weight();
    weights[i] = w;
    total += w;
  }
  if (total === 0) return undefined;

  let r = Math.random() * total;
  for (let i = 0; i < mirrors.length; i++) {
    r -= weights[i]!;
    if (r < 0 && weights[i]! > 0) return mirrors[i];
  }
  // floating point leftovers: last available one
  for (let i = mirrors.length - 1; i >= 0; i--) {
    if (weights[i]! > 0) return mirrors[i];
  }
  return undefined;
}

/**
 * - 2xx other than 200 (e.g. 204 "empty tile"), 400, 404, 410: the mirror works, the tile just isn't there.
 *   Not retried at another mirror, does not count against the mirror's health.
 * - Everything else (5xx, 429, 401/403, unexpected 3xx/4xx): the mirror has a problem. Retried at another
 *   mirror and counts against its health.
 */
function classifyStatus(status: number): {
  retryable: boolean;
  healthFailure: boolean;
} {
  if (
    (status >= 200 && status < 300) ||
    status === 400 ||
    status === 404 ||
    status === 410
  ) {
    return { retryable: false, healthFailure: false };
  }
  return { retryable: true, healthFailure: true };
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

/** Error code only: error messages may contain the upstream URL (and with it an API key). */
function errorCode(e: unknown): string {
  if (typeof e === "object" && e !== null) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
    const name = (e as { name?: unknown }).name;
    if (typeof name === "string" && name.length > 0) return name;
  }
  log.debug("Upstream request failed with a non-error value.");
  return "unknown";
}
