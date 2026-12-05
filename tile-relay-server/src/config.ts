/**
 * Loading and validation of the tile config.
 *
 * Fields prefixed with "_" in the JSON (e.g. "_mirrors", "_tryMirrors") are private: they may contain
 * upstream URLs with API keys or secret headers. They are only ever used internally and must never be
 * sent to a client. To make this hard to get wrong, the parsed config keeps public and private fields
 * apart and everything sent to clients is built from explicit field lists.
 */

import { log } from "./logger";

export interface MirrorConfig {
  mirrorId: string;
  /** Private: may contain an API key. Never log or expose. */
  url: string;
  /** Private: may contain secrets. Never log or expose. */
  headers: Record<string, string>;
  /** Builds the upstream URL for a tile. */
  buildUrl: (z: number, x: number, y: number) => string;
}

export interface TilesetConfig {
  /** Used in tile URLs. May change, e.g. to invalidate downstream caches. */
  id: string;
  /** Stable id for clients to recognise a tileset across changes of id and name. */
  nameId: string;
  name: string;
  description: string;
  /** Attribution text, e.g. "© OpenStreetMap contributors". */
  attribution: string | undefined;
  attributionUrl: string | undefined;
  minZoom: number;
  maxZoom: number;
  cacheTimeS: number;
  cacheTimeSError: number;
  fileExtension: string;
  /** What the tiles contain, so clients know how to display them. */
  tileType: TileType;
  /** Tile width/height in pixels. */
  tileSize: number;
  /** The tiles are meant to be drawn on top of a base layer (transparent background), e.g. aeronautical data. */
  isOverlay: boolean;
  /** Private ("_tryMirrors"): how many different mirrors to try for one request (>= 1). */
  tryMirrors: number;
  /** Private ("_mirrors"). */
  mirrors: MirrorConfig[];
}

export interface RelayConfig {
  version: string | undefined;
  /** Value for the Access-Control-Allow-Origin header, if set. */
  accessControlAllowOrigin: string | undefined;
  tilesets: TilesetConfig[];
}

/**
 * - raster: image tiles
 * - vector: vector tiles (MVT)
 * - raster-dem-terrarium / raster-dem-mapbox: elevation encoded in RGB (Terrarium or Mapbox Terrain-RGB)
 */
export const TILE_TYPES = [
  "raster",
  "vector",
  "raster-dem-terrarium",
  "raster-dem-mapbox",
] as const;
export type TileType = (typeof TILE_TYPES)[number];

/** The public view of a tileset, as served by /tilesets. Built from an explicit field list. */
export interface PublicTileset {
  id: string;
  nameId: string;
  name: string;
  description: string;
  attribution: string | null;
  attributionUrl: string | null;
  minZoom: number;
  maxZoom: number;
  fileExtension: string;
  tileType: TileType;
  tileSize: number;
  isOverlay: boolean;
}

export function toPublicTileset(t: TilesetConfig): PublicTileset {
  return {
    id: t.id,
    nameId: t.nameId,
    name: t.name,
    description: t.description,
    attribution: t.attribution ?? null,
    attributionUrl: t.attributionUrl ?? null,
    minZoom: t.minZoom,
    maxZoom: t.maxZoom,
    fileExtension: t.fileExtension,
    tileType: t.tileType,
    tileSize: t.tileSize,
    isOverlay: t.isOverlay,
  };
}

export class ConfigError extends Error {}

/** Known tile file extensions. Unknown ones are served as application/octet-stream (with a startup warning). */
const CONTENT_TYPES: Record<string, string> = {
  // raster
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  jxl: "image/jxl",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  // vector
  pbf: "application/x-protobuf",
  mvt: "application/vnd.mapbox-vector-tile",
  // 3d terrain (Cesium quantized mesh)
  terrain: "application/vnd.quantized-mesh",
  // data
  json: "application/json",
  geojson: "application/geo+json",
  topojson: "application/json",
};

export function contentTypeFor(extension: string): string {
  return CONTENT_TYPES[extension.toLowerCase()] ?? "application/octet-stream";
}

/** Highest supported zoom level; keeps 2^z well inside the safe integer range. */
export const MAX_SUPPORTED_ZOOM = 30;

const ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export async function loadConfig(path: string): Promise<RelayConfig> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new ConfigError(`Config file not found: ${path}`);
  }
  let raw: unknown;
  try {
    raw = await file.json();
  } catch (e) {
    throw new ConfigError(
      `Config file ${path} is not valid JSON: ${(e as Error).message}`,
    );
  }
  const config = parseConfig(raw);
  warnAboutConfig(config);
  return config;
}

function parseConfig(raw: unknown): RelayConfig {
  const root = asObject(raw, "config");
  const tilesetsRaw = root["tilesets"];
  if (!Array.isArray(tilesetsRaw) || tilesetsRaw.length === 0) {
    throw new ConfigError(`config: "tilesets" must be a non-empty array`);
  }

  const tilesets = tilesetsRaw.map((t, i) => parseTileset(t, `tilesets[${i}]`));

  const ids = new Set<string>();
  const nameIds = new Set<string>();
  for (const t of tilesets) {
    if (ids.has(t.id))
      throw new ConfigError(`config: duplicate tileset id "${t.id}"`);
    if (nameIds.has(t.nameId))
      throw new ConfigError(`config: duplicate tileset nameId "${t.nameId}"`);
    ids.add(t.id);
    nameIds.add(t.nameId);
  }

  return {
    version: optionalString(root, "version", "config"),
    accessControlAllowOrigin: optionalString(
      root,
      "accessControlAllowOrigin",
      "config",
    ),
    tilesets,
  };
}

function parseTileset(raw: unknown, ctx: string): TilesetConfig {
  const o = asObject(raw, ctx);

  const id = requireString(o, "id", ctx);
  if (!ID_PATTERN.test(id)) {
    throw new ConfigError(
      `${ctx}: "id" may only contain letters, digits, ".", "_" and "-"`,
    );
  }
  ctx = `tileset "${id}"`;

  const minZoom = requireInt(o, "minZoom", ctx, 0, MAX_SUPPORTED_ZOOM);
  const maxZoom = requireInt(o, "maxZoom", ctx, 0, MAX_SUPPORTED_ZOOM);
  if (minZoom > maxZoom)
    throw new ConfigError(
      `${ctx}: "minZoom" must not be greater than "maxZoom"`,
    );

  const fileExtension = requireString(o, "fileExtension", ctx).replace(
    /^\./,
    "",
  );
  if (!/^[A-Za-z0-9]+$/.test(fileExtension)) {
    throw new ConfigError(
      `${ctx}: "fileExtension" must be alphanumeric (e.g. "png")`,
    );
  }

  const mirrorsRaw = o["_mirrors"];
  if (!Array.isArray(mirrorsRaw) || mirrorsRaw.length === 0) {
    throw new ConfigError(`${ctx}: "_mirrors" must be a non-empty array`);
  }
  const mirrors = mirrorsRaw.map((m, i) =>
    parseMirror(m, `${ctx} _mirrors[${i}]`),
  );
  const mirrorIds = new Set<string>();
  for (const m of mirrors) {
    if (mirrorIds.has(m.mirrorId))
      throw new ConfigError(`${ctx}: duplicate mirrorId "${m.mirrorId}"`);
    mirrorIds.add(m.mirrorId);
  }

  const tileTypeRaw = optionalString(o, "tileType", ctx) ?? "raster";
  if (!(TILE_TYPES as readonly string[]).includes(tileTypeRaw)) {
    throw new ConfigError(
      `${ctx}: "tileType" must be one of ${TILE_TYPES.join(", ")}`,
    );
  }
  const tileType = tileTypeRaw as TileType;
  const tileSize =
    o["tileSize"] === undefined ? 256 : requireInt(o, "tileSize", ctx, 1, 4096);
  const isOverlay = optionalBoolean(o, "isOverlay", ctx) ?? false;

  const tryMirrors =
    o["_tryMirrors"] === undefined
      ? 1
      : requireInt(o, "_tryMirrors", ctx, 1, 1000);

  return {
    id,
    nameId: requireString(o, "nameId", ctx),
    name: requireString(o, "name", ctx),
    description: optionalString(o, "description", ctx) ?? "",
    attribution: optionalString(o, "attribution", ctx),
    attributionUrl: optionalString(o, "attributionUrl", ctx),
    minZoom,
    maxZoom,
    cacheTimeS: requireInt(o, "cacheTimeS", ctx, 0, Number.MAX_SAFE_INTEGER),
    cacheTimeSError: requireInt(
      o,
      "cacheTimeSError",
      ctx,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    fileExtension,
    tileType,
    tileSize,
    isOverlay,
    tryMirrors,
    mirrors,
  };
}

function parseMirror(raw: unknown, ctx: string): MirrorConfig {
  const o = asObject(raw, ctx);
  const mirrorId = requireString(o, "mirrorId", ctx);
  if (!ID_PATTERN.test(mirrorId)) {
    throw new ConfigError(
      `${ctx}: "mirrorId" may only contain letters, digits, ".", "_" and "-"`,
    );
  }
  ctx = `${ctx} (mirror "${mirrorId}")`;

  // Note: the url is never part of an error message, it may contain an API key.
  const url = requireString(o, "url", ctx);
  for (const key of ["{x}", "{y}", "{z}"]) {
    if (!url.includes(key))
      throw new ConfigError(
        `${ctx}: "url" must contain the placeholder ${key}`,
      );
  }
  const buildUrl = compileUrlTemplate(url);
  let parsed: URL;
  try {
    parsed = new URL(buildUrl(0, 0, 0));
  } catch {
    throw new ConfigError(`${ctx}: "url" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${ctx}: "url" must use http or https`);
  }

  const headers: Record<string, string> = {};
  const headersRaw = o["headers"];
  if (headersRaw !== undefined) {
    const h = asObject(headersRaw, `${ctx} headers`);
    for (const [name, value] of Object.entries(h)) {
      if (typeof value !== "string")
        throw new ConfigError(`${ctx}: header "${name}" must be a string`);
      headers[name] = value;
    }
    try {
      new Headers(headers);
    } catch {
      throw new ConfigError(
        `${ctx}: "headers" contains an invalid header name or value`,
      );
    }
  }

  return { mirrorId, url, headers, buildUrl };
}

/** Precompiles "https://host/{z}/{x}/{y}.png" into a fast string builder. */
function compileUrlTemplate(
  url: string,
): (z: number, x: number, y: number) => string {
  // split with a capture group: [literal, key, literal, key, ..., literal]
  const pieces = url.split(/\{([xyz])\}/);
  const literals: string[] = [];
  const keys: string[] = [];
  for (let i = 0; i < pieces.length; i++) {
    (i % 2 === 0 ? literals : keys).push(pieces[i]!);
  }
  return (z, x, y) => {
    let s = literals[0]!;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      s += (k === "x" ? x : k === "y" ? y : z) + literals[i + 1]!;
    }
    return s;
  };
}

/** Startup warnings. Never prints mirror URLs or headers (may contain secrets), only mirror ids. */
function warnAboutConfig(config: RelayConfig): void {
  for (const t of config.tilesets) {
    if (!(t.fileExtension.toLowerCase() in CONTENT_TYPES)) {
      log.warn(
        `Tileset "${t.id}": unknown file extension "${t.fileExtension}", tiles will be served as application/octet-stream.`,
      );
    }
    if (t.cacheTimeSError > t.cacheTimeS) {
      log.warn(
        `Tileset "${t.id}": cacheTimeSError (${t.cacheTimeSError}) is longer than cacheTimeS (${t.cacheTimeS}).`,
      );
    }
    if (t.tryMirrors > t.mirrors.length) {
      log.warn(
        `Tileset "${t.id}": _tryMirrors is ${t.tryMirrors} but only ${t.mirrors.length} mirror(s) are configured; at most ${t.mirrors.length} will be tried.`,
      );
    }
    for (const m of t.mirrors) {
      const ext = urlPathExtension(m.url);
      if (ext === undefined) {
        log.warn(
          `Tileset "${t.id}", mirror "${m.mirrorId}": the url has no file extension, cannot verify that it serves ".${t.fileExtension}" tiles.`,
        );
      } else if (ext.toLowerCase() !== t.fileExtension.toLowerCase()) {
        log.warn(
          `Tileset "${t.id}", mirror "${m.mirrorId}": the url ends in ".${ext}" but the tileset's fileExtension is ".${t.fileExtension}".`,
        );
      }
      const leftover = m.buildUrl(0, 0, 0).match(/\{[^}]*\}/);
      if (leftover) {
        log.warn(
          `Tileset "${t.id}", mirror "${m.mirrorId}": the url contains the unsupported placeholder ${leftover[0]}, it will be sent as is.`,
        );
      }
    }
  }
}

function urlPathExtension(url: string): string | undefined {
  const path = url.split(/[?#]/)[0] ?? "";
  const lastSegment = path.substring(path.lastIndexOf("/") + 1);
  const dot = lastSegment.lastIndexOf(".");
  return dot === -1 ? undefined : lastSegment.substring(dot + 1);
}

// --- small validation helpers ---

function asObject(v: unknown, ctx: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ConfigError(`${ctx}: must be an object`);
  return v as Record<string, unknown>;
}

function requireString(
  o: Record<string, unknown>,
  key: string,
  ctx: string,
): string {
  const v = o[key];
  if (typeof v !== "string" || v.length === 0)
    throw new ConfigError(`${ctx}: "${key}" must be a non-empty string`);
  return v;
}

function optionalString(
  o: Record<string, unknown>,
  key: string,
  ctx: string,
): string | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string")
    throw new ConfigError(`${ctx}: "${key}" must be a string`);
  return v;
}

function optionalBoolean(
  o: Record<string, unknown>,
  key: string,
  ctx: string,
): boolean | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean")
    throw new ConfigError(`${ctx}: "${key}" must be true or false`);
  return v;
}

function requireInt(
  o: Record<string, unknown>,
  key: string,
  ctx: string,
  min: number,
  max: number,
): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new ConfigError(
      `${ctx}: "${key}" must be an integer between ${min} and ${max}`,
    );
  }
  return v;
}
