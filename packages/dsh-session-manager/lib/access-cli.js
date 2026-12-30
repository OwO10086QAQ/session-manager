#!/usr/bin/env node

// packages/core/src/ledger.js
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
var LEVELS = Object.freeze(["contact", "manage"]);
var CREATED_SESSION_PERMISSION_LEVELS = Object.freeze(["full", "workspace", "readonly"]);
var DEFAULT_CREATED_SESSION_PERMISSION = "full";
var LEVEL_RANK = { contact: 1, manage: 2 };
var STATE_VERSION = 1;
var LINK_ACTIONS = Object.freeze(["list", "list_workspaces", "search", "status", "create", "switch", "delete_self", "send_file"]);
function defaultLedgerPath(env = process.env) {
  if (env.DSH_SESSION_MANAGER_LEDGER) return env.DSH_SESSION_MANAGER_LEDGER;
  const home = env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "session-manager", "ledger.json");
}
function emptyState() {
  return { version: STATE_VERSION, grants: [], requests: [], links: { wechat: null } };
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
    source: grant.granter?.kind === "user" ? grant.granter.deviceId ? { kind: "user", deviceId: grant.granter.deviceId } : { kind: "user" } : { kind: "session", sessionId: grant.granter.sessionId },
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
  /** User policy shared by both host plugins. This is deliberately not a
   * model-facing tool: only the local settings UI can change it. */
  async getSettings() {
    const stored = (await this.read()).settings?.createdSessionPermission;
    if (stored === void 0) return { createdSessionPermission: DEFAULT_CREATED_SESSION_PERMISSION };
    if (!CREATED_SESSION_PERMISSION_LEVELS.includes(stored)) {
      throw ledgerError("BAD_SETTINGS", "createdSessionPermission in the ledger is not valid");
    }
    return { createdSessionPermission: stored };
  }
  /** Set the default execution permission for sessions created through session_manage. */
  async setSettings({ createdSessionPermission } = {}) {
    if (!CREATED_SESSION_PERMISSION_LEVELS.includes(createdSessionPermission)) {
      throw ledgerError("BAD_SETTING", "createdSessionPermission must be full, workspace, or readonly");
    }
    return this.#mutate((state) => {
      if (state.settings?.createdSessionPermission === createdSessionPermission) {
        return { write: false, value: { changed: false, settings: { createdSessionPermission } } };
      }
      state.settings = { ...state.settings || {}, createdSessionPermission };
      return { value: { changed: true, settings: { createdSessionPermission } } };
    });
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
  /**
   * A paired LAN device is trusted at device level (pairing = mutual trust),
   * so its grant is rooted like a user grant (same effective authority and
   * user-overridable), but tagged with the device id so only that device can
   * revoke what it granted. It never depends on a local session's level.
   */
  async grantByDevice({ deviceId, to, level, sourceSession }) {
    if (!LEVELS.includes(level)) throw ledgerError("BAD_LEVEL", "level must be contact or manage");
    if (typeof deviceId !== "string" || !deviceId) throw ledgerError("BAD_DEVICE", "deviceId is required");
    return this.#mutate((state) => {
      const now = this.now();
      const active = state.grants.find((g) => g.target === to && g.granter?.kind === "user" && g.granter?.deviceId === deviceId && !g.revokedAt);
      if (active?.level === level) return { write: false, value: { changed: false, grant: active } };
      if (active) {
        active.revokedAt = now;
        active.revokeReason = "superseded";
      }
      const grant = { id: "g-" + randomUUID(), target: to, level, granter: { kind: "user", deviceId }, sourceSession: sourceSession ?? void 0, createdAt: now, revokedAt: null };
      state.grants.push(grant);
      return { value: { changed: true, grant } };
    });
  }
  async revokeByDevice({ deviceId, to }) {
    if (typeof deviceId !== "string" || !deviceId) throw ledgerError("BAD_DEVICE", "deviceId is required");
    return this.#mutate((state) => {
      const now = this.now();
      let revoked = 0;
      for (const grant of state.grants) {
        if (grant.revokedAt) continue;
        if (grant.target !== to) continue;
        if (grant.granter?.kind !== "user" || grant.granter?.deviceId !== deviceId) continue;
        grant.revokedAt = now;
        grant.revokeReason = "revoked-by-device";
        revoked += 1;
      }
      if (revoked === 0) throw ledgerError("NO_GRANT", "no active grant from this device matched");
      return { value: { revoked } };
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
  /**
   * User-owned overrides. The model-facing tools can only change grants they
   * themselves issued; these methods back the explicit local user controls.
   * They are intentionally idempotent so a stale settings row is harmless.
   */
  async revokeAnyByUser({ grantId }) {
    if (typeof grantId !== "string" || grantId.length === 0) {
      throw ledgerError("BAD_REQUEST", "grantId is required");
    }
    return this.#mutate((state) => {
      const now = this.now();
      let revoked = 0;
      for (const grant of state.grants) {
        if (grant.revokedAt || grant.id !== grantId) continue;
        grant.revokedAt = now;
        grant.revokeReason = "revoked-by-user";
        revoked += 1;
      }
      return { write: revoked > 0, value: { revoked } };
    });
  }
  /** Choosing "none" removes every source, not just the direct user record. */
  async revokeAllByUser({ target }) {
    if (typeof target !== "string" || target.length === 0) {
      throw ledgerError("BAD_REQUEST", "target is required");
    }
    return this.#mutate((state) => {
      const now = this.now();
      let revoked = 0;
      for (const grant of state.grants) {
        if (grant.revokedAt || grant.target !== target) continue;
        grant.revokedAt = now;
        grant.revokeReason = "revoked-by-user";
        revoked += 1;
      }
      return { write: revoked > 0, value: { revoked } };
    });
  }
  /** "Change to this level and revoke other sources" keeps only the user root. */
  async revokeDelegatedByUser({ target }) {
    if (typeof target !== "string" || target.length === 0) {
      throw ledgerError("BAD_REQUEST", "target is required");
    }
    return this.#mutate((state) => {
      const now = this.now();
      let revoked = 0;
      for (const grant of state.grants) {
        if (grant.revokedAt || grant.target !== target) continue;
        if (grant.granter?.kind !== "session") continue;
        grant.revokedAt = now;
        grant.revokeReason = "revoked-by-user";
        revoked += 1;
      }
      return { write: revoked > 0, value: { revoked } };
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
  /** Connection pointer shared by the IM adapter and the session-manager host. */
  async getLink(surface = "wechat") {
    const state = await this.read();
    return state.links?.[surface] ?? null;
  }
  async setLink(surface, link) {
    if (typeof surface !== "string" || !surface) throw ledgerError("BAD_LINK", "link surface is required");
    return this.#mutate((state) => {
      state.links = state.links && typeof state.links === "object" ? state.links : {};
      state.links[surface] = link && typeof link === "object" ? link : null;
      return { value: state.links[surface] };
    });
  }
  async clearLink(surface = "wechat") {
    return this.#mutate((state) => {
      const previous = state.links?.[surface] ?? null;
      if (!state.links || !Object.prototype.hasOwnProperty.call(state.links, surface)) return { write: false, value: previous };
      state.links[surface] = null;
      return { value: previous };
    });
  }
  async listRequests() {
    return [...(await this.read()).requests];
  }
  async updateRequest(id, patch, { ifStatusIn } = {}) {
    return this.#mutate((state) => {
      const request = state.requests.find((entry) => entry.id === id);
      if (!request) return { write: false, value: { changed: false, request: null } };
      if (ifStatusIn && !ifStatusIn.includes(request.status)) return { write: false, value: { changed: false, request } };
      const allowed = ["status", "anchorTurn", "receiptSentAt", "finishedAt", "reason", "expectReply", "peerWatch", "reply"];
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

// packages/dsh-session-manager/src/access-cli.js
var USAGE = [
  "\u7528\u6CD5\uFF1Adsh-session-manager-access <command> [args]",
  "",
  "  grant <\u4F1A\u8BDDID> <contact|manage>   \u7528\u6237\u6388\u4E88\u8054\u7EDC\u6216\u7BA1\u7406\u6863\uFF08\u53EF\u7701\u7565 dsh: \u524D\u7F00\uFF09",
  "  revoke <\u4F1A\u8BDDID>                 \u64A4\u56DE\u4F60\u76F4\u63A5\u7ED9\u8FD9\u4E2A\u4F1A\u8BDD\u7684\u6388\u6743\uFF08\u4E0D\u64A4\u56DE\u4F1A\u8BDD\u8F6C\u6388\uFF09",
  "  revoke --grant <\u6388\u6743ID>         \u64A4\u56DE\u4F60\u76F4\u63A5\u7ED9\u51FA\u7684\u67D0\u4E00\u6761\u6388\u6743",
  "  list [--json]                   \u67E5\u770B\u8D26\u672C\u91CC\u7684\u6388\u6743\u548C\u6709\u6548\u6863\u4F4D",
  "",
  "\u73AF\u5883\u53D8\u91CF DSH_SESSION_MANAGER_LEDGER \u53EF\u8986\u76D6\u8D26\u672C\u8DEF\u5F84\uFF1B\u9ED8\u8BA4 " + defaultLedgerPath(process.env)
].join("\n");
function usage() {
  console.error(USAGE);
  process.exitCode = 2;
}
function fail(message) {
  console.error(message);
  process.exitCode = 1;
}
function normalizeKey(value) {
  const text = String(value).trim();
  if (!text) throw new Error("\u4F1A\u8BDD ID \u4E0D\u80FD\u4E3A\u7A7A");
  if (text !== "user" && text.includes(":")) return text;
  return "dsh:" + text;
}
function json(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}
async function main(argv) {
  const [command, ...rest] = argv;
  const ledger = new Ledger({ path: defaultLedgerPath(process.env) });
  if (!command || command === "--help" || command === "-h" || command === "help") {
    usage();
    return;
  }
  if (command === "list") {
    const state = await ledger.read();
    const filtered = await ledger.listGrants({ includeRevoked: rest.includes("--all") });
    const levels = await ledger.levels();
    json({ ledger: ledger.path, effective_levels: Object.fromEntries(levels), grants: filtered, pending_requests: state.requests.filter((r) => ["queued", "anchored", "accepted"].includes(r.status)).length });
    return;
  }
  if (command === "grant") {
    const [targetArg, level] = rest;
    if (!targetArg || !LEVELS.includes(level)) {
      usage();
      throw new Error("grant \u9700\u8981 <\u4F1A\u8BDDID> <contact|manage>");
    }
    const target = normalizeKey(targetArg);
    const result = await ledger.grantByUser(target, level);
    json({ ledger: ledger.path, changed: result.changed, target, level, grant_id: result.grant.id });
    return;
  }
  if (command === "revoke") {
    let grantId, targetArg;
    if (rest[0] === "--grant") {
      grantId = rest[1];
      if (!grantId) {
        usage();
        throw new Error("revoke --grant \u9700\u8981\u6388\u6743 ID");
      }
    } else {
      targetArg = rest[0];
      if (!targetArg) usage();
    }
    const result = await ledger.revokeByUser(grantId === void 0 ? { target: normalizeKey(targetArg) } : { grantId });
    json({ ledger: ledger.path, revoked: result.revoked, ...targetArg ? { target: normalizeKey(targetArg) } : { grant_id: grantId } });
    return;
  }
  usage();
}
main(process.argv.slice(2)).catch((error) => {
  fail("\u64CD\u4F5C\u5931\u8D25\uFF1A" + (error?.message || String(error)));
});
