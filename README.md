# Cider Library API

Local HTTP control of Apple Music playlists, library, and catalog search, via Cider.
**No Apple Developer Program, no token exposure.** Built for AI agents / CLIs.

Supported: **Cider 4** (developed and tested against Cider 4; older versions are not supported).

```text
[agent / CLI] --HTTP--> [broker :10800] <--outbound WS-- [plugin (inside Cider's renderer)]
   POST /rpc {op,args}      relay only         executes amp-api via pluginkit v3()
                                               (tokens managed & refreshed inside Cider)
```

- The renderer cannot open a port, so the **plugin dials out** to the broker (with auto-reconnect)
- All playlist operations (including writes) use the exact endpoint shapes extracted from Cider's own store implementation
- Playback control is proxied by the broker to Cider's REST API (:10767)

## Setup

1. **Plugin** (first install or update)

   ```bash
   cd plugin && npm install && npm run build
   cp dist/plugin.js dist/plugin.yml \
     ~/Library/Application\ Support/sh.cider.genten/plugins/jasaj4.cider-library-api/
   ```

   Then **enable it inside Cider**: `...` menu → Settings → Extensions → Plugins → enable **Cider Library API**.
   Copying the files (or restarting Cider) is not enough — the plugin must be enabled once in that screen.
   For updates to an already-enabled plugin, restart Cider after copying.

2. **Broker**

   ```bash
   cd broker && npm install
   cp config.example.json config.json      # then set your apptoken in config.json
   npm start                               # 127.0.0.1:10800
   ```

   `config.json` (gitignored) holds the port and the Cider REST `apptoken`
   (issued in Cider under Settings → Connectivity → Manage External Application Access).

3. **Verify**

   ```bash
   curl -s localhost:10800/health   # plugin.connected: true → ready
   ```

## Usage

→ **[API.md](API.md)** — every op, args, return shapes, consistency caveats, error codes.
Machine-readable catalog: `GET /ops`.

```bash
# smoke test (29 checks against the live API; cleans up after itself)
node scripts/smoke.mjs

# bulk-create a playlist from CSV
node scripts/csv-playlist.mjs <csv> <playlist-name> [description]
```

## Layout

```text
plugin/    Cider plugin (vite + @ciderapp/pluginkit; no UI)
  src/main.js          all op handlers + WS client
broker/    local broker (Node + ws)
  broker.mjs           HTTP /rpc, /health, /ops, /cider/* proxy + WS /plugin
  ops-catalog.json     machine-readable op catalog (served at GET /ops)
  config.json          port + apptoken
scripts/   smoke.mjs / csv-playlist.mjs
```

## Design notes

- **Why a plugin?** Apple Music developer tokens are short-lived and rotate (Cider fetches them
  from its own token service, and the music-user-token is bound to Cider's team). Scraping tokens
  therefore breaks quickly. Calling `v3()` inside the plugin lets Cider's TokenManager handle
  expiry automatically, and tokens never leave Cider.
- **Why not ride Cider's own WebSocket?** Cider's socket.io only relays renderer → external
  events; it accepts no commands from external clients.
- **Eventual consistency:** Apple's collection reads lag writes by 1–3 s. See API.md.
- Track reordering is not supported (Cider itself doesn't implement it).
