/**
 * HTTP endpoints:
 * - GET /                                 demo frontend (public/index.html), unless disabled
 * - GET /tilesets                         public info of all tilesets
 * - GET /statistics                       statistics as JSON
 * - GET /tile/{id}/{z}/{x}/{y}/tile.{ext}      a tile
 */

import { toPublicTileset, type RelayConfig } from "./config";
import { log } from "./logger";
import { Relay, Tileset } from "./relay";
import { Stats } from "./stats";

export interface ServerOptions {
  config: RelayConfig;
  hostname: string;
  port: number;
  upstreamTimeoutMs: number;
  /** Interval for logging statistics, 0 disables it. */
  statsIntervalMs: number;
  /** Serve the demo frontend at "/". */
  frontend: boolean;
}

const FRONTEND_FILE = `${import.meta.dir}/../public/index.html`;

/** Cache time for errors that don't belong to a tileset (unknown tileset/route). */
const GENERIC_ERROR_CACHE_S = 60;
const INT_PATTERN = /^\d{1,10}$/;

export async function startServer(opts: ServerOptions) {
  const cors: Record<string, string> = opts.config.accessControlAllowOrigin
    ? { "Access-Control-Allow-Origin": opts.config.accessControlAllowOrigin }
    : {};

  const tilesetList = opts.config.tilesets.map((t) => new Tileset(t, cors));
  const tilesets = new Map(tilesetList.map((t) => [t.id, t]));
  const stats = new Stats(tilesetList);
  const relay = new Relay(stats, opts.upstreamTimeoutMs);

  // built once from an explicit field list: private ("_") config can never end up here
  const tilesetsBody = JSON.stringify(
    opts.config.tilesets.map(toPublicTileset),
  );
  const tilesetsHeaders = {
    "Content-Type": "application/json",
    "Cache-Control": "public, max-age=60",
    ...cors,
  };
  const statisticsHeaders = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...cors,
  };
  const genericErrorHeaders = {
    "Cache-Control": `public, max-age=${GENERIC_ERROR_CACHE_S}`,
    ...cors,
  };
  const frontendHeaders = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
  };
  if (opts.frontend && !(await Bun.file(FRONTEND_FILE).exists())) {
    log.warn(`Frontend file ${FRONTEND_FILE} not found, "/" will return 404.`);
  }
  const preflightHeaders = {
    ...cors,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Max-Age": "86400",
  };

  /** Returns a response if the method is not GET/HEAD, otherwise undefined. */
  function checkMethod(req: Request): Response | undefined {
    if (req.method === "GET" || req.method === "HEAD") return undefined;
    if (req.method === "OPTIONS")
      return new Response(null, { status: 204, headers: preflightHeaders });
    stats.global((c) => c.methodNotAllowed++);
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD, OPTIONS", ...cors },
    });
  }

  const server = Bun.serve({
    hostname: opts.hostname,
    port: opts.port,
    // never show Bun's development error page (stack traces, source)
    development: false,

    routes: {
      "/": (req) => {
        const methodError = checkMethod(req);
        if (methodError) return methodError;
        if (!opts.frontend) {
          stats.global((c) => c.unknownRoute++);
          return new Response(null, {
            status: 404,
            headers: genericErrorHeaders,
          });
        }
        // a new BunFile per request: a cached one would keep the old size if the file changes
        return new Response(Bun.file(FRONTEND_FILE), {
          status: 200,
          headers: frontendHeaders,
        });
      },

      "/tilesets": (req) =>
        checkMethod(req) ??
        new Response(tilesetsBody, { status: 200, headers: tilesetsHeaders }),

      "/statistics": (req) =>
        checkMethod(req) ??
        new Response(JSON.stringify(stats.snapshot(), null, 2), {
          status: 200,
          headers: statisticsHeaders,
        }),

      "/tile/:id/:z/:x/:y/:file": (req) => {
        const methodError = checkMethod(req);
        if (methodError) return methodError;

        const { id, z: zs, x: xs, y: ys, file } = req.params;
        const ts = tilesets.get(id);
        if (!ts) {
          stats.global((c) => c.unknownTileset++);
          return new Response(null, {
            status: 404,
            headers: genericErrorHeaders,
          });
        }

        const reject = (reason: string, status: number) => {
          stats.rejected(ts.id, reason, status);
          return new Response(null, { status, headers: ts.errorHeaders });
        };

        if (file !== ts.tileFileName) return reject("wrongFileName", 404);
        if (
          !INT_PATTERN.test(zs) ||
          !INT_PATTERN.test(xs) ||
          !INT_PATTERN.test(ys)
        ) {
          return reject("malformedCoordinates", 400);
        }
        const z = Number(zs);
        const x = Number(xs);
        const y = Number(ys);
        if (z < ts.config.minZoom || z > ts.config.maxZoom)
          return reject("zoomOutOfRange", 404);
        const tilesPerAxis = 2 ** z;
        if (x >= tilesPerAxis || y >= tilesPerAxis)
          return reject("tileOutOfRange", 404);

        return relay.relayTile(ts, z, x, y, req.signal);
      },
    },

    fetch(req) {
      const methodError = checkMethod(req);
      if (methodError) return methodError;
      stats.global((c) => c.unknownRoute++);
      return new Response(null, { status: 404, headers: genericErrorHeaders });
    },

    error(err) {
      // log only the error type and stack location; never return details to the client
      log.error(
        `Unhandled error while handling a request: ${err.name}`,
        err.stack,
      );
      return new Response(null, {
        status: 500,
        headers: { "Cache-Control": "no-store", ...cors },
      });
    },
  });

  log.info(
    `Serving ${tilesetList.length} tileset(s) on http://${server.hostname}:${server.port} ` +
      `(${tilesetList.map((t) => `${t.id}: ${t.mirrors.length} mirror(s)`).join(", ")}).`,
  );

  if (opts.statsIntervalMs > 0) {
    setInterval(() => {
      log.info(
        "Statistics:\n" + JSON.stringify(stats.rotateInterval(), null, 2),
      );
    }, opts.statsIntervalMs);
  }

  return server;
}
