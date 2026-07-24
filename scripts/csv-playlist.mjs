/**
 * Build an Apple Music playlist from a CSV of (title, artist) rows via the
 * Cider Library API.
 *
 * Usage:
 *   node scripts/csv-playlist.mjs <csv-path> <playlist-name> [description]
 *
 * CSV format: header row then `title,artist` (the artist cell may contain
 * commas — everything after the first comma is treated as the artist).
 */
import { readFileSync } from "node:fs";

const BASE = process.env.BRIDGE_URL || "http://127.0.0.1:10800";
const [csvPath, playlistName, description = ""] = process.argv.slice(2);
if (!csvPath || !playlistName) {
  console.error("usage: node csv-playlist.mjs <csv-path> <playlist-name> [description]");
  process.exit(2);
}

async function rpc(op, args = {}) {
  const r = await fetch(`${BASE}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op, args }),
  });
  const body = await r.json();
  if (!body.ok) throw new Error(`${op}: ${body.error?.message}`);
  return body.result;
}

/* ── parse CSV ───────────────────────────────────────────────────────────── */

const rows = readFileSync(csvPath, "utf8")
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter(Boolean)
  .slice(1) // header
  .map((line) => {
    const i = line.indexOf(",");
    return { title: line.slice(0, i).trim(), artist: line.slice(i + 1).trim() };
  });

console.log(`${rows.length} rows from ${csvPath}\n`);

/* ── matching helpers ────────────────────────────────────────────────────── */

const norm = (s) =>
  (s || "")
    .toLowerCase()
    .replace(/[\s　]+/g, "")
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) // full→half width
    .normalize("NFKC");

/** Base artist name with CV/feat decorations stripped, e.g. "大沢瑠璃乃(CV:菅叶和)" → "大沢瑠璃乃" */
const artistBase = (s) => norm((s || "").split(/[（(\[]/)[0]);

function scoreCandidate(row, song) {
  const t = norm(row.title);
  const st = norm(song.name);
  const a = artistBase(row.artist);
  const sa = norm(song.artistName);
  let score = 0;
  if (st === t) score += 100;
  else if (st.startsWith(t) || t.startsWith(st)) score += 60;
  else if (st.includes(t) || t.includes(st)) score += 40;
  if (a && (sa.includes(a) || a.includes(sa))) score += 50;
  if (/tvsize|tvサイズ/.test(st) && !/tvsize|tvサイズ/.test(t)) score -= 30;
  if (/instrumental|カラオケ|off vocal/.test(st) && !/instrumental|カラオケ/.test(t)) score -= 40;
  return score;
}

async function findSong(row) {
  const tries = [
    `${row.title} ${artistBase(row.artist) || row.artist}`,
    row.title,
  ];
  let best = null;
  for (const term of tries) {
    const r = await rpc("search.catalog", { term, types: ["songs"], limit: 8 });
    const songs = r.results?.songs || [];
    for (const s of songs) {
      const score = scoreCandidate(row, s);
      if (!best || score > best.score) best = { song: s, score, term };
    }
    // A confident hit (exact title + artist) — stop early.
    if (best && best.score >= 150) break;
  }
  return best;
}

/* ── resolve all rows ────────────────────────────────────────────────────── */

const resolved = [];
const misses = [];
const dubious = [];

for (const [i, row] of rows.entries()) {
  const best = await findSong(row);
  if (!best || best.score < 40) {
    misses.push(row);
    console.log(`  ✗ [${i + 1}] ${row.title} — ${row.artist}  (no match)`);
    continue;
  }
  resolved.push({ rank: i + 1, row, ...best });
  const flag = best.score < 100 ? " ⚠️ low-confidence" : "";
  if (best.score < 100) dubious.push({ row, best });
  console.log(
    `  ✓ [${i + 1}] ${row.title} — ${row.artist}\n        → ${best.song.name} — ${best.song.artistName} (${best.song.id}, score ${best.score})${flag}`
  );
}

console.log(`\nresolved ${resolved.length}/${rows.length}` + (misses.length ? `, missed ${misses.length}` : ""));

if (!resolved.length) {
  console.error("nothing to add — aborting");
  process.exit(1);
}

/* ── create playlist (tracks in rank order, one POST) ────────────────────── */

const created = await rpc("playlist.create", {
  name: playlistName,
  description,
  tracks: resolved.map((r) => String(r.song.id)),
});
console.log(`\ncreated playlist: ${created.playlist.id}  "${created.playlist.name}"`);

/* verify */
const check = await rpc("tracks.list", { playlistId: created.playlist.id });
console.log(`verified: ${check.count} tracks in playlist`);
check.tracks.forEach((t, i) => console.log(`  ${String(i + 1).padStart(2)}. ${t.name} — ${t.artistName}`));

if (misses.length) {
  console.log(`\nNOT FOUND (${misses.length}):`);
  misses.forEach((m) => console.log(`  - ${m.title} — ${m.artist}`));
}
if (dubious.length) {
  console.log(`\nLOW CONFIDENCE (${dubious.length}) — verify manually:`);
  dubious.forEach((d) => console.log(`  - ${d.row.title} — ${d.row.artist} → ${d.best.song.name} — ${d.best.song.artistName}`));
}
