// packages/claude-session-manager/helper/rpc.js
import { promises as fs4, existsSync } from "node:fs";
import net2 from "node:net";
import path3 from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID as randomUUID3, createHash as createHash2 } from "node:crypto";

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

// packages/claude-session-manager/helper/peer-message.js
import { promises as fs2 } from "node:fs";
import { createHash } from "node:crypto";
import net from "node:net";
import path2 from "node:path";

// packages/claude-session-manager/helper/session-activity.js
import os from "node:os";
import path from "node:path";
function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), ".claude");
}
function isLiveProcess(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// packages/claude-session-manager/helper/peer-message.js
function peerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
function sendFrames(socketPath, token, text, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
      }
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("Claude Code peer socket timeout")), timeoutMs);
    socket.once("error", finish);
    socket.once("connect", () => {
      try {
        socket.write(JSON.stringify({ type: "auth", token }) + "\n");
        socket.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
        setTimeout(() => finish(null), 250);
      } catch (error) {
        finish(error);
      }
    });
  });
}
async function sendPeerMessage({ sessionId, message, env = process.env, isAlive = isLiveProcess, timeoutMs = 2500 } = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) throw peerError("CLAUDE_PEER_INVALID", "\u7F3A\u5C11 sessionId\u3002");
  if (typeof message !== "string" || !message.trim()) throw peerError("CLAUDE_PEER_INVALID", "message \u4E0D\u80FD\u4E3A\u7A7A\u3002");
  const dir = path2.join(claudeConfigDir(env), "sessions");
  let entries;
  try {
    entries = await fs2.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") throw peerError("CLAUDE_PEER_UNAVAILABLE", "\u6CA1\u6709 Claude Code \u7684 sessions \u76EE\u5F55\u3002");
    throw error;
  }
  let lastReason = "";
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    let row;
    try {
      row = JSON.parse(await fs2.readFile(path2.join(dir, entry.name), "utf8"));
    } catch {
      continue;
    }
    if (!row || String(row.sessionId || "").toLowerCase() !== sessionId.trim().toLowerCase()) continue;
    if (row.peerProtocol !== 1) {
      lastReason = "peerProtocol \u4E0D\u662F 1";
      continue;
    }
    if (typeof row.messagingSocketPath !== "string" || !row.messagingSocketPath) {
      lastReason = "\u6CA1\u6709 messagingSocketPath";
      continue;
    }
    if (!isAlive(Number(row.pid))) {
      lastReason = "\u5360\u7528\u8FDB\u7A0B\u5DF2\u4E0D\u5B58\u6D3B";
      continue;
    }
    const digest = createHash("sha256").update(row.messagingSocketPath).digest("hex");
    const keyPath = path2.join(dir, String(row.pid) + "." + digest + ".key");
    let key;
    try {
      key = JSON.parse(await fs2.readFile(keyPath, "utf8"));
    } catch {
      lastReason = "\u627E\u4E0D\u5230 peer auth key";
      continue;
    }
    if (typeof key.peerToken !== "string" || !key.peerToken) {
      lastReason = "peer auth key \u65E0 token";
      continue;
    }
    if (row.procStart && key.procStart && String(row.procStart) !== String(key.procStart)) {
      lastReason = "peer key \u4E0E\u8FDB\u7A0B\u4E0D\u5339\u914D";
      continue;
    }
    try {
      await sendFrames(row.messagingSocketPath, key.peerToken, message, timeoutMs);
    } catch (error) {
      lastReason = String(error?.message || error).slice(0, 200);
      continue;
    }
    return {
      delivered: true,
      via: "claude-peer-socket",
      sessionId,
      pid: Number(row.pid),
      entrypoint: row.entrypoint || null,
      status: typeof row.status === "string" ? row.status : null
    };
  }
  throw peerError("CLAUDE_PEER_UNAVAILABLE", "\u6CA1\u6709\u53EF\u7528\u7684 Claude Code \u8DE8\u4F1A\u8BDD socket" + (lastReason ? "\uFF1A" + lastReason : "\u3002"));
}
function transcriptMessageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n").trim();
}
async function claudeTranscriptCursor(sessionId, { env = process.env } = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const projects = path2.join(claudeConfigDir(env), "projects");
  let entries;
  try {
    entries = await fs2.readdir(projects, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path2.join(projects, entry.name, sessionId + ".jsonl");
    try {
      const st = await fs2.stat(file);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { file, offset: st.size, mtimeMs: st.mtimeMs };
    } catch {
    }
  }
  return best ? { file: best.file, offset: best.offset } : null;
}
async function pollClaudePeerReply({ file, requestId, offset = 0, seen = false, anyUser = false } = {}) {
  if (!file || !requestId) return { offset, seen, done: false, reply: "" };
  let handle;
  try {
    handle = await fs2.open(file, "r");
  } catch (error) {
    if (error?.code === "ENOENT") return { offset, seen, done: false, reply: "", missing: true };
    throw error;
  }
  try {
    const st = await handle.stat();
    if (st.size < offset) offset = 0;
    if (st.size <= offset) return { offset, seen, done: false, reply: "" };
    const length = st.size - offset;
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const part = await handle.read(buf, read, length - read, offset + read);
      if (!part.bytesRead) break;
      read += part.bytesRead;
    }
    const nl = buf.subarray(0, read).lastIndexOf(10);
    if (nl < 0) return { offset, seen, done: false, reply: "" };
    const chunk = buf.subarray(0, nl + 1).toString("utf8");
    let reply = "";
    let done = false;
    for (const line of chunk.split("\n")) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const text = transcriptMessageText(event.message);
      if (!seen) {
        const attachment = event.type === "attachment" && event.attachment && typeof event.attachment === "object" ? event.attachment : null;
        const attachmentText = attachment ? String(attachment.prompt ?? attachment.text ?? attachment.content ?? "") : "";
        const matches = event.type === "user" && text.includes(requestId) || attachmentText.includes(requestId);
        if (matches) seen = true;
        continue;
      }
      if (event.type === "assistant" && event.isSidechain !== true) {
        if (text) {
          reply = text;
          const stop = event.message?.stop_reason;
          if (stop && stop !== "tool_use") {
            done = true;
            break;
          }
        }
      }
      if (event.type === "system" && event.subtype === "stop_hook_summary") {
        done = true;
        break;
      }
    }
    return { offset: offset + nl + 1, seen, done, reply };
  } finally {
    await handle.close();
  }
}

// packages/core/src/mailbox.js
import { promises as fs3 } from "node:fs";
import { join as join2, dirname as dirname2 } from "node:path";
import { randomUUID as randomUUID2 } from "node:crypto";
var RUNTIMES = Object.freeze(["dsh", "claude"]);
function defaultSessionManagerDir(env = process.env) {
  return dirname2(defaultLedgerPath(env));
}
function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "unknown";
}
async function atomicWrite(path4, value) {
  await fs3.mkdir(dirname2(path4), { recursive: true });
  const tmp = path4 + ".tmp-" + process.pid + "-" + randomUUID2();
  await fs3.writeFile(tmp, JSON.stringify(value), { mode: 384 });
  await fs3.rename(tmp, path4);
}
async function publishPresence(record, env = process.env) {
  if (!RUNTIMES.includes(record.runtime)) throw new Error("unknown runtime");
  if (!record.id) throw new Error("presence needs id");
  const path4 = join2(defaultSessionManagerDir(env), "presence", record.runtime, safeId(record.id) + ".json");
  const value = {
    runtime: record.runtime,
    id: record.id,
    rawId: record.rawId ?? null,
    title: record.title ?? null,
    cwd: record.cwd ?? null,
    live: record.live !== false,
    updatedAt: Date.now()
  };
  await atomicWrite(path4, value);
  return value;
}
async function removePresence(runtime, id, env = process.env) {
  try {
    await fs3.unlink(join2(defaultSessionManagerDir(env), "presence", runtime, safeId(id) + ".json"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
async function readPresence(runtime, { env = process.env, maxAgeMs = 9e4 } = {}) {
  const dir = join2(defaultSessionManagerDir(env), "presence", runtime);
  let names;
  try {
    names = await fs3.readdir(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const out2 = [];
  const now = Date.now();
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const v = JSON.parse(await fs3.readFile(join2(dir, name), "utf8"));
      if (v.runtime === runtime && typeof v.id === "string" && now - v.updatedAt <= maxAgeMs) out2.push(v);
    } catch {
    }
  }
  return out2.sort((a, b) => (a.title || a.id).localeCompare(b.title || b.id));
}
async function enqueue(runtime, value, env = process.env) {
  if (!RUNTIMES.includes(runtime)) throw new Error("unknown runtime");
  const envelope = { ...value, id: value.id || "env-" + randomUUID2(), runtime, createdAt: value.createdAt || Date.now() };
  const path4 = join2(defaultSessionManagerDir(env), "mailbox", "to-" + runtime, safeId(envelope.id) + ".json");
  await atomicWrite(path4, envelope);
  return envelope;
}
async function listEnvelopes(runtime, env = process.env) {
  const dir = join2(defaultSessionManagerDir(env), "mailbox", "to-" + runtime);
  let names;
  try {
    names = await fs3.readdir(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const out2 = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path4 = join2(dir, name);
    try {
      out2.push({ envelope: JSON.parse(await fs3.readFile(path4, "utf8")), path: path4 });
    } catch {
    }
  }
  return out2.sort((a, b) => a.envelope.createdAt - b.envelope.createdAt);
}
async function claim(runtime, path4) {
  const work = path4 + ".work-" + process.pid + "-" + randomUUID2();
  try {
    await fs3.rename(path4, work);
    return { path: work, discard: () => fs3.unlink(work), release: () => fs3.rename(work, path4) };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// packages/claude-session-manager/helper/rpc.js
var input = "";
for await (const chunk of process.stdin) input += chunk;
function adminSocketPath() {
  const dir = path3.dirname(defaultLedgerPath(process.env));
  if (process.platform === "win32") {
    const hash = createHash2("sha1").update(dir.toLowerCase()).digest("hex").slice(0, 12);
    return "\\\\.\\pipe\\dsh-sm-claude-admin-" + hash;
  }
  return path3.join(dir, "claude-admin.sock");
}
function connectAdmin(socketPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net2.createConnection(socketPath);
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        socket.destroy();
        const e = new Error("admin connect timeout");
        e.code = "ETIMEDOUT";
        reject(e);
      }
    }, timeoutMs);
    socket.once("connect", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}
async function adminCall(method, args) {
  const socketPath = adminSocketPath();
  let socket;
  try {
    socket = await connectAdmin(socketPath, 1200);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
      try {
        await fs4.unlink(socketPath);
      } catch {
      }
    }
    const localDaemon = fileURLToPath(new URL("./admin-daemon.js", import.meta.url));
    const bundledDaemon = fileURLToPath(new URL("../helper-dist/admin-daemon.js", import.meta.url));
    const daemon = localDaemon.includes("helper-dist") ? localDaemon : existsSync(bundledDaemon) ? bundledDaemon : localDaemon;
    const child = spawn(process.execPath, [daemon], { detached: true, stdio: "ignore", env: process.env, cwd: path3.dirname(daemon) });
    child.unref();
    let last = error;
    for (let i = 0; i < 50 && !socket; i++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        socket = await connectAdmin(socketPath, 1200);
      } catch (e) {
        last = e;
      }
    }
    if (!socket) throw new Error("Claude admin daemon \u672A\u542F\u52A8\uFF1A" + String(last?.message || last));
  }
  return await new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("Claude admin \u8C03\u7528\u8D85\u65F6\uFF1A" + method)), 65e3);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const msg = JSON.parse(buf.slice(0, nl));
        if (!msg.ok) {
          const e = new Error(msg.error?.message || "admin error");
          e.code = msg.error?.code || "ADMIN_ERROR";
          finish(reject, e);
        } else finish(resolve, msg.value);
      } catch (e) {
        finish(reject, e);
      }
    });
    socket.on("error", (e) => finish(reject, e));
    socket.write(JSON.stringify({ method, args: args || {} }) + "\n");
  });
}
async function relayManage(payload) {
  const fromId = payload?.fromId;
  if (typeof fromId !== "string" || !fromId.startsWith("claude:") || !payload.args || typeof payload.args !== "object") {
    return { status: "failed", reason: "\u8DE8\u5BBF\u4E3B\u7BA1\u7406\u8C03\u7528\u7F3A\u5C11\u6709\u6548\u7684\u53D1\u8D77\u4F1A\u8BDD\u6216\u53C2\u6570\u3002" };
  }
  const dshLive = await readPresence("dsh", { maxAgeMs: 9e4 });
  if (!dshLive.length) return { status: "unreachable", reason: "\u5F53\u524D\u6CA1\u6709\u6D3B\u8DC3\u7684 DSH \u4E3B\u4F1A\u8BDD\u80FD\u5904\u7406\u8FD9\u4E2A\u7BA1\u7406\u8BF7\u6C42\uFF1B\u6CA1\u6709\u6267\u884C\u4EFB\u4F55\u64CD\u4F5C\u3002" };
  const callId = "adm-" + randomUUID3();
  await enqueue("dsh", {
    kind: "manager_action",
    callId,
    fromId,
    fromTitle: payload.fromTitle || "",
    fromCwd: payload.fromCwd || "",
    args: payload.args,
    createdAt: Date.now(),
    expiresAt: Date.now() + 6e4
  });
  const deadline = Date.now() + 55e3;
  while (Date.now() < deadline) {
    let items = [];
    try {
      items = await listEnvelopes("claude");
    } catch {
    }
    for (const item of items) {
      const env = item.envelope;
      if (!env || env.kind !== "manager_result" || env.callId !== callId || env.toId !== fromId) continue;
      const hold = await claim("claude", item.path);
      if (!hold) continue;
      try {
        await hold.discard();
      } catch {
      }
      return env.result || { status: "failed", reason: "DSH \u8FD4\u56DE\u4E86\u7A7A\u7684\u7BA1\u7406\u64CD\u4F5C\u7ED3\u679C\u3002" };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return { status: "accepted", pending: true, call_id: callId, note: "\u7BA1\u7406\u8BF7\u6C42\u5DF2\u4EA4\u7ED9 DSH\uFF0C\u4F46 55 \u79D2\u5185\u6CA1\u6709\u6536\u5230\u7ED3\u679C\uFF1B\u64CD\u4F5C\u53EF\u80FD\u4ECD\u4F1A\u6267\u884C\uFF0C\u4E0D\u8981\u76F4\u63A5\u91CD\u53D1\u3002\u5148\u67E5 status \u786E\u8BA4\u3002" };
}
async function relayTask(payload) {
  const fromId = payload?.fromId;
  if (typeof fromId !== "string" || !fromId.startsWith("claude:") || !payload.args || typeof payload.args !== "object") {
    return { status: "failed", reason: "\u8DE8\u8BBE\u5907\u4EFB\u52A1\u7F3A\u5C11\u6709\u6548\u7684\u53D1\u8D77\u4F1A\u8BDD\u6216\u53C2\u6570\u3002" };
  }
  const dshLive = await readPresence("dsh", { maxAgeMs: 9e4 });
  if (!dshLive.length) return { status: "unreachable", reason: "\u5F53\u524D\u6CA1\u6709\u6D3B\u8DC3\u7684 DSH \u4E3B\u4F1A\u8BDD\u80FD\u8F6C\u53D1\u8FD9\u4E2A\u8DE8\u8BBE\u5907\u4EFB\u52A1\uFF1B\u6CA1\u6709\u53D1\u9001\u3002" };
  const callId = "dvt-" + randomUUID3();
  await enqueue("dsh", {
    kind: "device_task",
    callId,
    fromId,
    fromTitle: payload.fromTitle || "",
    fromCwd: payload.fromCwd || "",
    args: payload.args,
    createdAt: Date.now(),
    expiresAt: Date.now() + 6e4
  });
  const deadline = Date.now() + 55e3;
  while (Date.now() < deadline) {
    let items = [];
    try {
      items = await listEnvelopes("claude");
    } catch {
    }
    for (const item of items) {
      const env = item.envelope;
      if (!env || env.kind !== "device_task_result" || env.callId !== callId || env.toId !== fromId) continue;
      const hold = await claim("claude", item.path);
      if (!hold) continue;
      try {
        await hold.discard();
      } catch {
      }
      return env.result || { status: "failed", reason: "DSH \u8FD4\u56DE\u4E86\u7A7A\u7684\u8DE8\u8BBE\u5907\u4EFB\u52A1\u7ED3\u679C\u3002" };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return { status: "accepted", pending: true, call_id: callId, note: "\u8DE8\u8BBE\u5907\u4EFB\u52A1\u5DF2\u4EA4\u7ED9 DSH\uFF0C\u4F46 55 \u79D2\u5185\u6CA1\u6709\u6536\u5230\u7ED3\u679C\uFF1B\u64CD\u4F5C\u53EF\u80FD\u4ECD\u5728\u8FDB\u884C\uFF0C\u4E0D\u8981\u76F4\u63A5\u91CD\u53D1\uFF0C\u5148\u67E5\u5BF9\u7AEF\u72B6\u6001\u3002" };
}
async function dispatch(method, a) {
  if (method === "admin.create" && /desktop/i.test(String(process.env.CLAUDE_CODE_ENTRYPOINT || ""))) {
    if (a && a.__desktopCrossSession === true) {
      const { __desktopCrossSession, ...rest } = a;
      return { value: await adminCall(method, rest) };
    }
    return { value: {
      status: "use_native_desktop_tool",
      reason: "\u4F60\u5728 Claude Desktop \u91CC\uFF1Bhelper/rpc.js \u7684 admin.create \u53EA\u80FD\u7531 session_manage \u7684 create \u8C03\u7528\uFF08\u5B83\u4F1A\u5EFA claude --bg \u540E\u53F0\u4E3B\u4F1A\u8BDD\u5E76\u5199\u5165\u684C\u9762\u7AEF\u7D22\u5F15\uFF09\u3002\u8FD9\u91CC\u6CA1\u6709\u521B\u5EFA\u4EFB\u4F55\u4F1A\u8BDD\u3002\u8BF7\u7528 session_manage \u7684 action=create\u3002"
    } };
  }
  if (method === "relay.manage") return { value: await relayManage(a) };
  if (method === "relay.task") return { value: await relayTask(a) };
  if (method === "peer.send") return { value: await sendPeerMessage({ sessionId: a.sessionId, message: a.message }) };
  if (method === "peer.transcriptCursor") return { value: await claudeTranscriptCursor(a.sessionId) };
  if (method === "peer.poll") return { value: await pollClaudePeerReply(a) };
  if (method.startsWith("admin.")) return { value: await adminCall(method, a) };
  const ledger = new Ledger();
  switch (method) {
    case "ledger.levels":
      return { value: [...(await ledger.levels()).entries()] };
    case "ledger.getSettings":
      return { value: await ledger.getSettings() };
    case "ledger.levelOf":
      return { value: await ledger.levelOf(a.key) };
    case "ledger.getLink":
      return { value: await ledger.getLink(a.surface || "wechat") };
    case "ledger.listGrants":
      return { value: await ledger.listGrants(a.options || {}) };
    case "ledger.listRequests":
      return { value: await ledger.listRequests() };
    case "ledger.getRequest":
      return { value: await ledger.getRequest(a.id) };
    case "ledger.createRequest":
      return { value: await ledger.createRequest(a.record) };
    case "ledger.updateRequest":
      return { value: await ledger.updateRequest(a.id, a.patch, a.options || {}) };
    case "ledger.grantBySession":
      return { value: await ledger.grantBySession(a.input) };
    case "ledger.revokeBySession":
      return { value: await ledger.revokeBySession(a.input) };
    case "ledger.revokeAllByUser":
      return { value: await ledger.revokeAllByUser({ target: a.target }) };
    case "ledger.grantByUser":
      return { value: await ledger.grantByUser(a.target, a.level) };
    case "ledger.revokeByUser":
      return { value: await ledger.revokeByUser(a.options || {}) };
    case "presence.publish":
      return { value: await publishPresence(a.record) };
    case "presence.remove":
      return { value: await removePresence(a.runtime, a.id) };
    case "presence.read":
      return { value: await readPresence(a.runtime, a.options || {}) };
    case "mailbox.enqueue":
      return { value: await enqueue(a.runtime, a.value) };
    case "mailbox.list":
      return { value: await listEnvelopes(a.runtime) };
    case "mailbox.claim": {
      const hold = await claim(a.runtime, a.path);
      return { value: hold ? { workPath: hold.path } : null };
    }
    case "mailbox.discard":
      await fs4.unlink(a.workPath);
      return { value: true };
    case "mailbox.release":
      await fs4.rename(a.workPath, a.originalPath);
      return { value: true };
    default:
      throw new Error("unknown helper method: " + method);
  }
}
var out;
try {
  const call = JSON.parse(input);
  if (!call || typeof call.method !== "string") throw new Error("helper needs {method, args}");
  const result = await dispatch(call.method, call.args || {});
  out = { ok: true, value: result.value === void 0 ? null : result.value };
} catch (e) {
  out = { ok: false, error: { message: String(e?.message || e).slice(0, 600), code: e?.code || e?.name || null } };
}
process.stdout.write(JSON.stringify(out));
