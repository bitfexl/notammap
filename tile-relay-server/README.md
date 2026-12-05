# tile-relay-server

Relays map tiles from one or more upstream mirrors per tileset. The relay itself caches nothing; it is
meant to sit behind a caching layer (CDN or reverse proxy cache), which it steers with `Cache-Control`.

Open `http://localhost:8080/` for a demo page that shows everything the server does (see [Frontend](#frontend)).

- Upstream response headers are **never** passed on. A tile response only has `Cache-Control`,
  `Content-Type` (derived from the tileset's `fileExtension`) and, if configured, `Access-Control-Allow-Origin`.
  Bun adds `Content-Length` and `Date` itself.
- Error responses keep the upstream status code but have an **empty body**, so nothing from an upstream
  error page can leak.
- Config fields starting with `_` (`_mirrors`, `_tryMirrors`) are private. They never reach a client
  and never appear in logs. Mirror URLs (which may contain an `?apiKey=...`) and mirror headers are
  never logged. Statistics and logs only use the `mirrorId`.

## Running

```bash
bun install
bun run src/index.ts serve -c tileconfig.json
```

| Option                             | Default           | Description                                                   |
| ---------------------------------- | ----------------- | ------------------------------------------------------------- |
| `-c, --config <file>`              | `tileconfig.json` | Path to the tile config.                                      |
| `-p, --port <port>`                | `8080`            | Port to listen on.                                            |
| `--host <host>`                    | `0.0.0.0`         | Address to listen on.                                         |
| `-s, --stats-interval <minutes>`   | `15`              | How often the statistics are logged as JSON. `0` disables it. |
| `-t, --upstream-timeout <seconds>` | `10`              | Timeout for a single upstream request, including the body.    |
| `--no-frontend`                    |                   | Don't serve the demo page at `/`.                             |

Type check: `bun check`. Format: `bun fmt`.

## Config

```jsonc
{
    "version": "1.0.0",
    // optional: sent as Access-Control-Allow-Origin on every response; header omitted if not set
    "accessControlAllowOrigin": "*",
    "tilesets": [
        {
            // used in tile URLs; change it to invalidate all downstream caches for this tileset
            "id": "osm_261205",
            // stable id for clients, stays the same when "id" or "name" change; must be unique
            "nameId": "osm",
            "name": "OpenStreetMap",
            "description": "The standard OpenStreetMap tiles.", // optional
            "attribution": "© OpenStreetMap contributors", // optional, passed to clients
            "attributionUrl": "https://www.openstreetmap.org/copyright", // optional, passed to clients
            "minZoom": 0,
            "maxZoom": 19, // 0..30
            "cacheTimeS": 86400, // max-age for successful (200) tiles
            "cacheTimeSError": 60, // max-age for everything else
            "fileExtension": "png", // clients must request tile.png
            // optional, default "raster": raster | vector | raster-dem-terrarium | raster-dem-mapbox
            "tileType": "raster",
            "tileSize": 256, // optional, default 256 (pixels)
            // optional, default false: drawn on top of a base layer (transparent background), e.g. airspaces
            "isOverlay": false,
            "_tryMirrors": 2, // optional, default 1: how many different mirrors to try per request
            "_mirrors": [
                {
                    "mirrorId": "osm-tile", // shown in logs and statistics
                    // {z}, {x} and {y} are replaced; may contain secrets such as ?apiKey=...
                    "url": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
                    "headers": { "User-Agent": "..." }, // optional, sent upstream
                },
            ],
        },
    ],
}
```

All public fields (no `_` prefix) are passed to clients through `/tilesets`. `tileType` and `tileSize`
tell a client how to display the tiles; in MapLibre terms, `raster-dem-terrarium` is a `raster-dem` source
with `encoding: "terrarium"`. `isOverlay: true` marks raster tiles that are meant to be shown on top of a base
layer instead of on their own.

The config is validated at startup; an invalid config stops the server with an error. Warnings are logged for:

- a mirror URL whose file extension doesn't match the tileset's `fileExtension` (or has none),
- an unknown `fileExtension` (served as `application/octet-stream`). Known extensions:
  `png`, `jpg`, `jpeg`, `webp`, `avif`, `gif`, `jxl`, `bmp`, `tif`, `tiff`, `svg` (raster),
  `pbf`, `mvt` (vector), `terrain` (quantized mesh), `json`, `geojson`, `topojson`,
- `_tryMirrors` larger than the number of mirrors,
- `cacheTimeSError` longer than `cacheTimeS`,
- unsupported placeholders in a mirror URL (e.g. `{s}`).

## Endpoints

### `GET /tilesets`

The public info of all tilesets, built from a fixed list of fields:

```json
[
    {
        "id": "osm_261205",
        "nameId": "osm",
        "name": "OpenStreetMap",
        "description": "The standard OpenStreetMap tiles.",
        "attribution": "© OpenStreetMap contributors",
        "attributionUrl": "https://www.openstreetmap.org/copyright",
        "minZoom": 0,
        "maxZoom": 19,
        "fileExtension": "png",
        "tileType": "raster",
        "tileSize": 256,
        "isOverlay": false
    }
]
```

`attribution` and `attributionUrl` are `null` if they aren't configured. Clients should key settings and selections by `nameId`
and build tile URLs with `id`.

### `GET /tile/{id}/{z}/{x}/{y}/tile.{fileExtension}`

Returns one tile. Requests are checked before anything is sent upstream:

| Check                                              | Response                         |
| -------------------------------------------------- | -------------------------------- |
| unknown tileset id                                 | `404`, `max-age=60`              |
| file name isn't `tile.{fileExtension}`             | `404`, `max-age=cacheTimeSError` |
| `z`, `x` or `y` isn't a plain non-negative integer | `400`, `max-age=cacheTimeSError` |
| `z` outside `minZoom..maxZoom`, or `x`/`y` ≥ 2^z   | `404`, `max-age=cacheTimeSError` |

Responses from upstream:

- **200**: the tile, `Cache-Control: public, max-age=cacheTimeS, immutable`.
- **Any other status**: the same status, empty body, `Cache-Control: public, max-age=cacheTimeSError`.
  If no HTTP response was received, the relay answers `504` (timeout) or `502` (network error).
- **503**: every mirror is paused (see below), or the client disconnected.

`HEAD` works like `GET`. `OPTIONS` answers CORS preflights. Other methods get `405`.

### `GET /statistics`

Statistics as JSON (`Cache-Control: no-store`):

- `mirrorState`: per tileset and mirror: `state` (`active` / `paused` / `probing`), `pausedUntil`,
  `pauseCount`, `inflight`, `consecutiveFailures`, `recentFailureRate`, `latencyMsEwma`.
- `currentInterval`: counters since the last statistics log line.
- `sinceStart`: counters since startup.

Counters per tileset: `requests` (valid tile requests), `responses` (status codes sent to clients),
`rejected` (by reason: `wrongFileName`, `malformedCoordinates`, `zoomOutOfRange`, `tileOutOfRange`),
`retries`, `noMirrorAvailable`, `clientAborted`, `bytesServed`. Per mirror: `attempts`, `responses`
(upstream status codes), `errors` (`timeout`, `network:<code>`), `clientAborted`, `bytes`, `latencyMsAvg`.
Globally: `unknownTileset`, `unknownRoute`, `methodNotAllowed`.

The same data (the interval that just ended, plus `mirrorState`) is logged every `--stats-interval` minutes.

## Mirror selection, retries and pausing

**Selection.** Each request picks a mirror at random, weighted by
`1 / ((inflight + 1) · latency · (1 + 9 · failureRate²))`. Load spreads over all mirrors, and fast, idle
and reliable mirrors get more of it. Latencies below 40 ms count as equal. New mirrors start at that
optimistic value, so they get traffic right away.

**Retries.** `_tryMirrors` is the total number of _different_ mirrors tried for one request (1 = no retry).
Statuses split into two groups:

| Upstream result                                             | Retried at next mirror | Counts against mirror health |
| ----------------------------------------------------------- | ---------------------- | ---------------------------- |
| 200                                                         | –                      | no                           |
| other 2xx (e.g. 204), 400, 404, 410: the tile doesn't exist | no                     | no                           |
| 5xx, 429, 401/403, other 3xx/4xx, timeout, network error    | yes                    | yes                          |

**Pausing.** A mirror is paused when 5 failures happen in a row, when at least half of its last 20
attempts (minimum 10) failed, or when it sends `429`/`503` with `Retry-After`. The pause lasts 15 s and
doubles with each pause in a row, up to 10 minutes; a `Retry-After` value is respected up to the same cap.
When the pause ends, a single probe request is let through. If it succeeds the mirror is active again,
if not it is paused again for longer. If every mirror of a tileset is paused, requests get `503` with
`cacheTimeSError`.

**Frequent status code warning.** For each mirror, every result other than 200 (any status code,
`timeout`, `network:*`) is counted over a sliding window of about 10 minutes. A warning is logged once a code
has occurred at least 10 times **and** makes up at least 1% of that mirror's responses in the window.
The same mirror and code is logged at most once every 5 minutes. The thresholds are low on purpose: with
little traffic, 10 errors in 10 minutes is already worth a line.

## Frontend

`GET /` serves [public/index.html](public/index.html), a single page that uses MapLibre GL JS 6 from the
unpkg CDN. It only uses the public endpoints:

- **Map:** pick any raster tileset as base layer or as a semi-transparent overlay. Elevation tilesets
  (e.g. Mapterhorn) can be shown as 3D terrain and/or hillshading. Globe projection and MapLibre's tile
  boundaries can be switched on.
- **Tilesets:** everything `/tilesets` returns, the tile URL template and attribution.
- **Tile inspector:** click the map (or enter z/x/y) to fetch a tile past the browser cache. Shows status,
  time, all response headers and a preview, and outlines the tile on the map. The buttons send requests the
  relay rejects (zoom out of range, x ≥ 2^z, wrong extension, malformed coordinates, unknown tileset).
- **Map tile requests:** a live list of the tiles the map loads, with network time and whether they came
  from the browser cache (Resource Timing API).
- **Statistics:** `/statistics`, refreshed every 5 s, per tileset and per mirror with mirror state, since
  start or for the current log interval.

The page loads from a CDN and needs WebGL2. Turn it off with `--no-frontend` if it isn't wanted.

## Included tilesets

[tileconfig.json](tileconfig.json) comes with these freely usable sources. Check each provider's usage
policy before production use; most are run by volunteers and ask for moderate traffic, a meaningful
`User-Agent` and visible attribution.

| nameId             | Source                                                 | Mirrors | Policy / license                                                                     |
| ------------------ | ------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------ |
| `osm`              | OpenStreetMap standard tiles                           | 1       | [Tile usage policy](https://operations.osmfoundation.org/policies/tiles/), ODbL data |
| `opentopomap`      | OpenTopoMap                                            | 3 (a–c) | [About / terms](https://opentopomap.org/about), CC-BY-SA                             |
| `osm-hot`          | Humanitarian OSM style, hosted by OpenStreetMap France | 2 (a–b) | [OSM France tiles](https://www.openstreetmap.fr/fonds-de-carte/)                     |
| `cyclosm`          | CyclOSM, hosted by OpenStreetMap France                | 3 (a–c) | [CyclOSM](https://www.cyclosm.org)                                                   |
| `s2cloudless-2016` | Sentinel-2 cloudless 2016 satellite mosaic by EOX      | 1       | [s2maps.eu](https://s2maps.eu), CC BY 4.0 (later years are CC BY-NC-SA)              |
| `mapterhorn`       | Mapterhorn global terrain (Terrarium, 512 px)          | 1       | [Attribution](https://mapterhorn.com/attribution)                                    |

The OSM tile policy requires an identifying `User-Agent`; the config sends
`notammap-tile-relay/1.0`. Mapterhorn serves tiles up to at
least z17; `maxZoom` is 14 to save bandwidth, MapLibre scales the terrain up beyond that.
