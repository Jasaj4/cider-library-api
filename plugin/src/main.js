/**
 * Cider Library API — Cider plugin.
 *
 * Connects OUT (renderer cannot listen) to a local broker at
 * ws://127.0.0.1:10800/plugin and executes Apple Music library/playlist/search
 * operations on request, using pluginkit's authenticated `v3()` fetch.
 * Tokens never leave the renderer: v3() attaches Cider's TokenManager-managed
 * developer token + music-user-token internally and auto-refreshes them.
 *
 * Every endpoint shape below was extracted from Cider's own store
 * implementation (spa/assets/ws-*.js / smart-playlist-store-*.js), not from
 * public API docs:
 *   list    GET    /v1/me/library/playlists?limit&offset
 *   get     GET    /v1/me/library/playlists/{id}
 *   create  POST   /v1/me/library/playlists        {attributes:{name,description},relationships:{tracks:{data}}}
 *   update  PATCH  /v1/me/library/playlists/{id}   {attributes:{name?,description?}}
 *   delete  DELETE /v1/me/library/playlists/{id}
 *   parent  PUT    /v1/me/library/{playlists|playlist-folders}/{id}/parent
 *                                                   {data:[{id,type:"library-playlist-folders"}]}
 *   tracks  GET    /v1/me/library/playlists/{id}/tracks
 *   add     POST   /v1/me/library/playlists/{id}/tracks   {data:[{id,type}]}
 *   remove  DELETE /v1/me/library/playlists/{id}/tracks?ids[library-songs]=..&mode=all
 *   folder  POST/DELETE /v1/me/library/playlist-folders
 *   search  GET    /v1/catalog/{sf}/search | /search/suggestions | /v1/me/library/search
 */
import { definePluginContext, v3 } from "@ciderapp/pluginkit";
import PluginConfig from "./plugin.config.js";

const BRIDGE_URL =
  (typeof localStorage !== "undefined" && localStorage.getItem("cider-library-api.url")) ||
  "ws://127.0.0.1:10800/plugin";

const INIT_GUARD = "__jasaj4_cider_library_api_initialized__";

/* ── amp-api helpers ─────────────────────────────────────────────────────── */

/**
 * v3() return shape differs between pluginkit builds: sometimes the Apple
 * body itself, sometimes an axios-like {data: <appleBody>} wrapper.
 * Normalize to the Apple body.
 */
function appleBody(r) {
  if (r == null || typeof r !== "object") return r;
  if (Array.isArray(r.data) || r.results || r.errors || r.meta) return r;
  if (r.data && typeof r.data === "object") return r.data;
  return r;
}

function throwIfError(body, context) {
  if (body && Array.isArray(body.errors) && body.errors.length) {
    const e = body.errors[0];
    const err = new Error(`${context}: ${e.title || e.code || "amp-api error"}${e.detail ? ` — ${e.detail}` : ""}`);
    err.status = Number(e.status) || undefined;
    err.detail = body.errors;
    throw err;
  }
  return body;
}

async function amGet(path, params = {}, context = path) {
  // Arrays (e.g. types) become comma-separated strings.
  const q = {};
  for (const [k, val] of Object.entries(params)) {
    if (val === undefined || val === null) continue;
    q[k] = Array.isArray(val) ? val.join(",") : val;
  }
  const r = await v3(path, q);
  return throwIfError(appleBody(r), context);
}

async function amWrite(path, method, body, context = path) {
  const fetchOptions = { method };
  if (body !== undefined) fetchOptions.body = JSON.stringify(body);
  const r = await v3(path, {}, { fetchOptions });
  return throwIfError(appleBody(r), context);
}

/** Paginate a library GET endpoint to exhaustion (or cap). */
async function pageAll(path, params = {}, cap = 10000) {
  const out = [];
  const limit = Math.min(Number(params.limit) || 100, 100);
  let offset = Number(params.offset) || 0;
  for (;;) {
    const body = await amGet(path, { ...params, limit, offset });
    const page = Array.isArray(body?.data) ? body.data : [];
    out.push(...page);
    if (page.length < limit || out.length >= cap) return out;
    offset += limit;
  }
}

let cachedStorefront = null;
async function storefront() {
  if (cachedStorefront) return cachedStorefront;
  try {
    const body = await amGet("/v1/me/storefront", {}, "storefront");
    cachedStorefront = body?.data?.[0]?.id || null;
  } catch {
    /* fall through */
  }
  if (!cachedStorefront) {
    // Fallback: Cider keeps the storefront on its own store.
    cachedStorefront =
      window.CiderApp?.musicKitStore?.storefront?.value ||
      window.CiderApp?.musicKitStore?.storefront ||
      "us";
  }
  return cachedStorefront;
}

/* ── shaping helpers (token-lean output for AI agents) ───────────────────── */

function slimPlaylist(p) {
  const a = p.attributes || {};
  const out = {
    id: p.id,
    type: p.type,
    name: a.name,
    description: a.description?.standard ?? a.description ?? null,
    trackCount: a.trackCount ?? null,
    canEdit: a.canEdit ?? null,
    isPublic: a.isPublic ?? null,
    dateAdded: a.dateAdded ?? null,
    lastModifiedDate: a.lastModifiedDate ?? null,
  };
  const parent = p.relationships?.parent?.data?.[0]?.id;
  if (parent) out.parent = parent;
  return out;
}

function slimTrack(t) {
  const a = t.attributes || {};
  const pp = a.playParams || {};
  return {
    libraryId: t.id ?? pp.id ?? null,
    catalogId: pp.catalogId ?? pp.reportingId ?? null,
    type: t.type,
    name: a.name,
    artistName: a.artistName,
    albumName: a.albumName,
    durationInMillis: a.durationInMillis ?? null,
  };
}

function slimSong(s) {
  const a = s.attributes || {};
  return {
    id: s.id,
    type: s.type,
    name: a.name,
    artistName: a.artistName,
    albumName: a.albumName,
    durationInMillis: a.durationInMillis ?? null,
    releaseDate: a.releaseDate ?? null,
    url: a.url ?? null,
  };
}

/**
 * Normalize a track spec for POST bodies.
 * Accepts "123456", {id}, or {id,type}. Type inference:
 *   i.xxxx  → library-songs, numeric → songs (catalog).
 */
function normTrack(spec) {
  const t = typeof spec === "string" || typeof spec === "number" ? { id: spec } : { ...spec };
  t.id = String(t.id);
  if (!t.type) t.type = t.id.startsWith("i.") ? "library-songs" : "songs";
  return { id: t.id, type: t.type };
}

/* ── op handlers ─────────────────────────────────────────────────────────── */

const ops = {
  /* meta */
  async ping() {
    return { pong: true, plugin: PluginConfig.identifier, version: PluginConfig.version };
  },

  async "storefront.get"() {
    return { storefront: await storefront() };
  },

  /* playlists */
  async "playlist.list"({ all = true, limit = 100, offset = 0, raw = false, withParent = false } = {}) {
    const params = { limit, offset };
    if (withParent) params.include = "parent"; // adds .parent (folder id) to each item
    const items = all
      ? await pageAll("/v1/me/library/playlists", params)
      : (await amGet("/v1/me/library/playlists", params)).data || [];
    return { count: items.length, playlists: raw ? items : items.map(slimPlaylist) };
  },

  async "playlist.get"({ id, raw = false } = {}) {
    if (!id) throw new Error("playlist.get: id is required");
    const body = await amGet(`/v1/me/library/playlists/${id}`, {}, "playlist.get");
    const p = body?.data?.[0];
    if (!p) throw new Error(`playlist.get: not found: ${id}`);
    return { playlist: raw ? p : slimPlaylist(p) };
  },

  /**
   * Sidebar tree view: children of a folder (default: root).
   * Hybrid read — Apple's per-folder /children endpoint lags badly (minutes)
   * after moves, so:
   *   - folders   come from /children  (only source that lists folders)
   *   - playlists come from the full playlist list with include=parent,
   *     which reflects setParent within ~2s.
   */
  async "playlist.children"({ id = "p.playlistsroot", raw = false } = {}) {
    const [childItems, allPlaylists] = await Promise.all([
      pageAll(`/v1/me/library/playlist-folders/${id}/children`, {}).catch(() => []),
      pageAll("/v1/me/library/playlists", { include: "parent" }),
    ]);
    const folders = childItems.filter((x) => x.type === "library-playlist-folders");
    const playlists = allPlaylists.filter(
      (x) => x.relationships?.parent?.data?.[0]?.id === id
    );
    const items = [...folders, ...playlists];
    return { count: items.length, items: raw ? items : items.map(slimPlaylist) };
  },

  async "playlist.create"({ name, description, tracks, parent } = {}) {
    if (!name) throw new Error("playlist.create: name is required");
    const body = { attributes: { name } };
    if (description) body.attributes.description = description;
    if (Array.isArray(tracks) && tracks.length) {
      body.relationships = { tracks: { data: tracks.map(normTrack) } };
    }
    const res = await amWrite("/v1/me/library/playlists", "POST", body, "playlist.create");
    const created = res?.data?.[0];
    if (parent && created?.id) {
      await ops["playlist.setParent"]({ id: created.id, parent });
    }
    return { playlist: created ? slimPlaylist(created) : null, raw: created ?? res };
  },

  async "playlist.update"({ id, name, description } = {}) {
    if (!id) throw new Error("playlist.update: id is required");
    const attributes = {};
    if (name !== undefined) attributes.name = name;
    if (description !== undefined) attributes.description = description;
    if (!Object.keys(attributes).length) throw new Error("playlist.update: provide name and/or description");
    await amWrite(`/v1/me/library/playlists/${id}`, "PATCH", { attributes }, "playlist.update");
    return { updated: true, id, attributes };
  },

  async "playlist.delete"({ id } = {}) {
    if (!id) throw new Error("playlist.delete: id is required");
    await amWrite(`/v1/me/library/playlists/${id}`, "DELETE", undefined, "playlist.delete");
    return { deleted: true, id };
  },

  /** Move a playlist (or folder) into a folder. parent "p.playlistsroot" = top level. */
  async "playlist.setParent"({ id, parent = "p.playlistsroot", type = "playlists" } = {}) {
    if (!id) throw new Error("playlist.setParent: id is required");
    const kind = type.replace("library-", ""); // playlists | playlist-folders
    await amWrite(
      `/v1/me/library/${kind}/${id}/parent`,
      "PUT",
      { data: [{ id: parent, type: "library-playlist-folders" }] },
      "playlist.setParent"
    );
    return { moved: true, id, parent };
  },

  /* tracks */
  async "tracks.list"({ playlistId, all = true, limit = 100, offset = 0, raw = false } = {}) {
    if (!playlistId) throw new Error("tracks.list: playlistId is required");
    let items;
    try {
      items = all
        ? await pageAll(`/v1/me/library/playlists/${playlistId}/tracks`, { limit, offset })
        : (await amGet(`/v1/me/library/playlists/${playlistId}/tracks`, { limit, offset })).data || [];
    } catch (e) {
      // Apple returns 404 for playlists that exist but have zero tracks.
      if (e.status === 404) items = [];
      else throw e;
    }
    return { count: items.length, tracks: raw ? items : items.map(slimTrack) };
  },

  async "tracks.add"({ playlistId, tracks } = {}) {
    if (!playlistId) throw new Error("tracks.add: playlistId is required");
    if (!Array.isArray(tracks) || !tracks.length) throw new Error("tracks.add: tracks[] is required");
    const data = tracks.map(normTrack);
    await amWrite(`/v1/me/library/playlists/${playlistId}/tracks`, "POST", { data }, "tracks.add");
    return { added: data.length, tracks: data };
  },

  /**
   * Remove tracks. Accepts catalog ids or library ids; resolves via the
   * playlist's current contents (removal requires library-song ids).
   */
  async "tracks.remove"({ playlistId, ids } = {}) {
    if (!playlistId) throw new Error("tracks.remove: playlistId is required");
    if (!Array.isArray(ids) || !ids.length) throw new Error("tracks.remove: ids[] is required");
    const want = new Set(ids.map(String));
    const current = await pageAll(`/v1/me/library/playlists/${playlistId}/tracks`, {});
    const libIds = [];
    const matched = new Set();
    for (const t of current) {
      const s = slimTrack(t);
      const hit = [s.libraryId, s.catalogId].find((x) => x && want.has(String(x)));
      if (hit && s.libraryId) {
        libIds.push(s.libraryId);
        matched.add(String(hit));
      }
    }
    const notFound = [...want].filter((x) => !matched.has(x));
    if (libIds.length) {
      const q = encodeURIComponent(libIds.join(","));
      await amWrite(
        `/v1/me/library/playlists/${playlistId}/tracks?ids[library-songs]=${q}&mode=all`,
        "DELETE",
        undefined,
        "tracks.remove"
      );
    }
    return { removed: libIds.length, libraryIds: libIds, notFound };
  },

  /* folders */
  async "folder.create"({ name, parent } = {}) {
    if (!name) throw new Error("folder.create: name is required");
    const res = await amWrite(
      "/v1/me/library/playlist-folders",
      "POST",
      { attributes: { name } },
      "folder.create"
    );
    const created = res?.data?.[0];
    if (parent && created?.id) {
      await ops["playlist.setParent"]({ id: created.id, parent, type: "playlist-folders" });
    }
    return { folder: created ? slimPlaylist(created) : null, raw: created ?? res };
  },

  async "folder.delete"({ id } = {}) {
    if (!id) throw new Error("folder.delete: id is required");
    await amWrite(`/v1/me/library/playlist-folders/${id}`, "DELETE", undefined, "folder.delete");
    return { deleted: true, id };
  },

  /* library views */
  async "library.songs"({ all = false, limit = 100, offset = 0, raw = false } = {}) {
    const items = all
      ? await pageAll("/v1/me/library/songs", { limit, offset }, 50000)
      : (await amGet("/v1/me/library/songs", { limit, offset })).data || [];
    return { count: items.length, songs: raw ? items : items.map(slimTrack) };
  },

  async "library.albums"({ all = false, limit = 100, offset = 0, raw = false } = {}) {
    const items = all
      ? await pageAll("/v1/me/library/albums", { limit, offset }, 50000)
      : (await amGet("/v1/me/library/albums", { limit, offset })).data || [];
    return {
      count: items.length,
      albums: raw
        ? items
        : items.map((x) => ({
            id: x.id,
            name: x.attributes?.name,
            artistName: x.attributes?.artistName,
            trackCount: x.attributes?.trackCount ?? null,
          })),
    };
  },

  async "library.artists"({ all = false, limit = 100, offset = 0, raw = false } = {}) {
    const items = all
      ? await pageAll("/v1/me/library/artists", { limit, offset }, 50000)
      : (await amGet("/v1/me/library/artists", { limit, offset })).data || [];
    return {
      count: items.length,
      artists: raw ? items : items.map((x) => ({ id: x.id, name: x.attributes?.name })),
    };
  },

  /* search */
  async "search.catalog"({ term, types = ["songs"], limit = 10, offset = 0, l, raw = false } = {}) {
    if (!term) throw new Error("search.catalog: term is required");
    const sf = await storefront();
    const params = { term, types, limit, offset };
    if (l) params.l = l;
    const body = await amGet(`/v1/catalog/${sf}/search`, params, "search.catalog");
    const results = body?.results || {};
    if (raw) return { storefront: sf, results };
    const out = {};
    for (const [kind, group] of Object.entries(results)) {
      const data = group?.data || [];
      out[kind] = data.map((item) =>
        item.type === "songs" || item.type === "music-videos"
          ? slimSong(item)
          : {
              id: item.id,
              type: item.type,
              name: item.attributes?.name,
              artistName: item.attributes?.artistName ?? item.attributes?.curatorName ?? null,
            }
      );
    }
    return { storefront: sf, results: out };
  },

  async "search.suggest"({ term, kinds = ["terms"], types = ["songs"], limit = 10 } = {}) {
    if (!term) throw new Error("search.suggest: term is required");
    const sf = await storefront();
    const body = await amGet(
      `/v1/catalog/${sf}/search/suggestions`,
      { term, kinds, types, limit },
      "search.suggest"
    );
    return { storefront: sf, results: body?.results || {} };
  },

  async "search.library"({ term, types = ["library-songs"], limit = 10, offset = 0, raw = false } = {}) {
    if (!term) throw new Error("search.library: term is required");
    const body = await amGet("/v1/me/library/search", { term, types, limit, offset }, "search.library");
    const results = body?.results || {};
    if (raw) return { results };
    const out = {};
    for (const [kind, group] of Object.entries(results)) {
      out[kind] = (group?.data || []).map(slimTrack);
    }
    return { results: out };
  },

  /* read-only escape hatch: any amp-api GET, authenticated */
  async "amapi.get"({ path, params = {} } = {}) {
    if (!path || typeof path !== "string" || !path.startsWith("/v1/")) {
      throw new Error("amapi.get: path must start with /v1/");
    }
    return await amGet(path, params, "amapi.get");
  },
};

/* ── WS bridge client ────────────────────────────────────────────────────── */

let ws = null;
let retryMs = 1000;
let closedByUs = false;

function send(obj) {
  try {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  } catch (e) {
    console.warn("[CiderLibraryAPI] send failed", e);
  }
}

async function handleMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (!msg || msg.type !== "rpc" || !msg.id) return;
  const { id, op, args } = msg;
  try {
    const fn = ops[op];
    if (!fn) {
      const err = new Error(`unknown op: ${op}`);
      err.code = "UNKNOWN_OP";
      throw err;
    }
    const result = await fn(args || {});
    send({ type: "result", id, ok: true, result });
  } catch (e) {
    send({
      type: "result",
      id,
      ok: false,
      error: {
        message: String(e?.message || e),
        code: e?.code,
        status: e?.status,
        detail: e?.detail,
      },
    });
  }
}

function connect() {
  if (closedByUs) return;
  try {
    ws = new WebSocket(BRIDGE_URL);
  } catch (e) {
    console.warn("[CiderLibraryAPI] WebSocket ctor failed", e);
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    retryMs = 1000;
    console.log("[CiderLibraryAPI] connected to broker", BRIDGE_URL);
    send({
      type: "hello",
      role: "plugin",
      identifier: PluginConfig.identifier,
      version: PluginConfig.version,
      ops: Object.keys(ops),
    });
  };
  ws.onmessage = (ev) => handleMessage(ev.data);
  ws.onclose = () => scheduleReconnect();
  ws.onerror = () => {
    try {
      ws.close();
    } catch {
      /* noop */
    }
  };
}

function scheduleReconnect() {
  if (closedByUs) return;
  setTimeout(connect, retryMs);
  retryMs = Math.min(Math.round(retryMs * 1.7), 15000);
}

/* ── plugin context ──────────────────────────────────────────────────────── */

const { plugin } = definePluginContext({
  ...PluginConfig,
  CustomElements: {},
  setup() {
    if (window[INIT_GUARD]) {
      console.warn("[CiderLibraryAPI] already initialized — skipping duplicate setup()");
      return;
    }
    window[INIT_GUARD] = true;
    console.log(`[CiderLibraryAPI] v${PluginConfig.version} loading; broker = ${BRIDGE_URL}`);
    connect();
    // Debug handle for the devtools console.
    window.__ciderLibraryAPI = { ops: Object.keys(ops), call: (op, args) => ops[op](args || {}) };
  },
});

export default plugin;
