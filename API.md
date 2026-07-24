# Cider Library API — API Reference

Control Apple Music playlists, library, and catalog search through **one local HTTP endpoint**.
An AI agent only needs this file (or `GET /ops`) to perform every operation.

```
Base URL : http://127.0.0.1:10800
RPC      : POST /rpc   {"op": "<name>", "args": {...}}
Health   : GET  /health
Catalog  : GET  /ops          (machine-readable version of this reference)
Playback : ANY  /cider/v1/*   (proxy to Cider REST; playback control lives there)
```

## Prerequisites

- **Cider 4** (the Apple Music client) is running, with the **Cider Library API plugin installed AND enabled**
  (enable it in Cider: `...` menu → Settings → Extensions → Plugins → Cider Library API).
  Installing the files alone is not enough, and restarting Cider does not enable it either — it must be switched on once in that screen.
- The **broker** is running: `node broker/broker.mjs` (or `npm start` inside `broker/`)
- No authentication or tokens are needed by the caller. The plugin uses Cider's internal
  Apple Music session; tokens never leave Cider and are refreshed automatically.

Check readiness with `GET /health` → `plugin.connected` must be `true`.

## RPC conventions

- Request: `POST /rpc` with `{"op": "playlist.create", "args": {"name": "..."}}`
- Response: `{"ok": true, "result": {...}}`, or `{"ok": false, "error": {"message", "code"?, "status"?}}` with HTTP 500
- **All ids are strings.**
  - Catalog song id: numeric string, e.g. `"6767580470"` (type `songs`) — works **even if the song is not in the library**
  - Library song id: `"i.XXXX"` (type `library-songs`)
  - Playlist / folder id: `"p.XXXX"`
- A track may be given as `"6767580470"` (bare string) or `{"id":"6767580470","type":"songs"}`.
  Type is inferred: `i.*` → `library-songs`, numeric → `songs`. Pass an explicit type for music videos etc.
- Ops that accept `raw: true` return unabridged amp-api objects instead of slim summaries.

### ⚠️ Consistency (important)

Apple's **collection reads** (`playlist.list`, `playlist.children`) are eventually consistent:
writes take **1–3 s** to appear there.
**Item reads** (`playlist.get`, `tracks.list`) reflect writes **immediately**.
Right after a write, either trust the write op's response, or poll the list for up to ~10 s.

---

## Ops

### Meta

| op | args | returns |
|---|---|---|
| `ping` | — | `{pong, plugin, version}` — liveness check of the in-Cider plugin |
| `storefront.get` | — | `{storefront}` e.g. `"jp"` (cached) |

### Playlists

| op | args | returns / notes |
|---|---|---|
| `playlist.list` | `all=true, limit=100, offset=0, raw=false, withParent=false` | `{count, playlists:[{id,type,name,description,trackCount,canEdit,isPublic,dateAdded,lastModifiedDate}]}`. With `withParent:true` each item gains `parent` (folder id) — **use this to build the whole tree in one call** |
| `playlist.get` | `id` (required), `raw` | `{playlist}` |
| `playlist.children` | `id="p.playlistsroot"`, `raw` | `{count, items}` — folders + playlists directly under a folder. Playlist membership is always fresh (include=parent based). **Moves of nested folders may lag** |
| `playlist.create` | `name` (required), `description?`, `tracks?`, `parent?` | `{playlist, raw}`. `tracks` are added in order in the same call (catalog ids fine). `parent` places it in a folder |
| `playlist.update` | `id` (required), `name?`, `description?` | `{updated, id, attributes}` — rename / edit description |
| `playlist.delete` | `id` (required) | `{deleted, id}` |
| `playlist.setParent` | `id` (required), `parent="p.playlistsroot"`, `type="playlists"` | `{moved, id, parent}`. To move a folder itself pass `type:"playlist-folders"`. Omit `parent` to move back to top level |

### Tracks (playlist contents)

| op | args | returns / notes |
|---|---|---|
| `tracks.list` | `playlistId` (required), `all=true, limit, offset, raw` | `{count, tracks:[{libraryId,catalogId,type,name,artistName,albumName,durationInMillis}]}`. Empty playlists return `count: 0` (Apple's 404 is absorbed) |
| `tracks.add` | `playlistId` (required), `tracks` (required) | `{added, tracks}` — appends. **Catalog songs not in the library can be added directly** |
| `tracks.remove` | `playlistId` (required), `ids` (required) | `{removed, libraryIds, notFound}`. **Accepts catalog OR library ids** (resolved automatically). Duplicate entries of the same song are all removed (`mode=all`) |

### Folders

| op | args | returns |
|---|---|---|
| `folder.create` | `name` (required), `parent?` | `{folder, raw}` |
| `folder.delete` | `id` (required) | `{deleted, id}` |

### Library views

| op | args | returns |
|---|---|---|
| `library.songs` | `all=false, limit=100, offset=0, raw` | `{count, songs}` (large — defaults to one page) |
| `library.albums` | same | `{count, albums:[{id,name,artistName,trackCount}]}` |
| `library.artists` | same | `{count, artists:[{id,name}]}` |

### Search

| op | args | returns / notes |
|---|---|---|
| `search.catalog` | `term` (required), `types=["songs"]`, `limit=10`, `offset=0`, `l?`, `raw` | `{storefront, results:{songs:[...], ...}}`. Searches the **entire catalog** (including songs not in the library). Returned ids feed straight into `tracks.add` / `playlist.create`. types: songs, albums, artists, playlists, music-videos |
| `search.suggest` | `term` (required), `kinds=["terms"]`, `types`, `limit` | `{storefront, results}` — suggestions / typeahead |
| `search.library` | `term` (required), `types=["library-songs"]`, `limit`, `offset`, `raw` | `{results}` — search within the user's library. types: library-songs, library-albums, library-artists, library-playlists |

### Generic (read-only)

| op | args | returns |
|---|---|---|
| `amapi.get` | `path` (required, must start with `/v1/`), `params?` | Raw amp-api response. Charts, recommendations, catalog lookups — any GET not covered above goes through here, with the user's auth |

---

## Playback (proxy)

Playback control is handled by Cider's own REST API. The broker injects the `apptoken` and proxies:

```
GET  /cider/v1/playback/now-playing        current track
POST /cider/v1/playback/playpause          toggle play/pause
POST /cider/v1/playback/play-item          {"type":"songs","id":"6767580470"}  play by id
POST /cider/v1/playback/play-later         append to queue
POST /cider/v1/playback/next | previous | stop
GET  /cider/v1/playback/queue              current queue
POST /cider/v1/playback/volume             {"volume": 0.5}
GET  /cider/v2/...                         (v2 REST works the same way)
```

## Typical flows

### Search a song by name and add it to a playlist

```bash
# 1. search (whole catalog)
curl -s localhost:10800/rpc -X POST -H 'content-type: application/json' \
  -d '{"op":"search.catalog","args":{"term":"204号室 なきごと","limit":5}}'
# → results.songs[0].id = "6767580470"

# 2. add (works even if not in the library)
curl -s localhost:10800/rpc -X POST -H 'content-type: application/json' \
  -d '{"op":"tracks.add","args":{"playlistId":"p.XXXX","tracks":["6767580470"]}}'
```

### Create a playlist with songs (one call)

```bash
curl -s localhost:10800/rpc -X POST -H 'content-type: application/json' \
  -d '{"op":"playlist.create","args":{"name":"My Mix","tracks":["6767580470","6775725207"]}}'
```

### Bulk from CSV

`node scripts/csv-playlist.mjs <csv> <playlist-name> [description]`
(column 1 = title, column 2 = artist; searches, scores matches, creates, verifies)

## Error codes

| code | meaning | what to do |
|---|---|---|
| `PLUGIN_NOT_CONNECTED` | Cider not running, or plugin not installed/enabled | Start Cider, make sure the plugin is enabled (Settings → Extensions → Plugins), wait a few seconds (auto-reconnect) |
| `RPC_TIMEOUT` | no response within 60 s | e.g. huge `all:true` fetch — split the request |
| `UNKNOWN_OP` | op name typo | check `GET /ops` |
| `PLUGIN_DISCONNECTED` | Cider quit mid-request | retry |
| (with `status`) | error propagated from amp-api | 404 = target missing; 401 = Cider's session expired (restart Cider) |
