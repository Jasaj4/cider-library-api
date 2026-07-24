/**
 * Cider Library API end-to-end smoke test.
 * Exercises every op against the live system. Creates clearly-named
 * throwaway artifacts (_libapi_smoke_*) and deletes them afterwards.
 *
 * Run: node scripts/smoke.mjs
 */
const BASE = process.env.BRIDGE_URL || "http://127.0.0.1:10800";
const STAMP = `smoke_${Math.random().toString(36).slice(2, 8)}`;
const PL_NAME = `_libapi_${STAMP}`;
const FOLDER_NAME = `_libapi_folder_${STAMP}`;

let pass = 0;
let fail = 0;
const failures = [];

async function rpc(op, args = {}) {
  const r = await fetch(`${BASE}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op, args }),
  });
  const body = await r.json();
  if (!body.ok) {
    const e = new Error(`${op}: ${body.error?.message || "unknown error"}`);
    e.rpcError = body.error;
    throw e;
  }
  return body.result;
}

async function step(name, fn) {
  try {
    const out = await fn();
    pass++;
    console.log(`  ✅ ${name}${out ? ` — ${out}` : ""}`);
    return true;
  } catch (e) {
    fail++;
    failures.push({ name, error: e.message });
    console.log(`  ❌ ${name} — ${e.message}`);
    return false;
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

/**
 * Library COLLECTION endpoints (playlist list / folder children) are
 * eventually consistent on Apple's side (~1-3s after writes). Item-level
 * reads (playlist.get, tracks.list) are immediate. Poll for up to 10s.
 */
async function retryUntil(fn, timeoutMs = 10000, everyMs = 1000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

const state = {}; // shared between steps

console.log(`== Cider Library API smoke test (${STAMP}) ==\n`);

/* 0. infra */
await step("health: plugin connected", async () => {
  const h = await (await fetch(`${BASE}/health`)).json();
  assert(h.ok && h.plugin?.connected, "plugin not connected");
  return `${h.plugin.hello.identifier}@${h.plugin.hello.version}, ${h.plugin.hello.ops.length} ops`;
});

await step("ping", async () => {
  const r = await rpc("ping");
  assert(r.pong === true, "no pong");
});

await step("storefront.get", async () => {
  const r = await rpc("storefront.get");
  assert(typeof r.storefront === "string" && r.storefront.length >= 2, "bad storefront");
  state.sf = r.storefront;
  return r.storefront;
});

/* 1. search */
await step("search.catalog (204号室 なきごと)", async () => {
  const r = await rpc("search.catalog", { term: "204号室 なきごと", types: ["songs"], limit: 5 });
  const songs = r.results?.songs || [];
  assert(songs.length > 0, "no results");
  state.songA = songs.find((s) => s.name === "204号室") || songs[0];
  return `${songs.length} hits; first: ${state.songA.name} — ${state.songA.artistName} (${state.songA.id})`;
});

await step("search.catalog second song (六ノ輪 Chevon)", async () => {
  const r = await rpc("search.catalog", { term: "六ノ輪 Chevon", types: ["songs"], limit: 5 });
  const songs = r.results?.songs || [];
  assert(songs.length > 0, "no results");
  state.songB = songs[0];
  return `${state.songB.name} — ${state.songB.artistName} (${state.songB.id})`;
});

await step("search.suggest", async () => {
  const r = await rpc("search.suggest", { term: "yoasobi", limit: 5 });
  assert(r.results && typeof r.results === "object", "no results object");
  const kinds = Object.keys(r.results);
  return `kinds: ${kinds.join(",") || "(empty)"}`;
});

await step("search.library", async () => {
  const r = await rpc("search.library", { term: "a", types: ["library-songs"], limit: 3 });
  assert(r.results && typeof r.results === "object", "no results object");
  return `groups: ${Object.keys(r.results).join(",") || "(none)"}`;
});

/* 2. library views */
await step("library.songs (page)", async () => {
  const r = await rpc("library.songs", { limit: 3 });
  assert(Array.isArray(r.songs), "songs not array");
  return `${r.count} returned`;
});

await step("library.albums (page)", async () => {
  const r = await rpc("library.albums", { limit: 3 });
  assert(Array.isArray(r.albums), "albums not array");
  return `${r.count} returned`;
});

await step("library.artists (page)", async () => {
  const r = await rpc("library.artists", { limit: 3 });
  assert(Array.isArray(r.artists), "artists not array");
  return `${r.count} returned`;
});

/* 3. playlist lifecycle */
await step("playlist.create (with 1 catalog track)", async () => {
  assert(state.songA, "songA missing (search failed)");
  const r = await rpc("playlist.create", {
    name: PL_NAME,
    description: "cider-library-api smoke test — safe to delete",
    tracks: [state.songA.id],
  });
  assert(r.playlist?.id?.startsWith("p."), "no playlist id");
  state.pl = r.playlist;
  return `${r.playlist.id}`;
});

await step("playlist.list contains it (eventual, ≤10s)", async () => {
  const hit = await retryUntil(async () => {
    const r = await rpc("playlist.list", {});
    return r.playlists.find((p) => p.id === state.pl.id) ? r.count : null;
  });
  assert(hit, "created playlist not in list within 10s");
  return `total ${hit}`;
});

await step("playlist.get", async () => {
  const r = await rpc("playlist.get", { id: state.pl.id });
  assert(r.playlist?.id === state.pl.id, "id mismatch");
  return `name: ${r.playlist.name}`;
});

await step("tracks.list shows the seeded track", async () => {
  const r = await rpc("tracks.list", { playlistId: state.pl.id });
  assert(r.count === 1, `expected 1 track, got ${r.count}`);
  state.seeded = r.tracks[0];
  assert(String(state.seeded.catalogId) === String(state.songA.id), "catalogId mismatch");
  return `${state.seeded.name} (lib=${state.seeded.libraryId}, cat=${state.seeded.catalogId})`;
});

await step("tracks.add (second catalog song, not in library)", async () => {
  const r = await rpc("tracks.add", { playlistId: state.pl.id, tracks: [state.songB.id] });
  assert(r.added === 1, "added != 1");
});

await step("tracks.list now 2", async () => {
  const r = await rpc("tracks.list", { playlistId: state.pl.id });
  assert(r.count === 2, `expected 2, got ${r.count}`);
  return r.tracks.map((t) => t.name).join(" / ");
});

await step("playlist.update (rename + description)", async () => {
  await rpc("playlist.update", {
    id: state.pl.id,
    name: `${PL_NAME}_renamed`,
    description: "renamed by smoke test",
  });
  const r = await rpc("playlist.get", { id: state.pl.id });
  assert(r.playlist.name === `${PL_NAME}_renamed`, `rename not applied: ${r.playlist.name}`);
  return r.playlist.name;
});

await step("tracks.remove (by catalog id)", async () => {
  const r = await rpc("tracks.remove", { playlistId: state.pl.id, ids: [String(state.songB.id)] });
  assert(r.removed === 1, `removed=${r.removed}, notFound=${JSON.stringify(r.notFound)}`);
});

await step("tracks.list back to 1", async () => {
  const r = await rpc("tracks.list", { playlistId: state.pl.id });
  assert(r.count === 1, `expected 1, got ${r.count}`);
  return r.tracks[0].name;
});

/* 4. folders */
await step("folder.create", async () => {
  const r = await rpc("folder.create", { name: FOLDER_NAME });
  assert(r.folder?.id, "no folder id");
  state.folder = r.folder;
  return r.folder.id;
});

await step("playlist.setParent (move playlist into folder)", async () => {
  await rpc("playlist.setParent", { id: state.pl.id, parent: state.folder.id });
});

await step("playlist.children(folder) shows the playlist (eventual, ≤10s)", async () => {
  const hit = await retryUntil(async () => {
    const r = await rpc("playlist.children", { id: state.folder.id });
    return r.items.find((x) => x.id === state.pl.id) ? r.count : null;
  });
  assert(hit, "playlist not under folder within 10s");
  return `${hit} item(s)`;
});

await step("playlist.children(root) lists top level", async () => {
  const r = await rpc("playlist.children", {});
  assert(r.count >= 1, "root children empty");
  return `${r.count} top-level items`;
});

/* 5. escape hatch + proxy */
await step("amapi.get /v1/me/storefront", async () => {
  const r = await rpc("amapi.get", { path: "/v1/me/storefront" });
  assert(r?.data?.[0]?.id, "no storefront data");
  return r.data[0].id;
});

await step("amapi.get rejects non-/v1 path", async () => {
  try {
    await rpc("amapi.get", { path: "https://evil.example/" });
    throw new Error("should have been rejected");
  } catch (e) {
    assert(/must start with \/v1\//.test(e.message), `unexpected error: ${e.message}`);
  }
});

await step("unknown op → clean error", async () => {
  try {
    await rpc("nope.nothing");
    throw new Error("should have failed");
  } catch (e) {
    assert(/unknown op/.test(e.message), `unexpected: ${e.message}`);
  }
});

await step("cider proxy: /cider/v1/playback/is-playing", async () => {
  const r = await (await fetch(`${BASE}/cider/v1/playback/is-playing`)).json();
  assert(r.status === "ok", "proxy failed");
  return `is_playing=${r.is_playing}`;
});

/* 6. cleanup */
await step("playlist.delete (gone from list, eventual ≤10s)", async () => {
  await rpc("playlist.delete", { id: state.pl.id });
  const gone = await retryUntil(async () => {
    const r = await rpc("playlist.list", {});
    return r.playlists.find((p) => p.id === state.pl.id) ? null : true;
  });
  assert(gone, "still present in list 10s after delete");
});

await step("folder.delete", async () => {
  await rpc("folder.delete", { id: state.folder.id });
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
if (failures.length) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f.name}: ${f.error}`);
  process.exit(1);
}
