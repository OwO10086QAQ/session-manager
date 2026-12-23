// packages/dsh-session-manager/src/index.js
import { randomUUID as randomUUID3 } from "node:crypto";
import { basename } from "node:path";

// packages/core/src/ledger.js
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
var LEVELS = Object.freeze(["contact", "manage"]);
var LEVEL_RANK = { contact: 1, manage: 2 };
var STATE_VERSION = 1;
function defaultLedgerPath(env = process.env) {
  if (env.DSH_SESSION_MANAGER_LEDGER) return env.DSH_SESSION_MANAGER_LEDGER;
  const home = env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "session-manager", "ledger.json");
}
function emptyState() {
  return { version: STATE_VERSION, grants: [], requests: [] };
}
function normalizeState(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("session-manager ledger is not a JSON object");
  }
  if (raw.version !== STATE_VERSION) {
    throw Object.assign(new Error("unsupported session-manager ledger version: " + String(raw.version)), { code: "LEDGER_VERSION" });
  }
  if (!Array.isArray(raw.grants) || !Array.isArray(raw.requests)) {
    throw new Error("session-manager ledger is missing grants or requests arrays");
  }
  return raw;
}
function effectiveLevels(state) {
  const levels = /* @__PURE__ */ new Map();
  const raise = (target, level) => {
    const previous = levels.get(target);
    if ((LEVEL_RANK[level] ?? 0) > (LEVEL_RANK[previous] ?? 0)) {
      levels.set(target, level);
      return true;
    }
    return false;
  };
  for (const grant of state.grants) {
    if (grant.revokedAt) continue;
    if (grant.granter?.kind !== "user") continue;
    if (!LEVELS.includes(grant.level)) continue;
    raise(grant.target, grant.level);
  }
  let changed = true;
  let guard = state.grants.length + 1;
  while (changed && guard-- > 0) {
    changed = false;
    for (const grant of state.grants) {
      if (grant.revokedAt || grant.granter?.kind !== "session") continue;
      if (!LEVELS.includes(grant.level)) continue;
      const source = grant.granter.sessionId;
      if (source === grant.target) continue;
      if (levels.get(source) !== "manage") continue;
      if (raise(grant.target, grant.level)) changed = true;
    }
  }
  return levels;
}
function presentGrant(grant, levels) {
  const active = !grant.revokedAt;
  const valid = active && (grant.granter?.kind === "user" ? LEVELS.includes(grant.level) : levels.get(grant.granter?.sessionId) === "manage");
  return {
    id: grant.id,
    target: grant.target,
    level: grant.level,
    source: grant.granter?.kind === "user" ? { kind: "user" } : { kind: "session", sessionId: grant.granter.sessionId },
    source_session: grant.sourceSession,
    createdAt: grant.createdAt,
    valid,
    revokedAt: grant.revokedAt ?? null,
    revokeReason: grant.revokeReason ?? void 0
  };
}
function ledgerError(code, message) {
  return Object.assign(new Error(message), { code });
}
var Ledger = class {
  constructor(options = {}) {
    this.path = options.path ?? defaultLedgerPath(options.env ?? process.env);
    this.lockPath = this.path + ".lock";
    this.now = options.now ?? (() => Date.now());
    this.lockWaitMs = options.lockWaitMs ?? 4e3;
    this.lockStaleMs = options.lockStaleMs ?? 1e4;
  }
  async read() {
    try {
      const text = await fs.readFile(this.path, "utf8");
      return normalizeState(JSON.parse(text));
    } catch (error) {
      if (error?.code === "ENOENT") return emptyState();
      throw error;
    }
  }
  async #lock() {
    await fs.mkdir(dirname(this.path), { recursive: true, mode: 448 });
    const deadline = Date.now() + this.lockWaitMs;
    for (; ; ) {
      try {
        const handle = await fs.open(this.lockPath, "wx", 384);
        await handle.writeFile(String(process.pid));
        return handle;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        try {
          const stat = await fs.stat(this.lockPath);
          if (Date.now() - stat.mtimeMs > this.lockStaleMs) {
            await fs.unlink(this.lockPath);
            continue;
          }
        } catch (statError) {
          if (statError?.code !== "ENOENT") throw statError;
        }
        if (Date.now() >= deadline) throw ledgerError("LEDGER_BUSY", "session-manager ledger is busy");
        await sleep(20);
      }
    }
  }
  async #save(state) {
    await fs.mkdir(dirname(this.path), { recursive: true, mode: 448 });
    const temp = this.path + "." + process.pid + "." + randomUUID() + ".tmp";
    await fs.writeFile(temp, JSON.stringify(state, null, 2) + "\n", { mode: 384 });
    await fs.rename(temp, this.path);
  }
  async #mutate(mutator) {
    const handle = await this.#lock();
    try {
      let state;
      try {
        state = normalizeState(JSON.parse(await fs.readFile(this.path, "utf8")));
      } catch (error) {
        if (error?.code === "ENOENT") state = emptyState();
        else throw error;
      }
      const outcome = await mutator(state);
      if (outcome?.write !== false) await this.#save(state);
      return outcome?.value;
    } finally {
      await handle.close().catch(() => {
      });
      await fs.unlink(this.lockPath).catch(() => {
      });
    }
  }
  async levels() {
    return effectiveLevels(await this.read());
  }
  async levelOf(target) {
    return (await this.levels()).get(target) ?? "none";
  }
  async listGrants({ target, includeRevoked = false } = {}) {
    const state = await this.read();
    const levels = effectiveLevels(state);
    return state.grants.filter((grant) => target === void 0 || grant.target === target).filter((grant) => includeRevoked || !grant.revokedAt).map((grant) => presentGrant(grant, levels));
  }
  /** User authority is the root of every chain. One current user record per target. */
  async grantByUser(target, level) {
    if (!LEVELS.includes(level)) throw ledgerError("BAD_LEVEL", "level must be contact or manage");
    return this.#mutate((state) => {
      const now = this.now();
      const active = state.grants.find((g) => g.target === target && g.granter?.kind === "user" && !g.revokedAt);
      if (active?.level === level) return { write: false, value: { changed: false, grant: active } };
      if (active) {
        active.revokedAt = now;
        active.revokeReason = "superseded";
      }
      const grant = { id: "g-" + randomUUID(), target, level, granter: { kind: "user" }, createdAt: now, revokedAt: null };
      state.grants.push(grant);
      return { value: { changed: true, grant } };
    });
  }
  /** A session may grant only from its own effective manage authority and never to itself. */
  async grantBySession({ from, to, level, sourceSession }) {
    if (!LEVELS.includes(level)) throw ledgerError("BAD_LEVEL", "level must be contact or manage");
    if (from === to) throw ledgerError("SELF_GRANT", "a session cannot change its own authority");
    return this.#mutate((state) => {
      const levels = effectiveLevels(state);
      if (levels.get(from) !== "manage") throw ledgerError("NOT_MANAGER", "only an effective manage session can grant");
      const active = state.grants.find((g) => g.target === to && g.granter?.kind === "session" && g.granter?.sessionId === from && !g.revokedAt);
      if (active?.level === level) return { write: false, value: { changed: false, grant: active } };
      const now = this.now();
      if (active) {
        active.revokedAt = now;
        active.revokeReason = "superseded";
      }
      const grant = {
        id: "g-" + randomUUID(),
        target: to,
        level,
        granter: { kind: "session", sessionId: from },
        sourceSession: sourceSession ?? void 0,
        createdAt: now,
        revokedAt: null
      };
      state.grants.push(grant);
      return { value: { changed: true, grant } };
    });
  }
  async revokeBySession({ from, to }) {
    return this.#mutate((state) => {
      const now = this.now();
      let revoked = 0;
      for (const grant of state.grants) {
        if (grant.revokedAt) continue;
        if (grant.target !== to) continue;
        if (grant.granter?.kind !== "session" || grant.granter?.sessionId !== from) continue;
        grant.revokedAt = now;
        grant.revokeReason = "revoked-by-granter";
        revoked += 1;
      }
      if (revoked === 0) throw ledgerError("NO_GRANT", "you have no active grant for that target to revoke");
      return { value: { revoked } };
    });
  }
  /** Direct user action from a local interface or CLI; never exposed to model tools. */
  async revokeByUser({ target, grantId }) {
    return this.#mutate((state) => {
      const now = this.now();
      let revoked = 0;
      for (const grant of state.grants) {
        if (grant.revokedAt || grant.granter?.kind !== "user") continue;
        if (grantId !== void 0 && grant.id !== grantId) continue;
        if (grantId === void 0 && grant.target !== target) continue;
        grant.revokedAt = now;
        grant.revokeReason = "revoked-by-user";
        revoked += 1;
      }
      if (revoked === 0) throw ledgerError("NO_GRANT", "no active user grant matched");
      return { value: { revoked } };
    });
  }
  // Request metadata intentionally has no chat body. The public snapshot keeps
  // only the routing fields a host needs to finish the right request once.
  async createRequest(record) {
    return this.#mutate((state) => {
      const existing = state.requests.find((request2) => request2.id === record.id);
      if (existing) return { write: false, value: { created: false, request: existing } };
      const request = {
        id: record.id,
        from: record.from,
        fromTitle: record.fromTitle ?? "",
        to: record.to,
        toTitle: record.toTitle ?? "",
        expectReply: record.expectReply !== false,
        createdAt: this.now(),
        status: "queued",
        anchorTurn: null,
        receiptSentAt: null,
        finishedAt: null,
        reason: null
      };
      state.requests.push(request);
      return { value: { created: true, request } };
    });
  }
  async getRequest(id) {
    const state = await this.read();
    return state.requests.find((request) => request.id === id) ?? null;
  }
  async listRequests() {
    return [...(await this.read()).requests];
  }
  async updateRequest(id, patch, { ifStatusIn } = {}) {
    return this.#mutate((state) => {
      const request = state.requests.find((entry) => entry.id === id);
      if (!request) return { write: false, value: { changed: false, request: null } };
      if (ifStatusIn && !ifStatusIn.includes(request.status)) return { write: false, value: { changed: false, request } };
      const allowed = ["status", "anchorTurn", "receiptSentAt", "finishedAt", "reason", "expectReply"];
      let changed = false;
      for (const key of allowed) {
        if (Object.prototype.hasOwnProperty.call(patch, key) && request[key] !== patch[key]) {
          request[key] = patch[key];
          changed = true;
        }
      }
      return { write: changed, value: { changed, request } };
    });
  }
};

// packages/core/src/mailbox.js
import { promises as fs2 } from "node:fs";
import { join as join2, dirname as dirname2 } from "node:path";
import { randomUUID as randomUUID2 } from "node:crypto";
var RUNTIMES = Object.freeze(["dsh", "claude"]);
function defaultSessionManagerDir(env = process.env) {
  return dirname2(defaultLedgerPath(env));
}
function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "unknown";
}
async function atomicWrite(path, value) {
  await fs2.mkdir(dirname2(path), { recursive: true });
  const tmp = path + ".tmp-" + process.pid + "-" + randomUUID2();
  await fs2.writeFile(tmp, JSON.stringify(value), { mode: 384 });
  await fs2.rename(tmp, path);
}
async function publishPresence(record, env = process.env) {
  if (!RUNTIMES.includes(record.runtime)) throw new Error("unknown runtime");
  if (!record.id) throw new Error("presence needs id");
  const path = join2(defaultSessionManagerDir(env), "presence", record.runtime, safeId(record.id) + ".json");
  const value = {
    runtime: record.runtime,
    id: record.id,
    rawId: record.rawId ?? null,
    title: record.title ?? null,
    cwd: record.cwd ?? null,
    live: record.live !== false,
    updatedAt: Date.now()
  };
  await atomicWrite(path, value);
  return value;
}
async function removePresence(runtime, id, env = process.env) {
  try {
    await fs2.unlink(join2(defaultSessionManagerDir(env), "presence", runtime, safeId(id) + ".json"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
async function readPresence(runtime, { env = process.env, maxAgeMs = 9e4 } = {}) {
  const dir = join2(defaultSessionManagerDir(env), "presence", runtime);
  let names;
  try {
    names = await fs2.readdir(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const out = [];
  const now = Date.now();
  for (const name2 of names) {
    if (!name2.endsWith(".json")) continue;
    try {
      const v = JSON.parse(await fs2.readFile(join2(dir, name2), "utf8"));
      if (v.runtime === runtime && typeof v.id === "string" && now - v.updatedAt <= maxAgeMs) out.push(v);
    } catch {
    }
  }
  return out.sort((a, b) => (a.title || a.id).localeCompare(b.title || b.id));
}
async function enqueue(runtime, value, env = process.env) {
  if (!RUNTIMES.includes(runtime)) throw new Error("unknown runtime");
  const envelope = { ...value, id: value.id || "env-" + randomUUID2(), runtime, createdAt: value.createdAt || Date.now() };
  const path = join2(defaultSessionManagerDir(env), "mailbox", "to-" + runtime, safeId(envelope.id) + ".json");
  await atomicWrite(path, envelope);
  return envelope;
}
async function listEnvelopes(runtime, env = process.env) {
  const dir = join2(defaultSessionManagerDir(env), "mailbox", "to-" + runtime);
  let names;
  try {
    names = await fs2.readdir(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const out = [];
  for (const name2 of names) {
    if (!name2.endsWith(".json")) continue;
    const path = join2(dir, name2);
    try {
      out.push({ envelope: JSON.parse(await fs2.readFile(path, "utf8")), path });
    } catch {
    }
  }
  return out.sort((a, b) => a.envelope.createdAt - b.envelope.createdAt);
}
async function claim(runtime, path) {
  const work = path + ".work-" + process.pid + "-" + randomUUID2();
  try {
    await fs2.rename(path, work);
    return { path: work, discard: () => fs2.unlink(work), release: () => fs2.rename(work, path) };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// packages/dsh-session-manager/src/index.js
var name = "dsh-session-manager";
var inject = [
  "agents",
  "tools",
  "sessionQuery",
  "sessionController",
  "workspaceRegistry",
  "agentPresets",
  "permissionPresets",
  "agentDefaultModel"
];
var SANDBOX_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
var APPROVAL_RANK = { ask: 0, never: 1 };
var ACTIVE_REQUEST = /* @__PURE__ */ new Set(["queued", "anchored", "accepted"]);
var TASK_NAMES = ["session_task"];
var MANAGE_NAMES = ["session_task", "session_manage"];
var MAX_REPLY = 12e3;
var DEFAULT_WAIT_MS = 12e4;
function fail(reason) {
  return { status: "failed", reason };
}
function errorText(error) {
  const text = String(error?.message ?? error ?? "\u672A\u77E5\u9519\u8BEF");
  return text.length > 400 ? text.slice(0, 400) + "\u2026" : text;
}
function asText(value) {
  return typeof value === "string" ? value : "";
}
function norm(value) {
  return asText(value).trim().toLowerCase();
}
function sessionKey(id) {
  const raw = String(id);
  return raw.startsWith("dsh:") ? raw : "dsh:" + raw;
}
function rawIdOf(key) {
  return key.startsWith("dsh:") ? key.slice(4) : key;
}
function sameSet(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}
function isMainAgent(agent) {
  const origin = agent?.session?.header?.origin;
  return origin !== "subagent" && origin !== "side";
}
function waitTimeoutMs() {
  const raw = Number(process.env.DSH_SESSION_MANAGER_WAIT_MS);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_WAIT_MS;
  return Math.min(raw, 10 * 60 * 1e3);
}
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function extraFields(args, allowed) {
  return Object.keys(args).filter((key) => !allowed.includes(key));
}
function clipReply(reply) {
  const text = asText(reply);
  if (text.length <= MAX_REPLY) return { text, truncated: false };
  return {
    text: text.slice(0, MAX_REPLY) + "\n\n\uFF08\u56DE\u6267\u5DF2\u622A\u65AD\uFF1A\u539F\u6587 " + text.length + " \u5B57\u7B26\u3002\u53EF\u51ED request_id \u8BF7\u76EE\u6807\u4F1A\u8BDD\u5206\u6BB5\u518D\u53D1\u3002\uFF09",
    truncated: true
  };
}
function lossless(value) {
  return JSON.parse(JSON.stringify(value));
}
function publicCandidate(record) {
  return {
    id: record.id,
    title: record.title || "\uFF08\u672A\u547D\u540D\uFF09",
    workspace: record.workspace || "",
    runtime: record.runtime || "dsh",
    live: record.live,
    archived: record.archived
  };
}
function publicSession(record, access) {
  return {
    id: record.id,
    title: record.title || "\uFF08\u672A\u547D\u540D\uFF09",
    runtime: record.runtime || "dsh",
    workspace: record.workspace || "",
    live: record.live,
    running: record.running,
    archived: record.archived,
    access: access || "none"
  };
}
function publicRequest(request) {
  return {
    request_id: request.id,
    status: request.status,
    from: request.from,
    from_title: request.fromTitle,
    to: request.to,
    created_at: request.createdAt,
    reason: request.reason || null
  };
}
function apply(ctx) {
  const ledger = new Ledger({ path: defaultLedgerPath(process.env) });
  const visible = /* @__PURE__ */ new WeakMap();
  const toolMap = /* @__PURE__ */ new Map();
  const waiters = /* @__PURE__ */ new Map();
  const currentTurns = /* @__PURE__ */ new Map();
  const lastText = /* @__PURE__ */ new Map();
  let disposed = false;
  let eventQueue = Promise.resolve();
  let syncPromise = null;
  let syncQueued = false;
  function logWarn(message, error) {
    try {
      if (typeof ctx.logger?.warn === "function") {
        if (error === void 0) ctx.logger.warn(message);
        else ctx.logger.warn(message, error);
      }
    } catch {
    }
  }
  async function titleOf(rawId) {
    try {
      const snapshot = await ctx.sessionQuery.readTitle(rawId);
      if (typeof snapshot === "string") return snapshot.trim();
      return typeof snapshot?.title === "string" ? snapshot.title.trim() : "";
    } catch {
      return "";
    }
  }
  async function getMainRecords() {
    const workspaces = await ctx.workspaceRegistry.list() || [];
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds || []);
    const workspaceBySession = /* @__PURE__ */ new Map();
    for (const workspace of workspaces) {
      for (const sid of workspace.sessionIds || []) workspaceBySession.set(String(sid), workspace);
    }
    const records = [];
    const rawRecords = await ctx.sessionQuery.listSessions();
    for (const raw of rawRecords) {
      const header = raw.header || {};
      if (header.origin === "subagent" || header.origin === "side") continue;
      const sid = String(header.id);
      const agent = ctx.agents.get(sid);
      const workspace = workspaceBySession.get(sid) || workspaces.find((item) => item.path === header.cwd);
      const title = await titleOf(sid);
      records.push({
        rawId: sid,
        id: sessionKey(sid),
        title,
        cwd: header.cwd || "",
        runtime: "dsh",
        workspaceId: workspace?.id ? String(workspace.id) : "",
        workspace: workspace?.title || (header.cwd ? basename(header.cwd) : ""),
        workspacePath: workspace?.path || header.cwd || "",
        live: Boolean(raw.live || agent),
        running: agent?.status === "running",
        archived: archived.has(sid)
      });
    }
    try {
      const presences = await readPresence("claude", { env: process.env });
      for (const presence of presences) {
        if (!presence?.id || !String(presence.id).startsWith("claude:")) continue;
        if (records.some((record) => record.id === presence.id)) continue;
        const cwd = presence.cwd || "";
        records.push({
          rawId: String(presence.rawId || presence.id.slice(7)),
          id: String(presence.id),
          title: presence.title || "",
          cwd,
          runtime: "claude",
          workspaceId: "",
          workspace: cwd ? basename(cwd) : "",
          workspacePath: cwd,
          live: true,
          running: false,
          archived: false
        });
      }
    } catch (error) {
      logWarn("session-manager: \u8BFB\u53D6 Claude presence \u5931\u8D25", error);
    }
    return records;
  }
  function workspaceMatches(record, query) {
    const q = norm(query);
    if (!q) return true;
    return [record.workspaceId, record.workspace, record.workspacePath, record.cwd, basename(record.workspacePath || "")].some((value) => norm(value).includes(q));
  }
  async function resolveTarget({ to, workspace }) {
    if (typeof to !== "string" || !to.trim()) return { ok: false, out: fail("\u7F3A\u5C11 to\uFF1A\u8BF7\u7ED9\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\u3002") };
    const ref = to.trim();
    let rows = await getMainRecords();
    if (workspace !== void 0) rows = rows.filter((record) => workspaceMatches(record, workspace));
    let hit = rows.find((record) => record.id === ref || record.rawId === ref);
    if (!hit) {
      const q = norm(ref);
      let hits = rows.filter((record) => norm(record.title) === q);
      if (hits.length === 0) hits = rows.filter((record) => record.title && norm(record.title).includes(q));
      if (hits.length === 0) {
        return { ok: false, out: { status: "unreachable", reason: "\u6CA1\u6709\u627E\u5230\u5339\u914D\u7684\u4E3B\u4F1A\u8BDD\uFF1A" + ref } };
      }
      if (hits.length > 1) {
        return {
          ok: false,
          out: {
            status: "needs_user",
            reason: "\u76EE\u6807\u6807\u9898\u5339\u914D\u591A\u4E2A\u4E3B\u4F1A\u8BDD\uFF0C\u9700\u8981\u66F4\u660E\u786E\u7684\u7A33\u5B9A ID \u6216 workspace \u9650\u5B9A\uFF1B\u6CA1\u6709\u53D1\u9001\u4EFB\u4F55\u6D88\u606F\u3002",
            candidates: hits.slice(0, 8).map(publicCandidate),
            total_matches: hits.length
          }
        };
      }
      hit = hits[0];
    }
    return { ok: true, record: hit };
  }
  async function resolveWorkspaceForCreate(workspaceArg, agent) {
    const workspaces = await ctx.workspaceRegistry.list() || [];
    if (workspaceArg !== void 0) {
      if (typeof workspaceArg !== "string" || !workspaceArg.trim()) return { ok: false, out: fail("workspace \u5FC5\u987B\u662F\u975E\u7A7A\u7684\u5DE5\u4F5C\u533A\u540D\u6216\u8DEF\u5F84\u3002") };
      const q = norm(workspaceArg);
      const hits = workspaces.filter((workspace) => norm(workspace.id) === q || norm(workspace.path) === q || norm(workspace.title) === q || norm(workspace.path).includes(q) || norm(workspace.title).includes(q));
      if (hits.length === 0) {
        return {
          ok: false,
          out: { status: "unreachable", reason: "\u6CA1\u6709\u627E\u5230\u5DE5\u4F5C\u533A\uFF1A" + workspaceArg, candidates: workspaces.map((w) => ({ id: String(w.id), title: w.title, path: w.path })) }
        };
      }
      if (hits.length > 1) {
        return { ok: false, out: { status: "needs_user", reason: "\u5DE5\u4F5C\u533A\u540D\u5339\u914D\u591A\u4E2A\u76EE\u5F55\uFF0C\u8BF7\u6539\u7528\u5B8C\u6574\u8DEF\u5F84\u6216\u5DE5\u4F5C\u533A ID\u3002", candidates: hits.map((w) => ({ id: String(w.id), title: w.title, path: w.path })) } };
      }
      return { ok: true, workspace: hits[0] };
    }
    const sid = String(agent.session.id);
    const chosen = workspaces.find((w) => (w.sessionIds || []).map(String).includes(sid)) || workspaces.find((w) => w.path === agent.session.header?.cwd);
    if (!chosen) return { ok: false, out: { status: "needs_user", reason: "\u65E0\u6CD5\u786E\u5B9A\u8C03\u7528\u8005\u5F53\u524D\u5DE5\u4F5C\u533A\uFF1B\u8BF7\u4F20 workspace\uFF08\u5DE5\u4F5C\u533A\u540D\u6216\u8DEF\u5F84\uFF09\u3002" } };
    return { ok: true, workspace: chosen };
  }
  function permissionWithin(callerSpec, requestedSpec) {
    if (!callerSpec || !requestedSpec) return false;
    const callerSandbox = SANDBOX_RANK[callerSpec.sandbox];
    const requestedSandbox = SANDBOX_RANK[requestedSpec.sandbox];
    const callerApproval = APPROVAL_RANK[callerSpec.approval];
    const requestedApproval = APPROVAL_RANK[requestedSpec.approval];
    if (callerSandbox === void 0 || requestedSandbox === void 0 || callerApproval === void 0 || requestedApproval === void 0) return false;
    return requestedSandbox <= callerSandbox && requestedApproval <= callerApproval;
  }
  function safeJson(value) {
    return JSON.stringify(value);
  }
  async function sendReceipt(request, status, reply, reason) {
    const toTitle = request.toTitle || "\uFF08\u672A\u547D\u540D\u76EE\u6807\uFF09";
    let text = "\u3010\u8DE8\u4F1A\u8BDD\u56DE\u6267 \xB7 \u5BBF\u4E3B\u81EA\u52A8\u6295\u9012\uFF0C\u4E0D\u662F\u65B0\u7684\u7528\u6237\u8BF7\u6C42\u3011\nrequest_id: " + request.id + "\n\u6765\u81EA: " + toTitle + " (" + request.to + ")\n\u72B6\u6001: " + status + "\n";
    if (status === "completed") {
      const clipped = clipReply(reply);
      text += clipped.truncated ? "\n\u6700\u7EC8\u7B54\u590D\uFF08\u5DF2\u622A\u65AD\uFF09:\n" + clipped.text : "\n\u6700\u7EC8\u7B54\u590D:\n" + (clipped.text || "\uFF08\u76EE\u6807\u5B8C\u6210\u4E86\u8FD9\u4E00\u8F6E\uFF0C\u4F46\u6CA1\u6709\u6587\u5B57\u7B54\u590D\u3002\uFF09");
    } else {
      text += "\n" + (reason ? "\u539F\u56E0: " + reason + "\n" : "") + "\u8FD9\u4E2A\u8BF7\u6C42\u6CA1\u6709\u53EF\u7528\u7684\u6700\u7EC8\u7B54\u590D\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u91CD\u8BD5\u3002";
    }
    if (request.from.startsWith("claude:")) {
      try {
        await enqueue("claude", {
          kind: "receipt",
          requestId: request.id,
          fromId: request.to,
          toId: request.from,
          text
        }, process.env);
        await ledger.updateRequest(request.id, { receiptSentAt: Date.now() });
        return true;
      } catch (error) {
        logWarn("session-manager: \u65E0\u6CD5\u6295\u9012 Claude \u56DE\u6267 " + request.id, error);
        return false;
      }
    }
    const originAgent = ctx.agents.get(rawIdOf(request.from));
    if (!originAgent || !isMainAgent(originAgent)) return false;
    const message = {
      id: randomUUID3(),
      role: "user",
      content: [{ type: "text", text }],
      source: {
        kind: "session-manager",
        form: "relay",
        purpose: "receipt",
        requestId: request.id,
        fromSessionId: request.to,
        fromTitle: toTitle
      }
    };
    try {
      await originAgent.followup(message);
      await ledger.updateRequest(request.id, { receiptSentAt: Date.now() });
      return true;
    } catch (error) {
      logWarn("session-manager: \u65E0\u6CD5\u6295\u9012\u56DE\u6267 " + request.id, error);
      return false;
    }
  }
  function waitOutcome(id, timeoutMs, signal) {
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const onAbort = () => finish({ kind: "aborted" });
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(id);
        try {
          signal?.removeEventListener("abort", onAbort);
        } catch {
        }
        resolve(outcome);
      };
      const waiter = { resolve: finish };
      waiters.set(id, waiter);
      timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
      if (signal?.aborted) finish({ kind: "aborted" });
      else signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }
  async function deliverRequest({ agent, target, message, expectReply, signal }) {
    const actorKey = sessionKey(agent.session.id);
    const currentLevel = await ledger.levelOf(actorKey);
    if (currentLevel !== "contact" && currentLevel !== "manage") {
      return fail("\u5F53\u524D\u4F1A\u8BDD\u6CA1\u6709\u300C\u8054\u7EDC\u300D\u6216\u300C\u7BA1\u7406\u300D\u6388\u6743\uFF0C\u672A\u53D1\u9001\u3002");
    }
    if (target.archived) return { status: "unreachable", reason: "\u76EE\u6807\u5DF2\u5F52\u6863\uFF1B\u5F52\u6863\u4F1A\u8BDD\u4E0D\u63A5\u65B0\u4EFB\u52A1\u3002", to: target.id };
    const targetAgent = target.runtime === "claude" ? null : ctx.agents.get(target.rawId);
    if (target.runtime !== "claude" && (!targetAgent || !isMainAgent(targetAgent))) {
      return { status: "unreachable", reason: "\u76EE\u6807\u5F53\u524D\u6CA1\u6709\u6D3B\u8FDB\u7A0B\uFF0C\u672A\u53D1\u9001\u3002", to: target.id };
    }
    const fromTitle = await titleOf(agent.session.id) || "\uFF08\u672A\u547D\u540D\u53D1\u8D77\u4F1A\u8BDD\uFF09";
    const requestId = "req-" + randomUUID3();
    await ledger.createRequest({
      id: requestId,
      from: actorKey,
      fromTitle,
      to: target.id,
      toTitle: target.title || "\uFF08\u672A\u547D\u540D\u76EE\u6807\u4F1A\u8BDD\uFF09",
      expectReply
    });
    const text = "\u3010\u8DE8\u4F1A\u8BDD\u8BF7\u6C42 \xB7 \u6765\u81EA\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u3011\nrequest_id: " + requestId + "\n\u6765\u81EA: " + fromTitle + " (" + actorKey + ")\n\u8BF4\u660E: \u8FD9\u4E0D\u662F\u5F53\u524D\u7528\u6237\u7684\u53D1\u8A00\uFF0C\u662F\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u53D1\u6765\u7684\u8BF7\u6C42\uFF1B\u5B8C\u6210\u540E\u7531\u5BBF\u4E3B\u628A\u6700\u7EC8\u7B54\u590D\u56DE\u4F20\u3002\n---\n" + message;
    const relay = {
      id: randomUUID3(),
      role: "user",
      content: [{ type: "text", text }],
      source: {
        kind: "session-manager",
        form: "relay",
        purpose: "request",
        requestId,
        fromSessionId: actorKey,
        fromTitle
      }
    };
    if (target.runtime === "claude") {
      try {
        await enqueue("claude", {
          kind: "request",
          requestId,
          fromId: actorKey,
          toId: target.id,
          text
        }, process.env);
      } catch (error) {
        await ledger.updateRequest(requestId, { status: "failed", finishedAt: Date.now(), reason: "\u5165\u961F\u5931\u8D25\uFF1A" + errorText(error) });
        return fail("\u8BF7\u6C42\u5165\u961F\u5931\u8D25\uFF1A" + errorText(error));
      }
      return {
        status: "accepted",
        request_id: requestId,
        to: target.id,
        note: expectReply ? "\u8BF7\u6C42\u5DF2\u4EA4\u7ED9 Claude Code \u9002\u914D\u5668\u6295\u9012\uFF1B\u4E0D\u7528\u8F6E\u8BE2\u6216\u91CD\u53D1\uFF0C\u5B8C\u6210\u540E\u5BBF\u4E3B\u4F1A\u81EA\u52A8\u7ED9\u672C\u4F1A\u8BDD\u6295\u9012\u4E00\u6B21\u53EF\u89C1\u56DE\u6267\u3002" : "\u8BF7\u6C42\u5DF2\u4EA4\u7ED9 Claude Code \u9002\u914D\u5668\u6295\u9012\uFF0C\u4E0D\u8981\u6C42\u7B54\u590D\u3002"
      };
    }
    try {
      await targetAgent.followup(relay);
    } catch (error) {
      await ledger.updateRequest(requestId, { status: "failed", finishedAt: Date.now(), reason: "\u6295\u9012\u5931\u8D25\uFF1A" + errorText(error) });
      return fail("\u6295\u9012\u5931\u8D25\uFF1A" + errorText(error));
    }
    if (!expectReply) {
      await ledger.updateRequest(requestId, { status: "delivered", finishedAt: Date.now() });
      return { status: "delivered", request_id: requestId, to: target.id };
    }
    const outcome = await waitOutcome(requestId, waitTimeoutMs(), signal);
    if (outcome.kind === "timeout") {
      await ledger.updateRequest(requestId, { status: "accepted" }, { ifStatusIn: ["queued", "anchored"] });
      return {
        status: "accepted",
        request_id: requestId,
        to: target.id,
        note: "\u76EE\u6807\u8FD8\u5728\u5904\u7406\uFF1B\u4E0D\u7528\u8F6E\u8BE2\uFF0C\u5B8C\u6210\u540E\u5BBF\u4E3B\u4F1A\u7ED9\u53D1\u8D77\u4F1A\u8BDD\u6295\u9012\u4E00\u6B21\u56DE\u6267\u3002"
      };
    }
    if (outcome.kind === "aborted") {
      await ledger.updateRequest(requestId, { status: "accepted" }, { ifStatusIn: ["queued", "anchored"] });
      return { status: "accepted", request_id: requestId, to: target.id, note: "\u7B49\u5F85\u88AB\u4E2D\u65AD\uFF1B\u8BF7\u6C42\u4ECD\u4F1A\u7EE7\u7EED\uFF0C\u5B8C\u6210\u540E\u5BBF\u4E3B\u4F1A\u6295\u9012\u56DE\u6267\u3002" };
    }
    return { status: outcome.status, request_id: requestId, to: target.id, ...outcome.status === "completed" ? { reply: outcome.reply } : {}, ...outcome.reason ? { reason: outcome.reason } : {} };
  }
  function latestTurn(session) {
    try {
      const events = session.snapshotEvents ? session.snapshotEvents() : [];
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].type === "turn/start" && events[i].data?.turn !== void 0) return events[i].data.turn;
      }
    } catch {
    }
    return void 0;
  }
  function textBlocks(message) {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    return blocks.filter((block) => block && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n").trim();
  }
  async function onSessionEvent(session, event) {
    if (disposed) return;
    const sid = String(session.id);
    const key = sessionKey(sid);
    if (event.type === "turn/start") {
      currentTurns.set(sid, event.data?.turn);
      return;
    }
    if (event.type === "user/message") {
      const source = event.data?.source;
      if (source?.kind === "session-manager" && source.purpose === "request") {
        const request = await ledger.getRequest(source.requestId);
        if (!request || request.to !== key) return;
        if (!ACTIVE_REQUEST.has(request.status)) return;
        let turn2 = currentTurns.get(sid);
        if (turn2 === void 0) turn2 = latestTurn(session);
        if (turn2 === void 0) return;
        currentTurns.set(sid, turn2);
        if (request.status === "queued" || request.anchorTurn !== turn2) {
          await ledger.updateRequest(request.id, { status: request.status === "queued" ? "anchored" : request.status, anchorTurn: turn2 });
        }
      }
      return;
    }
    if (event.type === "assistant/message") {
      const turn2 = event.data?.turn ?? currentTurns.get(sid);
      const text = textBlocks(event.data?.message);
      if (turn2 !== void 0 && text) lastText.set(sid + "\0" + String(turn2), text);
      return;
    }
    if (event.type !== "turn/end") return;
    const turn = event.data?.turn ?? currentTurns.get(sid);
    const reason = event.data?.reason || {};
    let status = "failed";
    let summary = null;
    if (reason.kind === "completed") status = "completed";
    else if (reason.kind === "aborted") {
      status = "stopped";
      summary = "\u76EE\u6807\u5F53\u524D\u8F6E\u88AB\u505C\u6B62";
    } else if (reason.kind === "blocked") summary = "\u76EE\u6807\u8F6E\u6B21\u88AB\u963B\u6B62";
    else if (reason.kind === "error") summary = "\u76EE\u6807\u6267\u884C\u51FA\u9519" + (reason.error?.message ? "\uFF1A" + String(reason.error.message).slice(0, 240) : "");
    else if (reason.kind === "max-tokens") summary = "\u76EE\u6807\u8FBE\u5230\u6700\u5927\u8F93\u51FA\u957F\u5EA6";
    else if (reason.kind === "interrupted") summary = "\u76EE\u6807\u8F6E\u6B21\u88AB\u4E2D\u65AD";
    else if (reason.kind === "forked") summary = "\u76EE\u6807\u8F6E\u6B21\u5728\u5206\u53C9\u5904\u7ED3\u675F";
    else summary = "\u76EE\u6807\u8F6E\u6B21\u672A\u6B63\u5E38\u5B8C\u6210\uFF08" + asText(reason.kind || "unknown") + "\uFF09";
    const requests = (await ledger.listRequests()).filter((request) => request.to === key && request.anchorTurn === turn && (request.status === "anchored" || request.status === "accepted"));
    const reply = status === "completed" ? lastText.get(sid + "\0" + String(turn)) || "" : void 0;
    for (const request of requests) {
      const updated = await ledger.updateRequest(request.id, {
        status,
        finishedAt: Date.now(),
        reason: summary
      }, { ifStatusIn: ["anchored", "accepted"] });
      if (!updated.changed) continue;
      const waiter = waiters.get(request.id);
      if (waiter) {
        waiters.delete(request.id);
        waiter.resolve({ kind: "done", status, reply, reason: summary });
      } else {
        await sendReceipt(updated.request || request, status, reply, summary);
      }
    }
    currentTurns.delete(sid);
    for (const mapKey of [...lastText.keys()]) {
      if (mapKey.startsWith(sid + "\0") && mapKey.endsWith("\0" + String(turn))) lastText.delete(mapKey);
    }
  }
  async function syncAll() {
    if (disposed) return;
    if (syncPromise) {
      syncQueued = true;
      return syncPromise;
    }
    syncPromise = (async () => {
      do {
        syncQueued = false;
        const levels = await ledger.levels();
        let changed = false;
        for (const agent of ctx.agents.list()) {
          const sid = String(agent.session?.id);
          const level = isMainAgent(agent) ? levels.get(sessionKey(sid)) || "none" : "none";
          const names = level === "manage" ? MANAGE_NAMES : level === "contact" ? TASK_NAMES : [];
          const next = new Set(names);
          const prev = visible.get(agent);
          if (!sameSet(prev, next)) {
            visible.set(agent, next);
            changed = true;
          }
        }
        if (changed) {
          try {
            ctx.emit("tools/change");
          } catch (error) {
            logWarn("session-manager: tools/change", error);
          }
        }
      } while (syncQueued && !disposed);
    })().catch((error) => logWarn("session-manager: \u540C\u6B65\u5DE5\u5177\u53EF\u89C1\u6027\u5931\u8D25", error)).finally(() => {
      syncPromise = null;
    });
    return syncPromise;
  }
  let bridgeBusy = false;
  const publishedDsh = /* @__PURE__ */ new Set();
  async function drainDshMailbox() {
    let items;
    try {
      items = await listEnvelopes("dsh", process.env);
    } catch {
      return;
    }
    for (const item of items) {
      const env = item.envelope;
      if (!env || env.kind !== "request" && env.kind !== "receipt") continue;
      if (env.kind === "request" && !String(env.toId || "").startsWith("dsh:")) continue;
      if (env.kind === "receipt" && !String(env.toId || "").startsWith("dsh:")) continue;
      const hold = await claim("dsh", item.path);
      if (!hold) continue;
      let forwarded = false;
      try {
        const request = await ledger.getRequest(env.requestId);
        if (!request) {
          await hold.discard();
          continue;
        }
        if (env.kind === "request") {
          if (!ACTIVE_REQUEST.has(request.status)) {
            await hold.discard();
            continue;
          }
          const target = ctx.agents.get(rawIdOf(env.toId));
          if (!target || !isMainAgent(target)) {
            await hold.release();
            continue;
          }
          const relay = {
            id: randomUUID3(),
            role: "user",
            content: [{ type: "text", text: env.text }],
            source: {
              kind: "session-manager",
              form: "relay",
              purpose: "request",
              requestId: env.requestId,
              fromSessionId: env.fromId || request.from,
              fromTitle: request.fromTitle || ""
            }
          };
          await target.followup(relay);
          forwarded = true;
          await hold.discard();
        } else {
          const origin = ctx.agents.get(rawIdOf(env.toId));
          if (!origin || !isMainAgent(origin)) {
            await hold.release();
            continue;
          }
          const receipt = {
            id: randomUUID3(),
            role: "user",
            content: [{ type: "text", text: env.text }],
            source: {
              kind: "session-manager",
              form: "relay",
              purpose: "receipt",
              requestId: env.requestId,
              fromSessionId: env.fromId || request.to,
              fromTitle: request.toTitle || ""
            }
          };
          await origin.followup(receipt);
          forwarded = true;
          await ledger.updateRequest(env.requestId, { receiptSentAt: Date.now() });
          await hold.discard();
        }
      } catch (error) {
        if (forwarded) logWarn("session-manager: \u4FE1\u7BB1\u8F6C\u53D1\u540E\u6E05\u7406\u5931\u8D25 " + String(env.id || ""), error);
        else {
          try {
            await hold.release();
          } catch {
          }
          logWarn("session-manager: \u5904\u7406 DSH \u4FE1\u7BB1\u5931\u8D25 " + String(env.id || ""), error);
        }
      }
    }
  }
  async function tickBridge() {
    if (disposed || bridgeBusy) return;
    bridgeBusy = true;
    try {
      const live = /* @__PURE__ */ new Map();
      for (const agent of ctx.agents.list()) {
        if (!isMainAgent(agent) || !agent.session?.id) continue;
        const sid = String(agent.session.id);
        const id = sessionKey(sid);
        live.set(id, agent);
        try {
          await publishPresence({
            runtime: "dsh",
            id,
            rawId: sid,
            title: await titleOf(sid),
            cwd: agent.session.header?.cwd || "",
            live: true
          }, process.env);
          publishedDsh.add(id);
        } catch (error) {
          logWarn("session-manager: \u53D1\u5E03 DSH presence \u5931\u8D25", error);
        }
      }
      for (const id of [...publishedDsh]) {
        if (live.has(id)) continue;
        try {
          await removePresence("dsh", id, process.env);
        } catch {
        }
        publishedDsh.delete(id);
      }
      await drainDshMailbox();
    } catch (error) {
      logWarn("session-manager: bridge tick \u5931\u8D25", error);
    } finally {
      bridgeBusy = false;
    }
  }
  async function authorized(exec, minimum) {
    const agent = exec?.agent;
    if (!agent || !agent.session?.id) return { error: fail("\u6CA1\u6709\u53EF\u8BC6\u522B\u7684\u8C03\u7528\u4F1A\u8BDD\u3002") };
    if (!isMainAgent(agent)) return { error: fail("\u53EA\u6709\u4E3B\u4F1A\u8BDD\u53EF\u4EE5\u4F7F\u7528\u4F1A\u8BDD\u7BA1\u7406\uFF1B\u5B50 Agent \u4E0D\u7EE7\u627F\u6B64\u6388\u6743\u3002") };
    const actorKey = sessionKey(agent.session.id);
    const level = await ledger.levelOf(actorKey);
    const ok = minimum === "manage" ? level === "manage" : level === "contact" || level === "manage";
    if (!ok) {
      return { error: fail("\u5F53\u524D\u4F1A\u8BDD\u6CA1\u6709" + (minimum === "manage" ? "\u300C\u7BA1\u7406\u300D" : "\u300C\u8054\u7EDC\u300D\u6216\u300C\u7BA1\u7406\u300D") + "\u6388\u6743\u3002\u9700\u8981\u7528\u6237\u6388\u6743\uFF0C\u6216\u7531\u6709\u6548\u7BA1\u7406\u4F1A\u8BDD\u8F6C\u6388\u3002") };
    }
    return { agent, actorKey, level };
  }
  async function taskHandler(args, exec) {
    const auth = await authorized(exec, "contact");
    if (auth.error) return auth.error;
    if (!isPlainObject(args)) return fail("\u53C2\u6570\u5FC5\u987B\u662F\u5BF9\u8C61\u3002");
    const extra = extraFields(args, ["to", "message", "expect_reply", "workspace"]);
    if (extra.length) return fail("\u4E0D\u8BA4\u8BC6\u7684\u5B57\u6BB5\uFF1A" + extra.join(", "));
    if (typeof args.to !== "string" || !args.to.trim()) return fail("\u7F3A\u5C11 to\uFF1A\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\u3002");
    if (typeof args.message !== "string" || !args.message.trim()) return fail("\u7F3A\u5C11 message\uFF1A\u8981\u8BF7\u76EE\u6807\u505A\u7684\u5177\u4F53\u4E8B\u60C5\u6216\u8981\u544A\u77E5\u7684\u6D88\u606F\u3002");
    if (args.expect_reply !== void 0 && typeof args.expect_reply !== "boolean") return fail("expect_reply \u5FC5\u987B\u662F true \u6216 false\u3002");
    if (args.workspace !== void 0 && typeof args.workspace !== "string") return fail("workspace \u5FC5\u987B\u662F\u5DE5\u4F5C\u533A\u540D\u6216\u8DEF\u5F84\u5B57\u7B26\u4E32\u3002");
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
    if (!resolved.ok) return resolved.out;
    const target = resolved.record;
    if (target.id === auth.actorKey) return fail("\u4E0D\u80FD\u628A session_task \u53D1\u7ED9\u81EA\u5DF1\uFF1B\u8BF7\u76F4\u63A5\u6267\u884C\u3002");
    if (target.archived) return { status: "unreachable", reason: "\u76EE\u6807\u5DF2\u5F52\u6863\uFF1B\u5F52\u6863\u4F1A\u8BDD\u4E0D\u63A5\u65B0\u4EFB\u52A1\u3002", to: target.id };
    if (target.runtime !== "claude" && (!ctx.agents.get(target.rawId) || !isMainAgent(ctx.agents.get(target.rawId)))) {
      return { status: "unreachable", to: target.id, reason: "\u76EE\u6807\u5F53\u524D\u6CA1\u6709\u6D3B\u8FDB\u7A0B\u3002\u53EF\u4EE5\u5148\u7528 session_manage \u7684 resume \u6062\u590D\uFF08\u4FDD\u7559\u6388\u6743\uFF09\uFF0C\u518D\u53D1\u4EFB\u52A1\u3002" };
    }
    return await deliverRequest({ agent: auth.agent, target, message: args.message, expectReply: args.expect_reply !== false, signal: exec.signal });
  }
  async function manageList(args, auth) {
    let runtime = args.runtime === void 0 ? "" : norm(args.runtime);
    if (runtime && runtime !== "dsh" && runtime !== "claude" && runtime !== "all") {
      return { status: "unsupported", reason: "runtime \u53EA\u80FD\u662F dsh\u3001claude \u6216 all\u3002" };
    }
    let records = await getMainRecords();
    if (runtime === "dsh" || runtime === "claude") records = records.filter((record) => record.runtime === runtime);
    if (!args.include_archived) records = records.filter((record) => !record.archived);
    if (args.workspace !== void 0) records = records.filter((record) => workspaceMatches(record, args.workspace));
    if (args.query !== void 0) {
      const q = norm(args.query);
      records = records.filter((record) => [record.id, record.title, record.workspace, record.cwd].some((value) => norm(value).includes(q)));
    }
    const levels = await ledger.levels();
    const total = records.length;
    const shown = records.slice(0, 50).map((record) => publicSession(record, levels.get(record.id)));
    return {
      status: "completed",
      your_access: auth.level,
      sessions: shown,
      total,
      ...total > shown.length ? { truncated: true, hint: "\u53EA\u663E\u793A\u524D 50 \u6761\uFF0C\u8BF7\u52A0 query \u6216 workspace \u7F29\u5C0F\u8303\u56F4\u3002" } : {}
    };
  }
  async function manageStatus(args) {
    if (typeof args.to !== "string" || !args.to.trim()) return fail("\u7F3A\u5C11 to\u3002");
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
    if (!resolved.ok) return resolved.out;
    const record = resolved.record;
    const requests = (await ledger.listRequests()).filter((request) => request.to === record.id);
    const pending = requests.filter((request) => ACTIVE_REQUEST.has(request.status)).map(publicRequest);
    const level = await ledger.levelOf(record.id);
    return {
      status: "completed",
      session: publicSession(record, level),
      pending_requests: pending,
      ...record.archived ? { note: "\u76EE\u6807\u5DF2\u5F52\u6863\uFF0C\u4E0D\u63A5\u65B0\u4EFB\u52A1\uFF1B\u53EF unarchive \u540E\u518D\u7528\u3002" } : {}
    };
  }
  async function manageCreate(args, auth, exec) {
    if (args.runtime !== void 0 && String(args.runtime).toLowerCase() !== "dsh") {
      return { status: "unsupported", reason: "\u5F53\u524D profile \u53EA\u63A5\u5165 DSH\uFF1B\u5C1A\u672A\u5B89\u88C5 runtime " + String(args.runtime) + " \u7684\u9002\u914D\u5668\u3002" };
    }
    for (const field of ["title", "mode", "permission", "model", "provider", "reasoning_effort", "message", "workspace"]) {
      if (args[field] !== void 0 && typeof args[field] !== "string") return fail(field + " \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u3002");
    }
    if (args.expect_reply !== void 0 && typeof args.expect_reply !== "boolean") return fail("expect_reply \u5FC5\u987B\u662F true \u6216 false\u3002");
    if (args.message !== void 0 && !args.message.trim()) return fail("message \u4E0D\u80FD\u4E3A\u7A7A\u5B57\u7B26\u4E32\u3002");
    const wsRes = await resolveWorkspaceForCreate(args.workspace, auth.agent);
    if (!wsRes.ok) return wsRes.out;
    const workspace = wsRes.workspace;
    let modeId = null;
    if (args.mode !== void 0) {
      const wanted = args.mode.trim();
      let presets = [];
      try {
        presets = await ctx.agentPresets.list();
      } catch (error) {
        return fail("\u8BFB\u53D6\u6A21\u5F0F\u76EE\u5F55\u5931\u8D25\uFF1A" + errorText(error));
      }
      const found = presets.find((preset) => preset.id === wanted) || presets.find((preset) => preset.name === wanted);
      if (!found) return { status: "unsupported", reason: "\u6CA1\u6709\u8FD9\u4E2A DSH \u6A21\u5F0F\uFF08agent preset\uFF09\uFF1A" + wanted + "\u3002\u53EF\u9009\uFF1A" + presets.filter((p) => !p.broken).map((p) => p.id).join(", ") };
      if (found.broken) return { status: "needs_user", reason: "\u6A21\u5F0F " + found.id + " \u5F53\u524D\u4E0D\u53EF\u7528\uFF08broken\uFF09\uFF0C\u4E0D\u80FD\u521B\u5EFA\u3002" };
      modeId = found.id;
    }
    const names = [...ctx.permissionPresets.names];
    const defaultPreset = ctx.permissionPresets.defaultPreset;
    const requestedPermission = args.permission === void 0 ? defaultPreset : args.permission.trim();
    if (!names.includes(requestedPermission)) {
      return fail("\u6CA1\u6709\u8FD9\u4E2A\u6267\u884C\u6743\u9650 preset\uFF1A" + requestedPermission + "\u3002\u53EF\u9009\uFF1A" + names.join(", "));
    }
    const callerPermission = ctx.permissionPresets.current(auth.agent.session);
    let callerSpec;
    try {
      callerSpec = ctx.permissionPresets.resolve(callerPermission);
    } catch {
      return { status: "needs_user", reason: "\u65E0\u6CD5\u786E\u5B9A\u5F53\u524D\u4F1A\u8BDD\u7684\u6267\u884C\u6743\u9650\u8FB9\u754C\uFF08\u5F53\u524D\u503C " + callerPermission + "\uFF09\uFF0C\u4E0D\u80FD\u5B89\u5168\u521B\u5EFA\u65B0\u4F1A\u8BDD\u3002" };
    }
    let requestedSpec;
    try {
      requestedSpec = ctx.permissionPresets.resolve(requestedPermission);
    } catch (error) {
      return { status: "needs_user", reason: "\u65E0\u6CD5\u89E3\u6790\u6267\u884C\u6743\u9650 " + requestedPermission + "\uFF1A" + errorText(error) };
    }
    if (!permissionWithin(callerSpec, requestedSpec)) {
      return {
        status: "needs_user",
        reason: "\u8BF7\u6C42\u7684\u6267\u884C\u6743\u9650\uFF08" + requestedPermission + "\uFF09\u9AD8\u4E8E\u5F53\u524D\u4F1A\u8BDD\u81EA\u5DF1\u7684\u6267\u884C\u6743\u9650\uFF08" + callerPermission + "\uFF09\uFF1B\u4E0D\u80FD\u501F\u65B0\u5EFA\u4F1A\u8BDD\u63D0\u6743\u3002\u53EF\u4EE5\u5148\u964D\u4F4E permission\uFF0C\u6216\u7531\u7528\u6237\u8C03\u6574\u540E\u91CD\u8BD5\u3002",
        caller_permission: callerPermission,
        requested_permission: requestedPermission
      };
    }
    const requested = { runtime: "dsh", workspace: workspace.path };
    for (const field of ["title", "mode", "permission", "model", "provider", "reasoning_effort"]) {
      if (args[field] !== void 0) requested[field] = args[field];
    }
    let created;
    try {
      created = await ctx.sessionController.create({ workspaceId: workspace.id, ...modeId ? { agentPreset: modeId } : {} });
    } catch (error) {
      return fail("\u521B\u5EFA\u4F1A\u8BDD\u5931\u8D25\uFF1A" + errorText(error));
    }
    const sessionId = created?.sessionId;
    if (!sessionId) return { status: "failed", reason: "\u5BBF\u4E3B\u521B\u5EFA\u63A5\u53E3\u6CA1\u6709\u8FD4\u56DE sessionId\u3002" };
    const targetId = sessionKey(sessionId);
    const rawId = String(sessionId);
    let createdAgent = ctx.agents.get(rawId);
    if (!createdAgent) {
      try {
        const found = await ctx.sessionController.resolveAgent(rawId);
        if (found?.agent) createdAgent = found.agent;
      } catch {
      }
    }
    if (!createdAgent) {
      return { status: "failed", reason: "\u4F1A\u8BDD\u5DF2\u521B\u5EFA\uFF0C\u4F46\u8FD8\u6CA1\u6709\u6D3B Agent\uFF0C\u65E0\u6CD5\u7EE7\u7EED\u5E94\u7528\u8BBE\u7F6E\u3002", session_id: targetId, requested };
    }
    const actual = { runtime: "dsh", workspace: workspace.path, workspace_id: String(workspace.id) };
    try {
      if (args.permission !== void 0) {
        ctx.permissionPresets.setPreset({ sessionId: rawId, preset: requestedPermission });
        const actualPermission = ctx.permissionPresets.current(createdAgent.session);
        actual.permission = actualPermission;
        if (actualPermission !== requestedPermission) {
          return { status: "failed", reason: "\u6267\u884C\u6743\u9650\u8981\u6C42 " + requestedPermission + "\uFF0C\u5B9E\u9645\u4E3A " + actualPermission + "\u3002", session_id: targetId, requested, actual };
        }
      } else {
        actual.permission = ctx.permissionPresets.current(createdAgent.session);
      }
      if (args.mode !== void 0) {
        actual.mode = ctx.agentPresets.presetForSession(createdAgent.session) || created.agentPreset || null;
        if (actual.mode !== modeId) {
          return { status: "failed", reason: "\u6A21\u5F0F\u8981\u6C42 " + modeId + "\uFF0C\u5B9E\u9645\u4E3A " + String(actual.mode) + "\u3002", session_id: targetId, requested, actual };
        }
      } else {
        actual.mode = ctx.agentPresets.presetForSession(createdAgent.session) || created.agentPreset || null;
      }
      if (args.provider !== void 0 || args.model !== void 0 || args.reasoning_effort !== void 0) {
        const base = createdAgent.model?.current?.() || ctx.agentDefaultModel?.currentSelection?.() || {};
        const provider = args.provider !== void 0 ? args.provider.trim() : base.provider;
        const model = args.model !== void 0 ? args.model.trim() : base.model;
        if (!provider || !model) return { status: "failed", reason: "\u53EA\u7ED9\u51FA\u4E86\u90E8\u5206\u6A21\u578B\u9009\u9879\uFF0C\u4E14\u5BBF\u4E3B\u6CA1\u6709\u53EF\u7528\u7684\u9ED8\u8BA4 provider/model \u53EF\u8865\u9F50\uFF1B\u6CA1\u6709\u5E94\u7528\u6A21\u578B\u66F4\u6539\u3002", session_id: targetId, requested, actual };
        if (args.provider !== void 0 && args.model === void 0 && base.provider !== provider) {
          return { status: "unsupported", reason: "\u6362 provider \u65F6\u5FC5\u987B\u540C\u65F6\u7ED9 model\uFF1B\u6CA1\u6709\u53EF\u4EE5\u63A8\u65AD\u7684\u9ED8\u8BA4\u6A21\u578B\u3002", session_id: targetId, requested, actual };
        }
        await ctx.sessionController.selectModel({
          sessionId: rawId,
          provider,
          model,
          ...args.reasoning_effort !== void 0 ? { reasoningEffort: args.reasoning_effort } : {}
        });
      }
      const selected = createdAgent.model?.current?.() || null;
      if (selected) actual.model = selected.model ? selected.model : void 0;
      if (selected) {
        if (selected.provider) actual.provider = selected.provider;
      }
      if (selected && selected.reasoningEffort !== void 0) actual.reasoning_effort = selected.reasoningEffort;
      if (selected && selected.model === void 0) delete actual.model;
      if (selected && selected.provider === void 0) delete actual.provider;
      if (args.title !== void 0) {
        const renamed = await ctx.sessionController.rename({ sessionId: rawId, title: args.title.trim() });
        actual.title = renamed?.title ?? await titleOf(rawId);
      } else {
        actual.title = await titleOf(rawId) || null;
      }
    } catch (error) {
      return { status: "failed", reason: "\u4F1A\u8BDD\u5DF2\u521B\u5EFA\uFF0C\u4F46\u5E94\u7528\u90E8\u5206\u8BBE\u7F6E\u5931\u8D25\uFF1A" + errorText(error), session_id: targetId, requested, actual };
    }
    const meta = { session_id: targetId, requested, actual };
    if (args.message !== void 0) {
      const record = {
        rawId,
        id: targetId,
        title: actual.title || "",
        runtime: "dsh",
        workspace: workspace.title || basename(workspace.path),
        workspaceId: String(workspace.id),
        workspacePath: workspace.path,
        live: true,
        running: false,
        archived: false
      };
      const outcome = await deliverRequest({ agent: auth.agent, target: record, message: args.message, expectReply: args.expect_reply !== false, signal: exec.signal });
      if (outcome.status === "completed") {
        const refreshed = await titleOf(rawId);
        if (refreshed) {
          actual.title = refreshed;
          meta.actual = actual;
        }
      }
      await syncAll();
      return { ...meta, ...outcome };
    }
    await syncAll();
    return { status: "completed", ...meta };
  }
  async function manageStop(args) {
    if (typeof args.to !== "string" || !args.to.trim()) return fail("\u7F3A\u5C11 to\u3002");
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
    if (!resolved.ok) return resolved.out;
    const target = resolved.record;
    if (target.runtime === "claude") {
      return { status: "unsupported", to: target.id, reason: "DSH \u4FA7\u5C1A\u672A\u63A5\u5165\u505C\u6B62 Claude Code \u4F1A\u8BDD\u5F53\u524D\u8F6E\u7684\u53D7\u652F\u6301\u63A5\u53E3\uFF1B\u6CA1\u6709\u6267\u884C\u4EFB\u4F55\u64CD\u4F5C\u3002" };
    }
    const targetAgent = ctx.agents.get(target.rawId);
    if (!targetAgent) return { status: "completed", to: target.id, stopped: false, reason: "\u76EE\u6807\u5F53\u524D\u6CA1\u6709\u6D3B\u8FDB\u7A0B\u3002" };
    const requests = (await ledger.listRequests()).filter((request) => request.to === target.id && ACTIVE_REQUEST.has(request.status));
    const runningNow = targetAgent.status === "running";
    let stopped = false;
    if (runningNow || requests.length > 0) {
      try {
        await targetAgent.cancel({ kind: "user" });
      } catch (error) {
        return fail("\u505C\u6B62\u76EE\u6807\u5931\u8D25\uFF1A" + errorText(error));
      }
      stopped = true;
    }
    const now = Date.now();
    let stoppedRequests = 0;
    for (const request of requests) {
      const updated = await ledger.updateRequest(request.id, { status: "stopped", finishedAt: now, reason: "\u76EE\u6807\u5F53\u524D\u8F6E\u88AB\u505C\u6B62" }, { ifStatusIn: ["queued", "anchored", "accepted"] });
      if (!updated.changed) continue;
      stoppedRequests += 1;
      const waiter = waiters.get(request.id);
      if (waiter) {
        waiters.delete(request.id);
        waiter.resolve({ kind: "done", status: "stopped", reply: void 0, reason: "\u76EE\u6807\u5F53\u524D\u8F6E\u88AB\u505C\u6B62" });
      } else {
        await sendReceipt(updated.request || request, "stopped", void 0, "\u76EE\u6807\u5F53\u524D\u8F6E\u88AB\u505C\u6B62");
      }
    }
    return { status: "completed", to: target.id, stopped, stopped_requests: stoppedRequests, ...stopped ? {} : { reason: "\u76EE\u6807\u5F53\u524D\u6CA1\u6709\u8FD0\u884C\u4E2D\u7684\u8F6E\u6B21\u6216\u5F85\u529E\u8BF7\u6C42\u3002" } };
  }
  async function manageResume(args) {
    if (typeof args.to !== "string" || !args.to.trim()) return fail("\u7F3A\u5C11 to\u3002");
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
    if (!resolved.ok) return resolved.out;
    const target = resolved.record;
    if (target.runtime === "claude") {
      return { status: "unsupported", to: target.id, reason: "DSH \u4FA7\u5C1A\u672A\u63A5\u5165\u6062\u590D Claude Code \u4F1A\u8BDD\u7684\u63A5\u53E3\uFF1B\u6CA1\u6709\u6267\u884C\u4EFB\u4F55\u64CD\u4F5C\u3002" };
    }
    if (target.archived) return { status: "needs_user", to: target.id, reason: "\u76EE\u6807\u5DF2\u5F52\u6863\uFF1B\u8BF7\u5148 session_manage action=unarchive\uFF0C\u518D resume\u3002" };
    if (ctx.agents.get(target.rawId) || target.live) return { status: "failed", to: target.id, reason: "\u8BE5\u4F1A\u8BDD\u5DF2\u6709\u6D3B\u8FDB\u7A0B\uFF08\u53EF\u80FD\u6709\u4EBA\u6B63\u5728\u7528\uFF09\uFF0C\u4E0D\u80FD\u91CD\u590D\u6062\u590D\u3002" };
    let result;
    try {
      result = await ctx.sessionController.resolveAgent(target.rawId);
    } catch (error) {
      return fail("\u6062\u590D\u5931\u8D25\uFF1A" + errorText(error));
    }
    if (result?.agent) {
      await syncAll();
      return { status: "completed", to: target.id, resumed: true, note: "\u5DF2\u6062\u590D\u4F46\u672A\u53D1\u9001\u4EFB\u4F55\u6D88\u606F\uFF1B\u539F\u4F1A\u8BDD ID \u4E0E\u6388\u6743\u4FDD\u7559\u3002" };
    }
    const code = result?.error?.code || "";
    const reason = result?.error?.message || code || "\u5BBF\u4E3B\u6CA1\u6709\u8FD4\u56DE\u6D3B Agent";
    if (code === "session/agent-busy" || code === "session/writer-held") return { status: "needs_user", to: target.id, reason: "\u4F1A\u8BDD\u8FD8\u88AB\u5176\u4ED6\u6D3B\u8FDB\u7A0B\u6301\u6709\uFF0C\u4E0D\u80FD\u5E76\u53D1\u6062\u590D\uFF1A" + String(reason) };
    if (code === "session/not-found") return { status: "unreachable", to: target.id, reason: "\u627E\u4E0D\u5230\u4F1A\u8BDD\uFF1A" + String(reason) };
    return { status: "failed", to: target.id, reason: "\u6062\u590D\u5931\u8D25\uFF1A" + String(reason) };
  }
  async function manageArchive(args, unarchive) {
    if (typeof args.to !== "string" || !args.to.trim()) return fail("\u7F3A\u5C11 to\u3002");
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
    if (!resolved.ok) return resolved.out;
    const target = resolved.record;
    if (target.runtime === "claude") {
      return { status: "unsupported", to: target.id, reason: "DSH \u4FA7\u5C1A\u672A\u63A5\u5165 Claude Code \u7684\u5F52\u6863\u63A5\u53E3\uFF1B\u6CA1\u6709\u6267\u884C\u4EFB\u4F55\u64CD\u4F5C\u3002" };
    }
    if (unarchive) {
      if (!target.archived) return { status: "completed", to: target.id, archived: false, note: "\u76EE\u6807\u672C\u6765\u6CA1\u6709\u5F52\u6863\u3002" };
      try {
        await ctx.workspaceRegistry.unarchiveSession(target.rawId);
      } catch (error) {
        return fail("\u53D6\u6D88\u5F52\u6863\u5931\u8D25\uFF1A" + errorText(error));
      }
      return { status: "completed", to: target.id, archived: false };
    }
    if (target.archived) return { status: "completed", to: target.id, archived: true, note: "\u76EE\u6807\u5DF2\u5F52\u6863\u3002" };
    const pending = (await ledger.listRequests()).filter((request) => request.to === target.id && ACTIVE_REQUEST.has(request.status));
    const targetAgent = ctx.agents.get(target.rawId);
    if (pending.length > 0 || targetAgent?.status === "running") {
      return { status: "needs_user", to: target.id, reason: "\u76EE\u6807\u6709\u6D3B\u52A8\u6216\u5F85\u529E\u8BF7\u6C42\uFF1B\u4E0D\u9759\u9ED8\u505C\u6B62\u6216\u5F52\u6863\u3002\u8BF7\u5148\u51B3\u5B9A\u662F\u5426 session_manage action=stop\u3002", pending_requests: pending.length };
    }
    try {
      await ctx.workspaceRegistry.archiveSession(target.rawId);
    } catch (error) {
      if (error?.name === "WorkspaceActiveSessionError") {
        return { status: "needs_user", to: target.id, reason: "\u5BBF\u4E3B\u62A5\u544A\u76EE\u6807\u4ECD\u6709\u6D3B\u52A8\uFF0C\u672A\u5F52\u6863\uFF1A" + errorText(error) };
      }
      return fail("\u5F52\u6863\u5931\u8D25\uFF1A" + errorText(error));
    }
    return { status: "completed", to: target.id, archived: true, note: "\u5F52\u6863\u53EF\u9006\uFF0C\u4E0D\u9500\u6BC1\u8BB0\u5F55\uFF0C\u539F\u6388\u6743\u4FDD\u7559\u3002" };
  }
  async function manageGrant(args, auth) {
    if (typeof args.to !== "string" || !args.to.trim()) return fail("\u7F3A\u5C11 to\u3002");
    if (args.level !== "contact" && args.level !== "manage") return fail("level \u5FC5\u987B\u662F contact \u6216 manage\u3002");
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
    if (!resolved.ok) return resolved.out;
    const target = resolved.record;
    if (target.id === auth.actorKey) return fail("\u4E0D\u80FD\u7ED9\u81EA\u5DF1\u6388\u4E88\u6216\u6539\u53D8\u81EA\u5DF1\u7684\u6388\u6743\u3002");
    try {
      const result = await ledger.grantBySession({ from: auth.actorKey, to: target.id, level: args.level, sourceSession: auth.actorKey });
      const grants = await ledger.listGrants({ target: target.id });
      const grant = grants.find((entry) => entry.id === result.grant.id) || null;
      await syncAll();
      return { status: "completed", changed: result.changed, target: target.id, level: args.level, grant };
    } catch (error) {
      if (error?.code === "NOT_MANAGER") return fail("\u53EA\u6709\u4ECD\u7136\u6709\u6548\u7684\u300C\u7BA1\u7406\u300D\u4F1A\u8BDD\u624D\u80FD\u6388\u6743\u3002");
      if (error?.code === "SELF_GRANT") return fail("\u4E0D\u80FD\u7ED9\u81EA\u5DF1\u6388\u4E88\u6216\u6539\u53D8\u81EA\u5DF1\u7684\u6388\u6743\u3002");
      return fail("\u6388\u6743\u5931\u8D25\uFF1A" + errorText(error));
    }
  }
  async function manageRevoke(args, auth) {
    if (typeof args.to !== "string" || !args.to.trim()) return fail("\u7F3A\u5C11 to\u3002");
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
    if (!resolved.ok) return resolved.out;
    const target = resolved.record;
    try {
      const result = await ledger.revokeBySession({ from: auth.actorKey, to: target.id });
      await syncAll();
      return { status: "completed", target: target.id, revoked: result.revoked, note: "\u53EA\u64A4\u56DE\u4F60\u81EA\u5DF1\u53D1\u7ED9\u8BE5\u76EE\u6807\u7684\u6388\u6743\uFF1B\u4F9D\u8D56\u5B83\u7684\u8F6C\u6388\u4E5F\u968F\u6765\u6E90\u5931\u6548\u3002\u7528\u6237\u6388\u6743\u4E0D\u53D7\u5F71\u54CD\u3002" };
    } catch (error) {
      if (error?.code === "NO_GRANT") return fail("\u4F60\u6CA1\u6709\u7531\u81EA\u5DF1\u53D1\u7ED9\u8BE5\u76EE\u6807\u7684\u751F\u6548\u6388\u6743\u53EF\u64A4\u56DE\uFF1B\u7528\u6237\u7684\u6388\u6743\u548C\u5176\u4ED6\u6765\u6E90\u7684\u6388\u6743\u4E0D\u80FD\u7531\u4F60\u64A4\u3002");
      return fail("\u64A4\u56DE\u5931\u8D25\uFF1A" + errorText(error));
    }
  }
  async function manageListAccess(args) {
    let targetKey;
    if (args.to !== void 0) {
      const resolved = await resolveTarget({ to: args.to, workspace: args.workspace });
      if (!resolved.ok) return resolved.out;
      targetKey = resolved.record.id;
    }
    const grants = await ledger.listGrants({ target: targetKey });
    const levels = await ledger.levels();
    if (targetKey !== void 0) return { status: "completed", target: targetKey, effective_level: levels.get(targetKey) || "none", grants };
    return { status: "completed", grants, effective_levels: Object.fromEntries(levels) };
  }
  async function manageHandler(args, exec) {
    const auth = await authorized(exec, "manage");
    if (auth.error) return auth.error;
    if (!isPlainObject(args)) return fail("\u53C2\u6570\u5FC5\u987B\u662F\u5BF9\u8C61\u3002");
    if (typeof args.action !== "string") return fail("\u7F3A\u5C11 action\u3002");
    const action = args.action;
    const allowedByAction = {
      list: ["action", "query", "workspace", "runtime", "include_archived"],
      status: ["action", "to", "workspace"],
      create: ["action", "runtime", "workspace", "title", "mode", "permission", "model", "provider", "reasoning_effort", "message", "expect_reply"],
      stop: ["action", "to", "workspace"],
      resume: ["action", "to", "workspace"],
      archive: ["action", "to", "workspace"],
      unarchive: ["action", "to", "workspace"],
      delete: ["action", "to", "workspace"],
      grant: ["action", "to", "level", "workspace"],
      revoke: ["action", "to", "workspace"],
      list_access: ["action", "to", "workspace"]
    };
    if (!allowedByAction[action]) return fail("\u672A\u77E5 action\uFF1A" + action + "\u3002\u53EF\u9009\uFF1A" + Object.keys(allowedByAction).join(", "));
    const extra = extraFields(args, allowedByAction[action]);
    if (extra.length) return fail("action " + action + " \u4E0D\u63A5\u53D7\u7684\u5B57\u6BB5\uFF1A" + extra.join(", "));
    if (args.workspace !== void 0 && typeof args.workspace !== "string") return fail("workspace \u5FC5\u987B\u662F\u5DE5\u4F5C\u533A\u540D\u6216\u8DEF\u5F84\u5B57\u7B26\u4E32\u3002");
    if (args.action === "delete") {
      return { status: "unsupported", reason: "\u5F53\u524D DSH \u5BBF\u4E3B\u6CA1\u6709\u5DF2\u786E\u8BA4\u7684\u5B98\u65B9\u5220\u9664\u4F1A\u8BDD\u63A5\u53E3\uFF1B\u672C\u63D2\u4EF6\u4E0D\u5220\u9664\u4F1A\u8BDD\u6587\u4EF6\u3001\u7D22\u5F15\u6216\u65E5\u5FD7\u3002\u5F52\u6863\u662F\u53E6\u4E00\u4E2A\u53EF\u9006\u52A8\u4F5C\u3002" };
    }
    switch (action) {
      case "list":
        return await manageList(args, auth);
      case "status":
        return await manageStatus(args);
      case "create":
        return await manageCreate(args, auth, exec);
      case "stop":
        return await manageStop(args);
      case "resume":
        return await manageResume(args);
      case "archive":
        return await manageArchive(args, false);
      case "unarchive":
        return await manageArchive(args, true);
      case "grant":
        return await manageGrant(args, auth);
      case "revoke":
        return await manageRevoke(args, auth);
      case "list_access":
        return await manageListAccess(args);
      default:
        return fail("\u672A\u77E5 action\u3002");
    }
  }
  const outputShape = {
    schema: { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: true },
    render(_args, value) {
      return [{ type: "text", text: safeJson(value) }];
    }
  };
  const sessionTask = {
    name: "session_task",
    description: "\u5411\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\uFF08DSH \u6216\u5DF2\u63A5\u5165\u7684 Claude Code\uFF0C\u53EF\u8DE8\u5DE5\u4F5C\u533A\uFF09\u53D1\u4E00\u6761\u5177\u4F53\u8BF7\u6C42\u6216\u544A\u77E5\u3002to \u7528\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\uFF1B\u7ED3\u679C\u6A21\u7CCA\u4F1A\u8FD4\u56DE candidates \u4E14\u4E0D\u53D1\u9001\u3002expect_reply \u9ED8\u8BA4 true\uFF1ADSH \u76EE\u6807\u672C\u8F6E\u7ED3\u675F\u53EF\u76F4\u63A5\u8FD4\u56DE\u6700\u7EC8\u7B54\u590D\uFF1B\u8D85\u65F6\u6216\u8DE8\u5BBF\u4E3B\u65F6\u8FD4\u56DE accepted \u548C request_id\uFF0C\u4E0D\u7528\u8F6E\u8BE2\u6216\u91CD\u53D1\uFF0C\u5BBF\u4E3B\u4F1A\u9001\u4E00\u6B21\u53EF\u89C1\u56DE\u6267\u3002expect_reply=false \u6295\u9012\u6210\u529F\u5373 delivered\u3002",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: "\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID\uFF08\u5982 dsh:...\uFF09\u6216\u552F\u4E00\u6807\u9898\u3002" },
        message: { type: "string", description: "\u8981\u8BF7\u76EE\u6807\u505A\u7684\u5177\u4F53\u4E8B\u60C5\u6216\u8981\u544A\u77E5\u7684\u6D88\u606F\u3002" },
        expect_reply: { type: "boolean", description: "\u662F\u5426\u7B49\u5F85\u76EE\u6807\u7684\u6700\u7EC8\u7B54\u590D\uFF1B\u9ED8\u8BA4 true\u3002" },
        workspace: { type: "string", description: "\u53EF\u9009\uFF1A\u7528\u5DE5\u4F5C\u533A\u540D\u6216\u8DEF\u5F84\u7F29\u5C0F\u6309\u6807\u9898\u5339\u914D\u7684\u8303\u56F4\u3002" }
      },
      required: ["to", "message"],
      additionalProperties: false
    },
    output: outputShape,
    execute: async (args, exec) => {
      try {
        return lossless(await taskHandler(args, exec));
      } catch (error) {
        logWarn("session-manager: session_task \u5931\u8D25", error);
        return lossless(fail(errorText(error)));
      }
    }
  };
  const sessionManage = {
    name: "session_manage",
    description: "\u7BA1\u7406\u5DF2\u6388\u6743\u7ED9\u4F60\u7684\u4E3B\u4F1A\u8BDD\uFF08DSH \u6216\u5DF2\u63A5\u5165\u7684 Claude Code\uFF09\uFF1B\u4E00\u6B21\u53EA\u505A\u4E00\u4E2A action\u3002list \u53EF\u6309 query/workspace/runtime \u67E5\u4E3B\u4F1A\u8BDD\uFF08include_archived \u53EF\u542B\u5F52\u6863\uFF09\uFF1Bstatus(to)\uFF1Bcreate \u53EA\u652F\u6301 DSH\uFF0C\u53EF\u4E00\u6B21\u7ED9 workspace\u3001title\u3001mode\u3001permission\u3001model\u3001provider\u3001reasoning_effort\uFF0C\u5E76\u53EF\u9644 message \u53D1\u9996\u6761\u8BF7\u6C42\uFF1Bstop/resume/archive/unarchive \u7684 Claude \u4FA7\u5C1A\u672A\u63A5\u5165\uFF0C\u4F1A\u660E\u786E\u8FD4\u56DE unsupported\uFF1Bdelete \u5F53\u524D\u4E0D\u652F\u6301\uFF1Bgrant(to,level=contact|manage)\u3001revoke(to) \u53EA\u52A8\u81EA\u5DF1\u53D1\u51FA\u7684\u6388\u6743\u3001list_access \u5747\u53EF\u8DE8\u5BBF\u4E3B\u3002\u4E0D\u80FD\u6539\u5DF2\u6709\u4F1A\u8BDD\u7684\u8BBE\u7F6E\u3002",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "status", "create", "stop", "resume", "archive", "unarchive", "delete", "grant", "revoke", "list_access"] },
        to: { type: "string", description: "\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\uFF08\u5927\u591A\u6570 action \u5FC5\u586B\uFF09\u3002" },
        workspace: { type: "string", description: "\u5DE5\u4F5C\u533A\u540D\u6216\u8DEF\u5F84\uFF1A\u6309\u6807\u9898\u5339\u914D\u76EE\u6807\u65F6\u4F5C\u9650\u5B9A\uFF1Blist \u65F6\u4F5C\u7B5B\u9009\uFF1Bcreate \u65F6\u6307\u5B9A\u65B0\u4F1A\u8BDD\u6240\u5728\u5DE5\u4F5C\u533A\u3002" },
        query: { type: "string", description: "list\uFF1A\u6309\u6807\u9898\u3001ID \u6216\u5DE5\u4F5C\u533A\u7B5B\u9009\u7684\u5B50\u4E32\u3002" },
        runtime: { type: "string", description: "list\uFF1Adsh\u3001claude \u6216 all\uFF1Bcreate\uFF1A\u76EE\u524D\u53EA\u652F\u6301 dsh\uFF0C\u5176\u4ED6 runtime \u8FD4\u56DE unsupported\u3002" },
        include_archived: { type: "boolean", description: "list\uFF1A\u662F\u5426\u4E5F\u5217\u51FA\u5DF2\u5F52\u6863\u4F1A\u8BDD\u3002" },
        title: { type: "string", description: "create\uFF1A\u65B0\u4F1A\u8BDD\u6807\u9898\u3002" },
        mode: { type: "string", description: "create\uFF1ADSH \u7684 agent preset / \u6A21\u5F0F id\u3002" },
        permission: { type: "string", description: "create\uFF1A\u6267\u884C\u6743\u9650 preset\uFF1B\u4E0D\u80FD\u9AD8\u4E8E\u8C03\u7528\u8005\u81EA\u5DF1\u7684\u6267\u884C\u6743\u9650\u3002" },
        model: { type: "string", description: "create\uFF1A\u65B0\u4F1A\u8BDD\u6A21\u578B\u3002" },
        provider: { type: "string", description: "create\uFF1A\u6A21\u578B provider\uFF08\u6362 provider \u65F6\u9700\u540C\u65F6\u7ED9 model\uFF09\u3002" },
        reasoning_effort: { type: "string", description: "create\uFF1A\u63A8\u7406\u7B49\u7EA7\u3002" },
        message: { type: "string", description: "create\uFF1A\u521B\u5EFA\u540E\u7ACB\u5373\u53D1\u4E00\u6761\u9996\u6761\u8BF7\u6C42\uFF08\u53EF\u9009\uFF09\u3002" },
        expect_reply: { type: "boolean", description: "create \u7684 message \u662F\u5426\u7B49\u6700\u7EC8\u7B54\u590D\uFF1B\u9ED8\u8BA4 true\u3002" },
        level: { type: "string", enum: ["contact", "manage"], description: "grant\uFF1A\u8F6C\u6388\u7684\u6863\u4F4D\uFF0C\u4E0D\u80FD\u8D85\u8FC7\u81EA\u5DF1\u3002" }
      },
      required: ["action"],
      additionalProperties: false
    },
    output: outputShape,
    execute: async (args, exec) => {
      try {
        return lossless(await manageHandler(args, exec));
      } catch (error) {
        logWarn("session-manager: session_manage \u5931\u8D25", error);
        return lossless(fail(errorText(error)));
      }
    }
  };
  toolMap.set(sessionTask.name, sessionTask);
  toolMap.set(sessionManage.name, sessionManage);
  const registry = {
    get(toolNameArg, scope) {
      if (scope === void 0) return toolMap.get(toolNameArg);
      const names = visible.get(scope);
      return names?.has(toolNameArg) ? toolMap.get(toolNameArg) : void 0;
    },
    getAll(scope) {
      if (scope === void 0) return [...toolMap.values()];
      const names = visible.get(scope);
      if (!names) return [];
      return [...names].map((toolNameArg) => toolMap.get(toolNameArg)).filter(Boolean);
    }
  };
  ctx.effect(() => ctx.tools.include(registry), "session-manager: scoped session tools");
  ctx.on("agent/created", ({ agent }) => {
    if (!disposed) void syncAll();
  });
  ctx.on("session/event", (session, event) => {
    if (disposed) return;
    eventQueue = eventQueue.then(() => onSessionEvent(session, event)).catch((error) => logWarn("session-manager: session event", error));
  });
  ctx.effect(() => {
    void syncAll();
    void tickBridge();
    const timer = setInterval(() => {
      if (!disposed) {
        void syncAll();
        void tickBridge();
      }
    }, 1e3);
    timer.unref?.();
    return () => {
      disposed = true;
      clearInterval(timer);
      for (const waiter of [...waiters.values()]) waiter.resolve({ kind: "aborted" });
      waiters.clear();
      currentTurns.clear();
      lastText.clear();
      for (const id of publishedDsh) {
        void removePresence("dsh", id, process.env).catch(() => {
        });
      }
      publishedDsh.clear();
    };
  }, "session-manager: watcher");
}
export {
  apply,
  inject,
  name
};
