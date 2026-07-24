/**
 * Cider Library API broker.
 *
 * The Cider renderer cannot open a listening port, so this tiny local server
 * is the meeting point:
 *
 *   [agent / CLI]  --HTTP-->  broker  <--outbound WS--  [Cider Library API plugin in Cider]
 *
 * Surface (all JSON, loopback only):
 *   GET  /health          liveness + plugin connection state
 *   GET  /ops             machine-readable op catalog (ops-catalog.json)
 *   POST /rpc             {op, args} → forwarded to the plugin → {ok, result}
 *   ANY  /cider/v1/*      proxy to Cider REST http://127.0.0.1:10767/api/v1/* (apptoken injected)
 *   ANY  /cider/v2/*      proxy to /api/v2/*
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
let config;
try {
  config = JSON.parse(readFileSync(join(here, "config.json"), "utf8"));
} catch {
  console.error(
    "broker/config.json not found. Copy config.example.json to config.json and set your Cider apptoken\n" +
      "(Cider: Settings → Connectivity → Manage External Application Access)."
  );
  process.exit(1);
}
const opsCatalog = JSON.parse(readFileSync(join(here, "ops-catalog.json"), "utf8"));

const PORT = Number(process.env.BRIDGE_PORT || config.port || 10800);
const HOST = config.host || "127.0.0.1";
const RPC_TIMEOUT = Number(config.rpcTimeoutMs || 60000);
const CIDER_BASE = config.cider?.baseUrl || "http://127.0.0.1:10767";
const APPTOKEN = process.env.CIDER_APPTOKEN || config.cider?.apptoken || "";

/* ── plugin connection state ─────────────────────────────────────────────── */

let plugin = null; // active WebSocket to the in-Cider plugin
let pluginHello = null; // last hello payload
const pending = new Map(); // id → {resolve, timer}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function failAllPending(reason) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, error: { message: reason, code: "PLUGIN_DISCONNECTED" } });
    pending.delete(id);
  }
}

function rpc(op, args) {
  return new Promise((resolve) => {
    if (!plugin || plugin.readyState !== plugin.OPEN) {
      resolve({
        ok: false,
        error: {
          message: "plugin not connected — is Cider running with the Cider Library API plugin enabled?",
          code: "PLUGIN_NOT_CONNECTED",
        },
      });
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: { message: `rpc timeout after ${RPC_TIMEOUT}ms`, code: "RPC_TIMEOUT" } });
    }, RPC_TIMEOUT);
    pending.set(id, { resolve, timer });
    plugin.send(JSON.stringify({ type: "rpc", id, op, args }));
  });
}

/* ── HTTP helpers ────────────────────────────────────────────────────────── */

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/* ── Cider REST proxy ────────────────────────────────────────────────────── */

async function proxyCider(req, res, version, rest) {
  const url = `${CIDER_BASE}/api/${version}/${rest}`;
  try {
    const body = ["GET", "HEAD"].includes(req.method) ? undefined : await readBody(req);
    const upstream = await fetch(url, {
      method: req.method,
      headers: {
        apptoken: APPTOKEN,
        "content-type": req.headers["content-type"] || "application/json",
      },
      body: body && body.length ? body : undefined,
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "access-control-allow-origin": "*",
    });
    res.end(text);
  } catch (e) {
    sendJSON(res, 502, { ok: false, error: { message: `cider proxy failed: ${e.message}`, code: "CIDER_PROXY" } });
  }
}

/* ── HTTP server ─────────────────────────────────────────────────────────── */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    sendJSON(res, 204, {});
    return;
  }

  if (path === "/health") {
    sendJSON(res, 200, {
      ok: true,
      plugin: {
        connected: !!(plugin && plugin.readyState === plugin.OPEN),
        hello: pluginHello,
      },
      pendingRpcs: pending.size,
      uptimeSec: Math.round(process.uptime()),
    });
    return;
  }

  if (path === "/ops" || path === "/") {
    sendJSON(res, 200, opsCatalog);
    return;
  }

  if (path === "/rpc" && req.method === "POST") {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
    } catch {
      sendJSON(res, 400, { ok: false, error: { message: "invalid JSON body", code: "BAD_REQUEST" } });
      return;
    }
    const { op, args } = payload;
    if (!op || typeof op !== "string") {
      sendJSON(res, 400, { ok: false, error: { message: "body must be {op, args?}", code: "BAD_REQUEST" } });
      return;
    }
    const t0 = Date.now();
    const result = await rpc(op, args || {});
    log(`rpc ${op} → ${result.ok ? "ok" : `ERR(${result.error?.code || result.error?.message})`} ${Date.now() - t0}ms`);
    sendJSON(res, result.ok ? 200 : 500, result);
    return;
  }

  const proxyMatch = path.match(/^\/cider\/(v1|v2)\/(.*)$/);
  if (proxyMatch) {
    await proxyCider(req, res, proxyMatch[1], proxyMatch[2] + url.search);
    return;
  }

  sendJSON(res, 404, {
    ok: false,
    error: { message: `unknown route ${req.method} ${path} — see GET /ops`, code: "NOT_FOUND" },
  });
});

/* ── WS endpoint for the plugin ──────────────────────────────────────────── */

const wss = new WebSocketServer({ server, path: "/plugin" });

wss.on("connection", (ws, req) => {
  const from = req.socket.remoteAddress;
  log(`plugin websocket connected from ${from}`);
  if (plugin && plugin !== ws && plugin.readyState === plugin.OPEN) {
    log("replacing previous plugin connection");
    try {
      plugin.close();
    } catch {
      /* noop */
    }
  }
  plugin = ws;

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      return;
    }
    if (msg.type === "hello") {
      pluginHello = msg;
      log(`plugin hello: ${msg.identifier}@${msg.version} (${msg.ops?.length ?? 0} ops)`);
      return;
    }
    if (msg.type === "result" && msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg.ok ? { ok: true, result: msg.result } : { ok: false, error: msg.error });
    }
  });

  ws.on("close", () => {
    if (plugin === ws) {
      plugin = null;
      pluginHello = null;
      failAllPending("plugin disconnected mid-request");
      log("plugin websocket disconnected");
    }
  });

  ws.on("error", (e) => log("plugin ws error:", e.message));
});

server.listen(PORT, HOST, () => {
  log(`Cider Library API broker listening on http://${HOST}:${PORT}  (ws: /plugin, rpc: POST /rpc, catalog: GET /ops)`);
});
