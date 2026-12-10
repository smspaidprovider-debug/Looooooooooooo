import "dotenv/config";
import express, { type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import worker from "./_worker.js";

interface D1Meta {
  changes: number;
  last_row_id: number;
}

interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1Meta;
}

interface D1PreparedStatement {
  bind: (...values: unknown[]) => D1PreparedStatement;
  first: <T = Record<string, unknown>>(colName?: string) => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<D1Result<T>>;
  run: () => Promise<D1Result>;
  _execForBatch: () => D1Result;
}

interface D1DatabaseAdapter {
  prepare: (sql: string) => D1PreparedStatement;
  batch: (statements: D1PreparedStatement[]) => Promise<D1Result[]>;
}

interface WorkerEnv {
  DB: D1DatabaseAdapter;
  BOT_TOKEN: string;
  ADMIN_ID: string;
  CRON_SECRET: string;
  OTP_SOURCE_CHAT_ID: string;
  APP_URL: string;
}

interface ExecutionCtx {
  waitUntil: (promise: Promise<unknown>) => void;
  passThroughOnException: () => void;
}

function normalizeParam(val: unknown): SQLInputValue {
  if (val === undefined || val === null) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number" || typeof val === "string" || typeof val === "bigint" || val instanceof Uint8Array) {
    return val;
  }
  return String(val);
}

function toPlainRow<T = Record<string, unknown>>(row: unknown): T {
  return Object.assign({}, row) as T;
}

function createD1Adapter(dbPath: string): D1DatabaseAdapter {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");

  const stmtCache = new Map<string, StatementSync>();
  const getStmt = (sql: string): StatementSync => {
    let cached = stmtCache.get(sql);
    if (!cached) {
      if (stmtCache.size > 250) stmtCache.clear();
      cached = sqlite.prepare(sql);
      stmtCache.set(sql, cached);
    }
    return cached;
  };

  const makeStatement = (sql: string, params: SQLInputValue[] = []): D1PreparedStatement => {
    const execForBatch = (): D1Result => {
      const stmt = getStmt(sql);
      const returnsRows = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
      if (returnsRows) {
        const rows = stmt.all(...params).map((r) => toPlainRow(r));
        return { results: rows, success: true, meta: { changes: 0, last_row_id: 0 } };
      }
      const info = stmt.run(...params);
      return {
        results: [],
        success: true,
        meta: {
          changes: Number(info.changes || 0),
          last_row_id: Number(info.lastInsertRowid || 0),
        },
      };
    };

    return {
      bind(...values: unknown[]): D1PreparedStatement {
        return makeStatement(sql, values.map(normalizeParam));
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const row = getStmt(sql).get(...params);
        if (!row) return null;
        const plain = toPlainRow<Record<string, unknown>>(row);
        if (colName !== undefined) {
          return (plain[colName] as T) ?? null;
        }
        return plain as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const rows = getStmt(sql).all(...params).map((r) => toPlainRow<T>(r));
        return { results: rows, success: true, meta: { changes: 0, last_row_id: 0 } };
      },
      async run(): Promise<D1Result> {
        const info = getStmt(sql).run(...params);
        return {
          results: [],
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
      _execForBatch: execForBatch,
    };
  };

  return {
    prepare(sql: string): D1PreparedStatement {
      return makeStatement(sql, []);
    },
    async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
      const out: D1Result[] = [];
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        for (const s of statements) {
          out.push(s._execForBatch());
        }
        sqlite.exec("COMMIT;");
        return out;
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    },
  };
}

function createExecutionCtx(): ExecutionCtx {
  return {
    waitUntil(promise: Promise<unknown>) {
      Promise.resolve(promise).catch((err) => {
        console.error("Background task error:", err);
      });
    },
    passThroughOnException() {
      // no-op in Node host
    },
  };
}

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = path.resolve(process.cwd(), "data", "bot.sqlite");

const env: WorkerEnv = {
  DB: createD1Adapter(DB_PATH),
  BOT_TOKEN: (process.env.BOT_TOKEN || "").trim(),
  ADMIN_ID: (process.env.ADMIN_ID || "").trim(),
  CRON_SECRET: (process.env.CRON_SECRET || "").trim(),
  OTP_SOURCE_CHAT_ID: (process.env.OTP_SOURCE_CHAT_ID || "").trim(),
  APP_URL: (process.env.APP_URL || "").trim(),
};

function getAppOrigin(): string {
  const configured = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(configured) && !configured.includes("MY_APP_URL")) {
    return configured;
  }
  return `http://127.0.0.1:${PORT}`;
}

const initialOrigin = getAppOrigin();
if (/^https:\/\//i.test(initialOrigin)) {
  (globalThis as Record<string, unknown>)._appOrigin = initialOrigin;
  (globalThis as Record<string, unknown>)._envAppUrl = initialOrigin;
}

async function dispatchWorkerPath(pathname: string, method = "GET", bodyObj?: unknown): Promise<Response> {
  const baseOrigin = getAppOrigin();
  const url = new URL(pathname, baseOrigin);
  const headers = new Headers();
  let body: string | undefined;
  if (bodyObj !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(bodyObj);
  }
  const req = new Request(url.toString(), { method, headers, body });
  return worker.fetch(req, env, createExecutionCtx());
}

const app = express();
app.set("trust proxy", true);
app.use(express.raw({ type: "*/*", limit: "15mb" }));

app.all("*", async (req: ExpressRequest, res: ExpressResponse) => {
  try {
    const protoHeader = String(req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0].trim();
    const hostHeader = String(req.headers["x-forwarded-host"] || req.get("host") || `127.0.0.1:${PORT}`).split(",")[0].trim();
    const fullUrl = `${protoHeader}://${hostHeader}${req.originalUrl || req.url}`;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (k.toLowerCase() === "content-length") continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }

    const method = req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && Buffer.isBuffer(req.body) && req.body.length > 0;
    const webReq = new Request(fullUrl, {
      method,
      headers,
      body: hasBody ? new Uint8Array(req.body) : undefined,
    });

    const webRes = await worker.fetch(webReq, env, createExecutionCtx());
    res.status(webRes.status);
    webRes.headers.forEach((val, key) => {
      res.setHeader(key, val);
    });
    const buf = Buffer.from(await webRes.arrayBuffer());
    res.send(buf);
  } catch (err) {
    console.error("Request bridge error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

let pollingActive = false;
let cronRunning = false;

async function startTelegramPolling(): Promise<void> {
  if (!env.BOT_TOKEN || pollingActive) return;
  pollingActive = true;

  const tgBase = `https://api.telegram.org/bot${env.BOT_TOKEN}`;
  try {
    await fetch(`${tgBase}/deleteWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drop_pending_updates: false }),
    });
    const meRes = await fetch(`${tgBase}/getMe`);
    const meData = (await meRes.json().catch(() => null)) as { ok?: boolean; result?: { username?: string }; description?: string } | null;
    if (!meData?.ok) {
      console.error("Telegram bot authentication failed:", meData?.description || "Invalid BOT_TOKEN");
      pollingActive = false;
      return;
    }
    console.log(`Telegram bot online via polling: @${meData.result?.username || "bot"}`);
  } catch (err) {
    console.error("Failed to initialize Telegram polling:", err);
  }

  let offset = 0;
  while (pollingActive) {
    try {
      const res = await fetch(`${tgBase}/getUpdates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          offset,
          timeout: 25,
          allowed_updates: ["message", "callback_query", "channel_post"],
        }),
      });
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error_code?: number;
        description?: string;
        result?: Array<{ update_id: number }>;
      } | null;

      if (!payload?.ok) {
        if (payload?.error_code === 401) {
          console.error("Telegram polling stopped: Unauthorized BOT_TOKEN.");
          pollingActive = false;
          break;
        }
        if (payload?.error_code === 409) {
          await fetch(`${tgBase}/deleteWebhook`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ drop_pending_updates: false }),
          }).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      const updates = payload.result || [];
      for (const upd of updates) {
        offset = Math.max(offset, Number(upd.update_id) + 1);
        await dispatchWorkerPath("/webhook", "POST", upd).catch((err) => {
          console.error("Update handling error:", err);
        });
      }
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function bootstrap(): Promise<void> {
  const setupPath = env.CRON_SECRET ? `/setup?secret=${encodeURIComponent(env.CRON_SECRET)}` : "/setup";
  await dispatchWorkerPath(setupPath, "GET");
  console.log("SQLite D1-compatible schema initialized.");

  if (!env.BOT_TOKEN) {
    console.warn("BOT_TOKEN is not set in environment variables. Configure BOT_TOKEN and ADMIN_ID in Secrets to start the Telegram bot.");
    return;
  }

  void startTelegramPolling();

  setInterval(() => {
    if (cronRunning) return;
    cronRunning = true;
    const cronPath = env.CRON_SECRET ? `/cron?secret=${encodeURIComponent(env.CRON_SECRET)}` : "/cron";
    void dispatchWorkerPath(cronPath, "GET")
      .catch((err) => console.error("Cron tick error:", err))
      .finally(() => {
        cronRunning = false;
      });
  }, 10000);
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
  void bootstrap().catch((err) => console.error("Bootstrap error:", err));
});
