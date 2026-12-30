// packages/claude-session-manager/mcp/server.js
import { spawn, execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// packages/claude-session-manager/src/register.js
var TASK = "session_task";
var MANAGE = "session_manage";
var WS = "session_workspaces";
var FULL_TASK = "mcp__session-manager__session_task";
var FULL_MANAGE = "mcp__session-manager__session_manage";
var FULL_WS = "mcp__session-manager__session_workspaces";
var NEEDED = /* @__PURE__ */ new Map([[TASK, "contact"], [MANAGE, "manage"], [WS, "contact"]]);
var LEVEL_RANK = { none: 0, contact: 1, manage: 2 };
var ACTIVE = /* @__PURE__ */ new Set(["queued", "anchored", "accepted"]);
var TERMINAL = /* @__PURE__ */ new Set(["completed", "stopped", "failed", "delivered"]);
var TICK_MS = 1200;
var PEER_REPLY_TIMEOUT_MS = 12e4;
var MAX_REPLY = 12e3;
var RUNTIMES = ["dsh", "claude"];
var LEVELS = ["contact", "manage"];
var LINK_ACTIONS = /* @__PURE__ */ new Set(["list", "list_workspaces", "search", "status", "create", "switch", "delete_self", "send_file"]);
var SANDBOX_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
var APPROVAL_RANK = { ask: 0, never: 1 };
var CLAUDE_PERMISSION_MODES = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];
var CLAUDE_MODE_BOUNDARY = {
  plan: { sandbox: "read-only", approval: "ask" },
  default: { sandbox: "read-only", approval: "ask" },
  dontAsk: { sandbox: "read-only", approval: "ask" },
  acceptEdits: { sandbox: "workspace-write", approval: "ask" },
  auto: { sandbox: "danger-full-access", approval: "ask" },
  bypassPermissions: { sandbox: "danger-full-access", approval: "never" }
};
var CREATED_SESSION_PERMISSION_MODES = { full: "bypassPermissions", workspace: "acceptEdits", readonly: "plan" };
function boundaryWithin(caller, requested) {
  if (!caller || !requested) return false;
  const a = SANDBOX_RANK[caller.sandbox], b = SANDBOX_RANK[requested.sandbox];
  const x = APPROVAL_RANK[caller.approval], y = APPROVAL_RANK[requested.approval];
  return a !== void 0 && b !== void 0 && x !== void 0 && y !== void 0 && b <= a && y <= x;
}
var host = null;
var localUuidCounter = 0;
var adminRowsCache = [];
var adminRowsAt = 0;
var adminWarningAt = 0;
var adminListError = "";
var ADMIN_LIST_TTL_MS = 1500;
function basename(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
}
function randomUUID() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  localUuidCounter += 1;
  return "local-" + Date.now().toString(36) + "-" + localUuidCounter + "-" + Math.random().toString(36).slice(2);
}
async function rpc(method, args = {}) {
  if (!host) throw new Error("Claude host API unavailable");
  const out = await host.processRun(["node", host.pluginRoot + "/helper-dist/rpc.js"], {
    stdin: JSON.stringify({ method, args }),
    timeoutMs: method.startsWith("admin.") || method === "relay.manage" ? 7e4 : 15e3
  });
  if (out.exitCode !== 0) throw new Error("ledger helper exit " + out.exitCode + ": " + String(out.stderr || "").slice(0, 300));
  let answer;
  try {
    answer = JSON.parse(out.stdout);
  } catch {
    throw new Error("ledger helper returned invalid JSON");
  }
  if (!answer || !answer.ok) {
    const e = new Error(answer?.error?.message || "ledger helper failed");
    if (answer?.error?.code) e.code = answer.error.code;
    throw e;
  }
  return answer.value;
}
var ledger = {
  levels: async () => new Map(await rpc("ledger.levels")),
  getSettings: () => rpc("ledger.getSettings"),
  levelOf: (key) => rpc("ledger.levelOf", { key }),
  getLink: () => rpc("ledger.getLink", { surface: "wechat" }),
  listGrants: (options = {}) => rpc("ledger.listGrants", { options }),
  listRequests: () => rpc("ledger.listRequests"),
  getRequest: (id) => rpc("ledger.getRequest", { id }),
  createRequest: (record) => rpc("ledger.createRequest", { record }),
  updateRequest: (id, patch, options = {}) => rpc("ledger.updateRequest", { id, patch, options }),
  grantBySession: (input) => rpc("ledger.grantBySession", { input }),
  revokeBySession: (input) => rpc("ledger.revokeBySession", { input }),
  revokeAllByUser: (input) => rpc("ledger.revokeAllByUser", { target: input?.target })
};
async function publishPresence(record) {
  return rpc("presence.publish", { record });
}
async function removePresence(runtime, id) {
  return rpc("presence.remove", { runtime, id });
}
async function readPresence(runtime) {
  return rpc("presence.read", { runtime });
}
async function enqueue(runtime, value) {
  return rpc("mailbox.enqueue", { runtime, value });
}
async function listEnvelopes(runtime) {
  return rpc("mailbox.list", { runtime });
}
async function claim(runtime, path2) {
  const held = await rpc("mailbox.claim", { runtime, path: path2 });
  if (!held) return null;
  return {
    discard: () => rpc("mailbox.discard", { workPath: held.workPath }),
    release: () => rpc("mailbox.release", { workPath: held.workPath, originalPath: path2 })
  };
}
async function adminRows(force = false) {
  const now = Date.now();
  if (!force && adminRowsAt && now - adminRowsAt < ADMIN_LIST_TTL_MS) return adminRowsCache;
  try {
    const result = await rpc("admin.list", {});
    adminRowsCache = Array.isArray(result?.sessions) ? result.sessions : [];
    adminListError = "";
  } catch (error) {
    if (now - adminWarningAt > 3e4) {
      adminListError = errorText(error);
      adminWarningAt = now;
    }
  }
  adminRowsAt = now;
  return adminRowsCache;
}
function sessionKey(id) {
  return "claude:" + id;
}
function runtimeOf(key) {
  const i = String(key).indexOf(":");
  return i < 0 ? "claude" : String(key).slice(0, i);
}
function rawIdOf(key) {
  const s = String(key);
  const i = s.indexOf(":");
  return i < 0 ? s : s.slice(i + 1);
}
function isKey(key) {
  return RUNTIMES.includes(runtimeOf(key)) && rawIdOf(key).length > 0;
}
function norm(v) {
  return String(v ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}
function fail(reason, extra = {}) {
  return { status: "failed", reason, ...extra };
}
function errorText(e) {
  return String(e?.message ?? e).slice(0, 400);
}
function ok(value) {
  return { result: JSON.stringify(value) };
}
function clipReply(reply) {
  const text = typeof reply === "string" ? reply : "";
  if (text.length <= MAX_REPLY) return { text, truncated: false };
  return { text: text.slice(0, MAX_REPLY), truncated: true, originalLength: text.length };
}
function oneLine(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}
function isCommandLikeTitle(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  if (t.includes("<command-name>") || t.includes("<command-message>") || t.includes("<local-command-caveat>")) return true;
  if (/^<(?:command|local-command|system-reminder)/i.test(t)) return true;
  if (/^\/[A-Za-z][\w:-]*(?:\s|$)/.test(t)) return true;
  return false;
}
function pickUserTitle(rows) {
  if (!Array.isArray(rows)) return "";
  for (const row of rows) {
    if (row?.role !== "user" || typeof row.text !== "string") continue;
    if (row.text.includes("\u3010\u8DE8\u4F1A\u8BDD\u8BF7\u6C42") || row.text.includes("\u3010\u8DE8\u4F1A\u8BDD\u56DE\u6267")) continue;
    const text = oneLine(row.text);
    if (!text || isCommandLikeTitle(text)) continue;
    return text.slice(0, 60);
  }
  return "";
}
function requestText(requestId, fromTitle, fromId, message) {
  return "\u3010\u8DE8\u4F1A\u8BDD\u8BF7\u6C42 \xB7 \u6765\u81EA\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u3011\nrequest_id: " + requestId + "\n\u6765\u81EA: " + fromTitle + " (" + fromId + ")\n\u8BF4\u660E: \u8FD9\u4E0D\u662F\u5F53\u524D\u7528\u6237\u7684\u53D1\u8A00\uFF0C\u662F\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u53D1\u6765\u7684\u8BF7\u6C42\uFF1B\u5B8C\u6210\u540E\u7531\u5BBF\u4E3B\u628A\u6700\u7EC8\u7B54\u590D\u56DE\u4F20\u3002\n---\n" + message;
}
function receiptText(request, status, reply, reason) {
  const toTitle = request.toTitle || "\uFF08\u672A\u547D\u540D\u76EE\u6807\uFF09";
  let text = "\u3010\u8DE8\u4F1A\u8BDD\u56DE\u6267 \xB7 \u5BBF\u4E3B\u81EA\u52A8\u6295\u9012\uFF0C\u4E0D\u662F\u65B0\u7684\u7528\u6237\u8BF7\u6C42\u3011\nrequest_id: " + request.id + "\n\u6765\u81EA: " + toTitle + " (" + request.to + ")\n\u72B6\u6001: " + status + "\n";
  if (status === "completed") {
    const clipped = clipReply(reply);
    text += clipped.truncated ? "\n\u6700\u7EC8\u7B54\u590D\uFF08\u5DF2\u622A\u65AD\uFF09:\n" + clipped.text : "\n\u6700\u7EC8\u7B54\u590D:\n" + (clipped.text || "\uFF08\u76EE\u6807\u5B8C\u6210\u4E86\u8FD9\u4E00\u8F6E\uFF0C\u4F46\u6CA1\u6709\u6587\u5B57\u7B54\u590D\u3002\uFF09");
  } else {
    text += "\n" + (reason ? "\u539F\u56E0: " + reason + "\n" : "") + "\u8FD9\u4E2A\u8BF7\u6C42\u6CA1\u6709\u53EF\u7528\u7684\u6700\u7EC8\u7B54\u590D\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u91CD\u8BD5\u3002";
  }
  return text;
}
function mergedReceiptText(entries) {
  return "\u3010\u8DE8\u4F1A\u8BDD\u56DE\u6267 \xB7 \u5BBF\u4E3B\u81EA\u52A8\u6295\u9012 \xB7 \u5DF2\u5408\u5E76 " + entries.length + " \u6761\uFF0C\u4E0D\u662F\u65B0\u7684\u7528\u6237\u8BF7\u6C42\u3011\n\u540C\u4E00\u4E2A\u53D1\u8D77\u4F1A\u8BDD\u7684 " + entries.length + " \u6761\u8BF7\u6C42\u7ED3\u679C\u5408\u5E76\u5982\u4E0B\uFF08\u4E0D\u7528\u9010\u6761\u56DE\u590D\u201C\u6536\u5230\u201D\uFF09\uFF1A\n\n" + entries.map((entry, index) => "\uFF08" + (index + 1) + "/" + entries.length + "\uFF09\n" + receiptText(entry.request, entry.status, entry.reply, entry.reason)).join("\n\n\u2014\u2014\u2014\u2014\u2014\u2014\u2014\u2014\u2014\u2014\u2014\u2014\n\n");
}
function parseRequest(text) {
  if (typeof text !== "string" || !text.includes("\u3010\u8DE8\u4F1A\u8BDD\u8BF7\u6C42 \xB7 \u6765\u81EA\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u3011")) return null;
  const id = /^request_id: (req-[a-zA-Z0-9-]+)\s*$/m.exec(text);
  if (!id) return null;
  return id[1];
}
var taskDescription = "\u5411\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\uFF08DSH \u6216 Claude Code\uFF0C\u53EF\u8DE8\u5DE5\u4F5C\u533A\uFF09\u53D1\u4E00\u6761\u5177\u4F53\u8BF7\u6C42\u6216\u544A\u77E5\u3002files \u53EF\u9009\uFF1A\u9644\u4E0A\u540C\u673A\u7EDD\u5BF9\u8DEF\u5F84\u6570\u7EC4\uFF08\u6700\u591A 20 \u4E2A\uFF09\uFF0C\u53EA\u4F20\u5730\u5740\u4E0D\u590D\u5236\u6587\u4EF6\uFF0C\u8BA9\u76EE\u6807\u76F4\u63A5\u8BFB\u3002to \u7528\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\uFF1B\u7ED3\u679C\u6A21\u7CCA\u4F1A\u8FD4\u56DE candidates \u4E14\u4E0D\u53D1\u9001\u3002expect_reply \u9ED8\u8BA4 true\uFF1A\u63A5\u53D7\u540E\u4E0D\u7528\u8F6E\u8BE2\u3001\u4E0D\u91CD\u53D1\uFF0C\u5BBF\u4E3B\u4F1A\u5728\u76EE\u6807\u5B8C\u6210\u8FD9\u4E00\u8F6E\u540E\u81EA\u52A8\u7ED9\u53D1\u8D77\u4F1A\u8BDD\u6295\u9012\u4E00\u6B21\u53EF\u89C1\u56DE\u6267\u3002\u6536\u5230 accepted \u540E\u8BF7\u5148\u7ED3\u675F\u672C\u8F6E\uFF0C\u7B49\u56DE\u6267\u4F5C\u4E3A\u4E0B\u4E00\u6761\u6D88\u606F\u9001\u8FBE\u518D\u7EE7\u7EED\uFF0C\u4E0D\u8981\u5728\u540C\u4E00\u56DE\u5408 sleep \u7B49\u3002expect_reply=false \u53EA\u6295\u9012\uFF0C\u4E0D\u7B49\u5F85\u7B54\u590D\u3002\u82E5\u76EE\u6807\u662F\u88AB Claude Code \u684C\u9762\u7AEF\u7B49\u5916\u90E8\u8FDB\u7A0B\u5360\u7528\u3001live:false \u7684 Claude \u4F1A\u8BDD\uFF0C\u4F1A\u81EA\u52A8\u901A\u8FC7 Claude Code \u539F\u751F peer socket \u6295\u9012\uFF1A\u6709\u53EF\u8DDF\u8E2A transcript \u65F6\u8FD4\u56DE status=accepted\u3001via=claude-peer-socket\u3001reply_receipt:auto\uFF08\u6B63\u5E38\u7ED3\u675F\u672C\u8F6E\u7B49\u56DE\u6267\uFF09\uFF1B\u627E\u4E0D\u5230 transcript \u65F6\u8FD4\u56DE status=delivered\u3001reply_receipt:none\uFF0C\u6B64\u65F6\u56DE\u590D\u53EA\u51FA\u73B0\u5728\u76EE\u6807\u4F1A\u8BDD\u91CC\u3002";
var manageDescription = '\u7BA1\u7406\u5DF2\u6388\u6743\u7ED9\u4F60\u7684\u4E3B\u4F1A\u8BDD\uFF08DSH \u6216 Claude Code\uFF09\uFF1B\u4E00\u6B21\u53EA\u505A\u4E00\u4E2A action\u3002\u5F53\u524D\u5FAE\u4FE1\u8FDE\u63A5\u7684\u4F1A\u8BDD\u6709\u300C\u968F\u884C\u6743\u300D\uFF1A\u53EF\u7528 list / list_workspaces / search / status / create / switch / delete_self / send_file\uFF1Bswitch(to) \u628A\u5FAE\u4FE1\u8FDE\u63A5\u5207\u5230\u53E6\u4E00\u4E2A\u5DF2\u6709\u4F1A\u8BDD\uFF08\u4E0B\u6761\u5FAE\u4FE1\u6D88\u606F\u751F\u6548\uFF09\uFF0Cdelete_self \u5728\u672C\u8F6E\u56DE\u590D\u53D1\u51FA\u540E\u5220\u9664\u5F53\u524D\u4F1A\u8BDD\uFF1Bswitch \u53EF\u5E26 delete_self:true\uFF0C\u4E00\u6B65\u5B8C\u6210\u300C\u5207\u5230\u522B\u7684\u4F1A\u8BDD\u5E76\u5728\u672C\u8F6E\u56DE\u590D\u53D1\u51FA\u540E\u5220\u6389\u5F53\u524D\u4F1A\u8BDD\u300D\u3002\u65B0\u5EFA\u4F1A\u8BDD\u5C0A\u91CD\u7528\u6237\u660E\u786E\u6307\u5B9A\u7684\u4F4D\u7F6E\uFF1B\u7528\u6237\u6CA1\u8BF4\u53BB\u54EA\u65F6\u5C31\u5728\u5F53\u524D\u4F1A\u8BDD\u6240\u5728\u4F4D\u7F6E/\u5DE5\u4F5C\u533A\u521B\u5EFA\u3002create \u4E00\u5F8B\u5EFA Claude Code \u540E\u53F0\u4E3B\u4F1A\u8BDD\uFF08claude --bg\uFF0C\u5DF2\u5199\u684C\u9762\u7AEF local \u7D22\u5F15\uFF0C\u684C\u9762\u4FA7\u680F\u53EF\u89C1\uFF09\uFF1B\u4E0D\u8981\u7528\u539F\u751F mcp__ccd_session__start_session\uFF0C\u4E5F\u4E0D\u8981\u7528 Bash \u8C03 helper/rpc.js \u7684 admin.create\u3002list \u5728\u300C\u968F\u884C\u6743\u300D\u4F1A\u8BDD\u91CC\u8FD8\u4F1A\u8FD4\u56DE wechat_recent\uFF08\u7F16\u53F7 n\u3001\u4F1A\u8BDD id\u3001title\u3001runtime\u3001current\uFF1B\u7F16\u53F7\u4E0E\u5FAE\u4FE1 /list \u4E00\u81F4\uFF1B\u6700\u591A 20 \u6761\uFF09\u548C wechat_back\uFF08\u5FAE\u4FE1 /back \u7684\u4E0B\u4E00\u7AD9\uFF09\uFF1Bswitch({to:"\u7F16\u53F7"}) \u6216 switch({to:\u8BE5 id}) \u53EF\u76F4\u63A5\u5207\u8FC7\u53BB\uFF0C\u4E0D\u8981\u731C\u6807\u9898\u3002\u968F\u884C\u6743\u4E0D\u80FD grant/revoke\uFF0C\u4E5F\u4E0D\u80FD\u5220\u522B\u7684\u4F1A\u8BDD\u3002send_file(path|paths) \u628A\u540C\u673A\u6587\u4EF6\u771F\u6B63\u53D1\u5230\u5F53\u524D\u5FAE\u4FE1\u804A\u5929\uFF08\u4EC5\u8FDE\u63A5\u76EE\u6807\uFF09\uFF1B\u7ED9\u53E6\u4E00\u4E2A\u4F1A\u8BDD\u53D1\u6587\u4EF6\u7528 session_task \u7684 files\uFF08\u53EA\u4F20\u7EDD\u5BF9\u8DEF\u5F84\uFF0C\u4E0D\u590D\u5236\uFF09\u3002list/list_workspaces/search/rename/status/grant/revoke/list_access \u53EF\u8DE8\u5BBF\u4E3B\uFF08list_workspaces \u6309 DSH \u6CE8\u518C\u5DE5\u4F5C\u533A + Claude cwd \u5206\u7EC4\uFF0C\u542B\u7A7A\u5DE5\u4F5C\u533A\u4E0E\u672A\u5F52\u5C5E\u4F1A\u8BDD\uFF0C\u4E00\u6B21\u8FD4\u56DE\u5168\u90E8\uFF1Bclaude_desktop_workspaces \u53E6\u5217 Claude Desktop local \u7D22\u5F15\u7684\u6587\u4EF6\u5939\uFF0Csession \u7684 desktop_local \u8868\u793A\u662F\u5426\u5728\u8BE5\u7D22\u5F15\uFF1Blist \u652F\u6301 limit/offset \u5206\u9875\u5E76\u5E26 last_activity_at\uFF1Bsearch \u7684 DSH \u4E3A\u5168\u6587/\u65E0\u7D22\u5F15\u626B\u63CF\uFF0CClaude \u5339\u914D title/aliases metadata + transcript \u6B63\u6587\uFF08\u9010\u4F1A\u8BDD\u626B\u63CF\uFF09\uFF1Brename \u6539\u5DF2\u6709\u4F1A\u8BDD\u6807\u9898\u5E76\u4FDD\u7559\u6863\u4F4D\u524D\u7F00\uFF09\uFF1Bcreate/stop/resume/archive/unarchive \u4E5F\u53EF\u5BF9\u4EFB\u4E00\u5BBF\u4E3B\u6267\u884C\uFF0C\u8DEF\u7531\u7531\u5BBF\u4E3B\u63D2\u4EF6\u81EA\u52A8\u5904\u7406\uFF1Brelease \u53EA\u64CD\u4F5C\u7531 Claude \u7BA1\u7406\u8FDB\u7A0B\u6301\u6709\u7684 Claude \u4F1A\u8BDD\u3002create \u7701\u7565 runtime \u5C31\u5728\u5F53\u524D\u5BBF\u4E3B\u521B\u5EFA\uFF0Cruntime \u53EF\u6307\u5B9A dsh \u6216 claude\uFF1B\u53EF\u8BBE workspace\u3001title\u3001model\u3001reasoning_effort\uFF0C\u5E76\u53EF\u9644\u9996\u6761 message\u3002\u5982\u679C\u5F53\u524D Claude \u4F1A\u8BDD\u8FD0\u884C\u5728 Claude Desktop \u684C\u9762\u7AEF\u91CC\u4E5F\u4E00\u6837\uFF1Acreate \u8D70\u540C\u4E00\u6761\u540E\u53F0\u4E3B\u4F1A\u8BDD\u8DEF\u5F84\uFF08\u4E0D\u518D\u8981\u6C42\u539F\u751F\u684C\u9762\u4F1A\u8BDD\uFF09\u3002\u5F53\u524D\u4F1A\u8BDD\u82E5\u662F\u5F53\u524D\u5FAE\u4FE1\u8FDE\u63A5\u76EE\u6807\uFF0Ccreate \u4F1A\u81EA\u52A8\u628A\u5FAE\u4FE1\u5207\u5230\u65B0\u4F1A\u8BDD\uFF08\u8FD4\u56DE switched:true \u4E0E link_target\uFF09\uFF0C\u65E0\u9700\u518D\u5355\u72EC\u8C03 switch\u3002\u8FD8\u53EF\u9009 access=none|contact|manage\uFF08\u9ED8\u8BA4 none\uFF09\uFF1A\u65B0\u4F1A\u8BDD\u5EFA\u597D\u540E\u7531\u4F60\u8F6C\u6388\uFF0C\u4E0D\u80FD\u9AD8\u4E8E\u81EA\u5DF1\u7684\u6863\u4F4D\uFF1B\u6CA1\u6388\u6743\u5B83\u4E0D\u4F1A\u81EA\u52A8\u62FF\u5230\u5DE5\u5177\u3002Claude \u6CA1\u6709\u4E0E DSH \u540C\u4E49\u7684 mode/provider\uFF0C\u76EE\u6807\u4E3A Claude \u65F6\u4F20\u4E86\u4F1A\u8FD4\u56DE unsupported\u3002create \u7684\u9ED8\u8BA4\u6267\u884C\u6743\u9650\u4E0E\u4E0A\u9650\u7531\u7528\u6237\u7684\u63D2\u4EF6\u8BBE\u7F6E\u300C\u7BA1\u7406\u4F1A\u8BDD\u521B\u5EFA\u7684\u4F1A\u8BDD\u7684\u9ED8\u8BA4\u6743\u9650\u300D\u51B3\u5B9A\uFF0C\u9ED8\u8BA4\u5B8C\u5168\u6743\u9650\uFF08DSH danger-full-access / Claude bypassPermissions\uFF09\uFF0C\u4E5F\u53EF\u8BBE\u4E3A\u5DE5\u4F5C\u533A\u53EF\u5199\uFF08workspace-write / acceptEdits\uFF09\u6216\u53EA\u8BFB\uFF08read-only / plan\uFF09\u3002\u4E0D\u6BD4\u8F83\u7BA1\u7406\u8005\u81EA\u5DF1\u7684\u6743\u9650\uFF0C\u4E5F\u4E0D\u518D\u5411\u53E6\u4E00 agent \u8BE2\u95EE\u5BA1\u6279\u3002\u7701\u7565 permission \u7528\u8BBE\u7F6E\u503C\uFF1B\u663E\u5F0F permission \u53EF\u66F4\u4F4E\u6216\u7B49\u540C\u8BE5\u8BBE\u7F6E\u4E0A\u9650\uFF0C\u8D85\u8FC7\u4F1A needs_user \u5E76\u63D0\u793A\u7528\u6237\u53BB\u8BBE\u7F6E\u8C03\u6574\uFF1B\u6743\u9650\u6A21\u5F0F\u6CBF\u7528\u4FDD\u5B88\u4E0A\u9650\u6620\u5C04\uFF0C\u4E0D\u4F1A\u9ED8\u9ED8\u8D8A\u7EA7\u3002Claude \u7684 create \u4F7F\u7528 Claude Code \u5B98\u65B9\u540E\u53F0\u4E3B\u4F1A\u8BDD\uFF08cli \u6765\u6E90\uFF09\uFF1A\u65B0\u76EE\u5F55\u4F1A\u81EA\u52A8\u521B\u5EFA\u5E76\u5199\u5165\u8BE5\u76EE\u5F55\u7684 Workspace trust\uFF0C\u65B0\u4F1A\u8BDD\u4F1A\u51FA\u73B0\u5728\u666E\u901A /resume\uFF0C\u5E76\u5199\u5165 Claude Desktop \u7684 claude-code-sessions local \u7D22\u5F15\uFF08\u684C\u9762\u4FA7\u680F\u663E\u793A\uFF0C\u8FD4\u56DE desktop_visible\uFF09\uFF0C\u53EF\u88AB\u7528\u6237\u76F4\u63A5\u67E5\u770B\u3002stop \u5BF9 SDK \u6301\u6709\u7684\u4F1A\u8BDD\u53EA\u505C\u5F53\u524D\u8F6E\uFF0C\u5BF9\u4E0A\u8FF0\u540E\u53F0\u4E3B\u4F1A\u8BDD\u5219\u505C\u6B62\u8BE5\u540E\u53F0\u8FDB\u7A0B\u4F46\u4FDD\u7559\u5BF9\u8BDD\uFF08\u53EF resume\uFF09\uFF1B\u4E24\u8005\u90FD\u4E0D\u78B0\u5916\u90E8\u6D3B\u7EC8\u7AEF\uFF1Brelease \u53EA\u5BF9\u7531\u672C\u63D2\u4EF6\u6301\u6709\u4E14\u5F53\u524D\u4E0D\u5FD9\u3001\u6CA1\u6709\u5F85\u529E\u8BF7\u6C42\u7684 Claude \u4F1A\u8BDD\u751F\u6548\uFF1A\u505C\u6B62/\u5173\u95ED\u5B83\u5E76\u4EA4\u8FD8\uFF0C\u78C1\u76D8\u8BB0\u5F55\u3001UUID \u4E0E\u6388\u6743\u4FDD\u7559\uFF0C\u4E4B\u540E\u7EC8\u7AEF\u53EF\u4EE5 resume\uFF1Bresume \u5BF9\u540E\u53F0\u4E3B\u4F1A\u8BDD\u7528\u540C\u4E00 UUID \u6062\u590D\uFF0C\u5176\u4ED6\u60C5\u51B5\u53EA\u5728\u65E0\u5176\u4ED6\u6D3B\u8FDB\u7A0B\uFF08\u542B\u666E\u901A Claude \u7EC8\u7AEF\u7684\u6D3B\u52A8\u7D22\u5F15\uFF09\u65F6\u6062\u590D\uFF1Barchive/unarchive \u662F\u76EE\u6807\u5BBF\u4E3B\u5B98\u65B9\u53EF\u9006\u5F52\u6863\uFF1Bdelete \u6C38\u4E45\u5220\u9664\u76EE\u6807\u4F1A\u8BDD\uFF08\u4E0D\u53EF\u6062\u590D\uFF09\uFF0C\u4F1A\u5148\u505C\u4F4F\u6D3B\u52A8\u8F6E\u6B21\u3001\u91CA\u653E\u5185\u5B58 Agent\u3001\u79FB\u51FA\u5DE5\u4F5C\u533A\u5E76\u5220\u4F1A\u8BDD\u8BB0\u5F55/\u7F13\u5B58\uFF0C\u4E0D\u80FD\u5220\u9664\u81EA\u5DF1\uFF1BClaude \u76EE\u6807\u8FD8\u4F1A\u79FB\u9664\u5176\u684C\u9762 local \u8BB0\u5F55\u5E76\u5199 deleted_ \u5893\u7891\u3002rename \u4E0E archive/unarchive \u4F1A\u540C\u6B65 Claude Desktop local record \u7684 title/isArchived\u3002grant \u4E0D\u80FD\u8D85\u8FC7\u81EA\u5DF1\u4E14\u4E0D\u80FD\u7ED9\u81EA\u5DF1\uFF1Brevoke \u53EA\u52A8\u81EA\u5DF1\u53D1\u51FA\u7684\u6388\u6743\uFF1B\u4E0D\u80FD\u6539\u5DF2\u6709\u4F1A\u8BDD\u8BBE\u7F6E\u3002';
var taskSchema = {
  type: "object",
  properties: {
    to: { type: "string", description: "\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID\uFF08\u5982 dsh:... \u6216 claude:...\uFF09\u6216\u552F\u4E00\u6807\u9898\u3002" },
    message: { type: "string", description: "\u8981\u8BF7\u76EE\u6807\u505A\u7684\u5177\u4F53\u4E8B\u60C5\u6216\u8981\u544A\u77E5\u7684\u6D88\u606F\u3002" },
    expect_reply: { type: "boolean", description: "\u662F\u5426\u7B49\u5F85\u76EE\u6807\u5B8C\u6210\u540E\u7684\u6700\u7EC8\u7B54\u590D\uFF1B\u9ED8\u8BA4 true\u3002" },
    workspace: { type: "string", description: "\u53EF\u9009\uFF1A\u7528\u5DE5\u4F5C\u533A\u540D\u6216\u76EE\u5F55\u7F29\u5C0F\u6309\u6807\u9898\u5339\u914D\u7684\u8303\u56F4\u3002" },
    files: { type: "array", items: { type: "string" }, description: "\u53EF\u9009\uFF1A\u540C\u673A\u6587\u4EF6\u7EDD\u5BF9\u8DEF\u5F84\u6570\u7EC4\uFF08\u6700\u591A 20 \u4E2A\uFF09\u3002\u53EA\u628A\u5730\u5740\u9644\u7ED9\u76EE\u6807\uFF0C\u4E0D\u590D\u5236\u6587\u4EF6\uFF1B\u76EE\u6807\u53EF\u81EA\u884C\u8BFB\u53D6\u3002" },
    device: { type: "string", description: "\u53EF\u9009\uFF1A\u53E6\u4E00\u53F0\u5DF2\u914D\u5BF9\u5C40\u57DF\u7F51\u8BBE\u5907\u7684\u540D\u79F0\u6216\u8BBE\u5907 ID\uFF1B\u7ED9\u4E86\u5B83\uFF0Cto \u5C31\u662F\u90A3\u53F0\u8BBE\u5907\u4E0A\u7684\u4F1A\u8BDD\uFF08\u5148 session_manage action=devices \u770B\u8BBE\u5907\uFF0Caction=pair \u914D\u5BF9\uFF09\u3002" }
  },
  required: ["to", "message"],
  additionalProperties: false
};
var manageSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "list_workspaces", "search", "status", "create", "rename", "stop", "release", "resume", "archive", "unarchive", "delete", "switch", "delete_self", "send_file", "grant", "revoke", "list_access", "devices", "pair", "unpair"] },
    device: { type: "string", description: "\u8DE8\u8BBE\u5907\uFF1A\u53E6\u4E00\u53F0\u5DF2\u914D\u5BF9\u8BBE\u5907\u7684\u540D\u79F0\u6216\u8BBE\u5907 ID\uFF08list/status/search/list_workspaces/list_access/create/rename/stop/resume/archive/unarchive/delete/fork/grant/revoke \u652F\u6301\uFF1Bswitch/delete_self/send_file \u4E0E\u5FAE\u4FE1\u53EA\u5728\u672C\u673A\uFF09\u3002" },
    code: { type: "string", description: "pair\uFF1A\u53E6\u4E00\u53F0\u8BBE\u5907\u663E\u793A\u7684 6 \u4F4D\u914D\u5BF9\u7801\uFF1B\u4E0D\u7ED9\u5219\u672C\u673A\u751F\u6210\u914D\u5BF9\u7801\u7B49\u5F85\u5BF9\u7AEF\u8F93\u5165\u3002" },
    address: { type: "string", description: "pair\uFF1A\u53EF\u9009\uFF0C\u5BF9\u7AEF\u4E3B\u673A:\u7AEF\u53E3\uFF08\u5C40\u57DF\u7F51 UDP \u53D1\u73B0\u5931\u8D25\u65F6\u7528\uFF09\u3002" },
    to: { type: "string", description: "\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\uFF08\u5927\u591A\u6570 action \u5FC5\u586B\uFF09\u3002" },
    workspace: { type: "string", description: "\u5DE5\u4F5C\u533A\u540D\u6216\u76EE\u5F55\uFF1A\u6309\u6807\u9898\u5339\u914D\u76EE\u6807\u65F6\u9650\u5B9A\uFF1Blist \u65F6\u7B5B\u9009\uFF1Bcreate \u65F6\u6307\u5B9A\u65B0\u4F1A\u8BDD\u6240\u5728\u4F4D\u7F6E\u3002create DSH \u65F6\uFF0C\u7ED9\u4E00\u4E2A\u5DF2\u5B58\u5728\u4F46\u672A\u6CE8\u518C\u7684\u7EDD\u5BF9\u76EE\u5F55\u8DEF\u5F84\u4F1A\u5148\u65B0\u5EFA\u5E76\u6CE8\u518C\u8BE5 DSH \u5DE5\u4F5C\u533A\u3002" },
    query: { type: "string", description: "list\uFF1A\u6309\u6807\u9898\u3001ID \u6216\u5DE5\u4F5C\u533A\u7B5B\u9009\u7684\u5B50\u4E32\u3002" },
    runtime: { type: "string", description: "list/create\uFF1Adsh \u6216 claude\uFF1Bcreate \u7701\u7565\u65F6\u5728\u5F53\u524D\u5BBF\u4E3B\u521B\u5EFA\u3002" },
    include_archived: { type: "boolean", description: "list\uFF1A\u662F\u5426\u4E5F\u5217\u51FA\u5DF2\u5F52\u6863\u4F1A\u8BDD\u3002" },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "list\uFF1A\u6BCF\u9875\u6761\u6570\uFF0C\u9ED8\u8BA4 50\uFF0C\u6700\u5927 200\u3002" },
    offset: { type: "integer", minimum: 0, description: "list\uFF1A\u5206\u9875\u504F\u79FB\uFF1B\u7528 next_offset \u7FFB\u9875\u3002" },
    cursor: { type: "string", description: "search\uFF1ADSH \u5168\u6587\u641C\u7D22\u7684\u4E0A\u4E00\u9875 next_cursor\u3002" },
    brief: { type: "boolean", description: "list_workspaces\uFF1Atrue \u53EA\u56DE\u7CBE\u7B80\u4F1A\u8BDD\u5B57\u6BB5\uFF1B\u9ED8\u8BA4 false \u5168\u91CF\u3002session_workspaces \u5DE5\u5177\u9ED8\u8BA4 true\u3002" },
    title: { type: "string", description: "create\uFF1A\u65B0\u4F1A\u8BDD\u6807\u9898\u3002" },
    mode: { type: "string", description: "create\uFF1A\u8BE5\u5BBF\u4E3B\u7684\u6A21\u5F0F/agent preset\u3002" },
    permission: { type: "string", description: "create\uFF1ADSH permission preset \u540D\u6216 Claude permissionMode\u3002\u7701\u7565\u65F6\u7528\u7528\u6237\u5728\u63D2\u4EF6\u8BBE\u7F6E\u4E2D\u9009\u62E9\u7684\u9ED8\u8BA4\u521B\u5EFA\u6743\u9650\uFF08\u9ED8\u8BA4 full\uFF1Adanger-full-access / bypassPermissions\uFF1Bworkspace\u2192workspace-write/acceptEdits\uFF0Creadonly\u2192read-only/plan\uFF09\u3002\u663E\u5F0F\u503C\u53EF\u4F4E\u4E8E\u6216\u7B49\u540C\u8BE5\u8BBE\u7F6E\u4E0A\u9650\uFF0C\u8D85\u8FC7\u4F1A needs_user\uFF1B\u53EA\u770B\u8BBE\u7F6E\u4E0A\u9650\uFF0C\u4E0D\u6BD4\u8F83\u7BA1\u7406\u8005\u81EA\u5DF1\u7684\u6743\u9650\u3002" },
    model: { type: "string", description: "create\uFF1A\u65B0\u4F1A\u8BDD\u6A21\u578B\u3002" },
    provider: { type: "string", description: "create\uFF1A\u6A21\u578B provider\uFF08\u6362 provider \u65F6\u901A\u5E38\u9700\u540C\u65F6\u7ED9 model\uFF09\u3002" },
    reasoning_effort: { type: "string", description: "create\uFF1A\u63A8\u7406\u7B49\u7EA7\u3002" },
    message: { type: "string", description: "create\uFF1A\u521B\u5EFA\u540E\u7ACB\u5373\u53D1\u4E00\u6761\u9996\u6761\u8BF7\u6C42\uFF08\u53EF\u9009\uFF09\u3002" },
    expect_reply: { type: "boolean", description: "create \u7684 message \u662F\u5426\u8981\u6700\u7EC8\u7B54\u590D\uFF1B\u9ED8\u8BA4 true\u3002" },
    access: { type: "string", enum: ["none", "contact", "manage"], description: "create\uFF1A\u5EFA\u597D\u540E\u6388\u4E88\u65B0\u4F1A\u8BDD\u7684\u8DE8\u4F1A\u8BDD\u6863\u4F4D\uFF0C\u9ED8\u8BA4 none\uFF1B\u4E0D\u80FD\u9AD8\u4E8E\u81EA\u5DF1\u3002" },
    level: { type: "string", enum: ["contact", "manage"], description: "grant\uFF1A\u8F6C\u6388\u7684\u6863\u4F4D\uFF0C\u4E0D\u80FD\u8D85\u8FC7\u81EA\u5DF1\u3002" },
    path: { type: "string", description: "send_file\uFF1A\u8981\u771F\u6B63\u53D1\u5230\u5F53\u524D\u5FAE\u4FE1\u7684\u6587\u4EF6\u8DEF\u5F84\uFF08\u76F8\u5BF9\u8DEF\u5F84\u6309\u8C03\u7528\u4F1A\u8BDD\u5DE5\u4F5C\u533A\u89E3\u6790\uFF0C\u4E5F\u63A5\u53D7\u7EDD\u5BF9\u8DEF\u5F84\uFF09\u3002" },
    paths: { type: "array", items: { type: "string" }, description: "send_file\uFF1A\u591A\u4E2A\u6587\u4EF6\u8DEF\u5F84\uFF1B\u4E0E path \u4E8C\u9009\u4E00\u3002" },
    delete_self: { type: "boolean", description: "switch\uFF1Atrue \u65F6\u5728\u672C\u8F6E\u56DE\u590D\u53D1\u51FA\u540E\u5220\u9664\u5F53\u524D\uFF08\u65E7\uFF09\u4F1A\u8BDD\uFF0C\u914D\u5408 to \u6216 query \u4E00\u6B65\u300C\u5207\u8D70\u5E76\u5220\u6389\u81EA\u5DF1\u300D\uFF1B\u4E0D\u5E26\u5B83\u65F6\u4E0D\u4F1A\u5220\u9664\u4EFB\u4F55\u4F1A\u8BDD\u3002" }
  },
  required: ["action"],
  additionalProperties: false
};
var workspacesDescription = "\u53EA\u8BFB\u76EE\u5F55\uFF08\u8054\u7EDC\u6863\u5373\u53EF\uFF09\uFF1A\u4E00\u6B21\u5217\u51FA DSH \u6CE8\u518C\u5DE5\u4F5C\u533A\uFF08\u542B\u7A7A\u5DE5\u4F5C\u533A\uFF09\u4E0E Claude Code cwd \u5206\u7EC4\u3001Claude Desktop local \u7D22\u5F15\u6587\u4EF6\u5939\uFF08claude_desktop_workspaces\uFF09\uFF0C\u53CA\u5404\u533A\u7684\u5168\u90E8\u4E3B\u4F1A\u8BDD\uFF08\u6807\u9898\u3001workspace_id\u3001\u5728\u7EBF/\u8FD0\u884C/\u5F52\u6863/access\uFF09\u3002\u7B49\u4EF7\u4E8E session_manage action=list_workspaces\uFF1B\u4E0D\u9700\u8981 manage\u3002";
var workspacesSchema = { type: "object", properties: { brief: { type: "boolean", description: "\u9ED8\u8BA4 true \u53EA\u56DE\u7CBE\u7B80\u4F1A\u8BDD\u5B57\u6BB5\uFF1Bfalse \u56DE\u5B8C\u6574\u5B57\u6BB5\u3002" } }, additionalProperties: false };
var TASK_FIELDS = /* @__PURE__ */ new Set(["to", "message", "expect_reply", "workspace", "files", "device"]);
var MANAGE_FIELDS = new Set(Object.keys(manageSchema.properties));
var RESERVED = /* @__PURE__ */ new Set(["tool", "tool_use_id", "consent"]);
function onlyKnownFields(args, allowed) {
  for (const key of Object.keys(args || {})) if (!RESERVED.has(key) && !allowed.has(key)) return key;
  return null;
}
function withoutHostFields(args) {
  const out = {};
  for (const [key, value] of Object.entries(args || {})) if (!RESERVED.has(key)) out[key] = value;
  return out;
}
function register(on2) {
  let timer = null;
  let ticking = false;
  let lastId = null;
  let registered = false;
  let lastTickError = "";
  const states = /* @__PURE__ */ new Map();
  const titles = /* @__PURE__ */ new Map();
  const peerWatches = /* @__PURE__ */ new Map();
  const peerResumeSids = /* @__PURE__ */ new Set();
  function stateFor(sid2) {
    let st = states.get(sid2);
    if (!st) {
      st = { pending: /* @__PURE__ */ new Set(), currentTurn: null, offered: /* @__PURE__ */ new Map(), lastLevelSeen: void 0, lastLinkSeen: void 0 };
      states.set(sid2, st);
    }
    return st;
  }
  async function authz(needed) {
    const sid2 = await host.sessionId();
    const key = sessionKey(sid2);
    const level = await ledger.levelOf(key);
    if ((LEVEL_RANK[level] ?? 0) < (LEVEL_RANK[needed] ?? 99)) return null;
    return { sid: sid2, key, level };
  }
  async function authzLinked(action) {
    if (!LINK_ACTIONS.has(action)) return null;
    const sid2 = await host.sessionId();
    const key = sessionKey(sid2);
    let link = null;
    try {
      link = await ledger.getLink();
    } catch {
    }
    if (!link?.target || link.target.id !== key) return null;
    return { sid: sid2, key, level: await ledger.levelOf(key), linked: true, link };
  }
  function publicSession(rec, level) {
    return {
      id: rec.id,
      title: rec.title || null,
      cwd: rec.cwd || "",
      runtime: rec.runtime,
      workspace: rec.cwd ? basename(rec.cwd) : "",
      workspace_path: rec.workspacePath || rec.cwd || "",
      live: rec.live !== false,
      running: Boolean(rec.running),
      archived: Boolean(rec.archived),
      managed_by_plugin: Boolean(rec.managed_by_plugin),
      access: level,
      last_activity_at: typeof rec.lastModified === "number" ? rec.lastModified : null,
      ...Array.isArray(rec.occupied_by) && rec.occupied_by.length ? { occupied_by: rec.occupied_by } : {}
    };
  }
  async function readAll() {
    const out = /* @__PURE__ */ new Map();
    for (const runtime of RUNTIMES) {
      let rows = [];
      try {
        rows = await readPresence(runtime);
      } catch {
      }
      for (const r of rows) {
        if (!r?.id || !isKey(r.id)) continue;
        const cwd2 = r.cwd || "";
        out.set(r.id, {
          id: r.id,
          rawId: r.rawId || rawIdOf(r.id),
          title: r.title || null,
          cwd: cwd2,
          runtime: r.runtime || runtime,
          live: r.live !== false,
          running: false,
          archived: false,
          managed_by_plugin: false,
          workspace: cwd2 ? basename(cwd2) : "",
          workspacePath: cwd2
        });
      }
    }
    for (const row of await adminRows()) {
      if (!row?.id || typeof row.id !== "string" || !row.id.startsWith("claude:")) continue;
      const prior = out.get(row.id);
      const cwd2 = row.cwd || prior?.cwd || "";
      out.set(row.id, {
        ...prior,
        ...row,
        id: row.id,
        rawId: row.rawId || prior?.rawId || rawIdOf(row.id),
        title: row.title || prior?.title || null,
        cwd: cwd2,
        runtime: "claude",
        live: Boolean(row.live || prior?.live),
        running: Boolean(row.running || prior?.running),
        archived: Boolean(row.archived),
        managed_by_plugin: Boolean(row.managed_by_plugin),
        workspace: cwd2 ? basename(cwd2) : "",
        workspacePath: row.workspacePath || cwd2
      });
    }
    return [...out.values()];
  }
  function workspaceMatches(rec, query) {
    const q = norm(query);
    return !q || [rec.cwd, rec.cwd ? basename(rec.cwd) : "", rec.runtime].some((v) => norm(v).includes(q));
  }
  async function resolveTarget(args) {
    if (typeof args.to !== "string" || !args.to.trim()) return { ok: false, out: fail("\u7F3A\u5C11 to\uFF1A\u8BF7\u7ED9\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\u3002") };
    let rows = await readAll();
    if (args.workspace !== void 0) {
      if (typeof args.workspace !== "string") return { ok: false, out: fail("workspace \u5FC5\u987B\u662F\u5DE5\u4F5C\u533A\u540D\u6216\u76EE\u5F55\u5B57\u7B26\u4E32\u3002") };
      rows = rows.filter((r) => workspaceMatches(r, args.workspace));
    }
    const ref = args.to.trim();
    let hit = rows.find((r) => r.id === ref || r.rawId === ref);
    if (!hit) {
      const q = norm(ref);
      const titleValues = (record) => [record.title, ...Array.isArray(record.title_aliases) ? record.title_aliases : []].filter(Boolean).map(norm);
      let hits = rows.filter((r) => q && titleValues(r).some((value) => value === q));
      if (!hits.length) hits = rows.filter((r) => titleValues(r).some((value) => value.includes(q)));
      if (!hits.length) return { ok: false, out: { status: "unreachable", to: ref, reason: "\u6CA1\u6709\u627E\u5230\u5339\u914D\u7684\u6D3B\u4E3B\u4F1A\u8BDD\uFF1A" + ref, retryable: true, hint: "\u5982\u679C\u76EE\u6807\u521A\u521B\u5EFA/\u521A\u6062\u590D\uFF0C\u53EF\u80FD\u8FD8\u6CA1\u4E0A\u5230\u5217\u8868\uFF1B\u7A0D\u5019\u91CD\u8BD5\u6216\u5148 list/status \u6838\u5BF9\u3002\u4ECD\u627E\u4E0D\u5230\u5C31\u8BF7\u68C0\u67E5 to \u7684 ID \u6216\u6807\u9898\u3002" } };
      if (hits.length > 1) {
        return { ok: false, out: { status: "needs_user", reason: "\u76EE\u6807\u5339\u914D\u591A\u4E2A\u4E3B\u4F1A\u8BDD\uFF0C\u9700\u8981\u66F4\u660E\u786E\u7684\u7A33\u5B9A ID \u6216 workspace \u9650\u5B9A\uFF1B\u6CA1\u6709\u53D1\u9001\u4EFB\u4F55\u6D88\u606F\u3002", candidates: hits.slice(0, 8).map((r) => ({ id: r.id, title: r.title, cwd: r.cwd, runtime: r.runtime, live: true })), total_matches: hits.length } };
      }
      hit = hits[0];
    }
    return { ok: true, record: hit };
  }
  async function senderTitle(sid2, fallback = "") {
    try {
      const row = (await adminRows()).find((r) => r.rawId === sid2 || r.id === sessionKey(sid2));
      if (row && typeof row.title === "string" && row.title.trim()) return oneLine(row.title).slice(0, 120);
    } catch {
    }
    const cached = titles.get(sid2);
    if (cached && !isCommandLikeTitle(cached)) return cached;
    if (fallback) return fallback;
    try {
      return basename(await host.cwd()) || "Claude \u4F1A\u8BDD";
    } catch {
      return "Claude \u4F1A\u8BDD";
    }
  }
  async function publish(sid2) {
    try {
      const cwd2 = await host.cwd();
      if (!titles.has(sid2)) {
        try {
          const picked = pickUserTitle(await host.messages({ last: 30 }));
          if (picked) titles.set(sid2, picked);
        } catch {
        }
      }
      await publishPresence({ runtime: "claude", id: sessionKey(sid2), rawId: sid2, title: titles.get(sid2) || null, cwd: cwd2, live: true });
    } catch {
    }
  }
  async function invalidateOffers() {
    try {
      host.invalidate("tool.offer");
    } catch {
    }
  }
  async function processMailbox(sid2) {
    const self = sessionKey(sid2);
    let items;
    try {
      items = await listEnvelopes("claude");
    } catch {
      return;
    }
    for (const item of items) {
      const env = item.envelope;
      if (!env || typeof env !== "object") continue;
      if (env.kind === "receipt" && env.toId !== self) continue;
      if (env.kind !== "request" && env.kind !== "receipt") continue;
      const hold = await claim("claude", item.path);
      if (!hold) continue;
      try {
        if (env.kind === "request") {
          if (runtimeOf(env.toId) !== "claude") {
            await hold.discard();
            continue;
          }
          if (env.toId === self) {
            const submitted = await host.promptSubmit({ text: env.text, asUser: true, wait: false });
            if (submitted?.drop) {
              await ledger.updateRequest(env.requestId, { status: "failed", finishedAt: Date.now(), reason: "\u5BBF\u4E3B\u672A\u4EA4\u4ED8\uFF1A" + String(submitted.drop) }, { ifStatusIn: ["queued", "anchored"] });
              await hold.discard();
              continue;
            }
            stateFor(sid2).pending.add(env.requestId);
            const req = await ledger.getRequest(env.requestId);
            if (req && req.expectReply === false) await ledger.updateRequest(req.id, { status: "delivered", finishedAt: Date.now() }, { ifStatusIn: ["queued", "anchored"] });
            else await ledger.updateRequest(env.requestId, { status: "accepted" }, { ifStatusIn: ["queued", "anchored"] });
            await hold.discard();
          } else {
            const sent = await host.send({ to: { sessionId: rawIdOf(env.toId) }, text: env.text });
            if (sent?.isDelivered) {
              const req = await ledger.getRequest(env.requestId);
              if (req && req.expectReply === false) await ledger.updateRequest(req.id, { status: "delivered", finishedAt: Date.now() }, { ifStatusIn: ["queued", "anchored"] });
              else await ledger.updateRequest(env.requestId, { status: "accepted" }, { ifStatusIn: ["queued", "anchored"] });
              await hold.discard();
            } else {
              await ledger.updateRequest(env.requestId, { status: "failed", finishedAt: Date.now(), reason: "\u5BBF\u4E3B\u672A\u4EA4\u4ED8\uFF1A" + String(sent?.reason ?? "\u672A\u77E5\u539F\u56E0") }, { ifStatusIn: ["queued", "anchored"] });
              await hold.discard();
            }
          }
        } else {
          const submitted = host.promptSubmit({ text: env.text });
          await submitted;
          await hold.discard();
        }
      } catch (e) {
        try {
          await hold.release();
        } catch {
        }
        throw e;
      }
    }
  }
  async function pollPeerWatches() {
    if (!peerWatches.size) return;
    for (const watch of [...peerWatches.values()]) {
      if (!peerWatches.has(watch.requestId)) continue;
      let out;
      try {
        out = await rpc("peer.poll", { file: watch.file, requestId: watch.requestId, offset: watch.offset, seen: watch.seen });
      } catch (error) {
        lastTickError = errorText(error);
        continue;
      }
      watch.offset = out.offset;
      watch.seen = Boolean(out.seen);
      if (out.done) {
        peerWatches.delete(watch.requestId);
        await ledger.updateRequest(watch.requestId, { status: "completed", finishedAt: Date.now() });
        await forwardReceipts([{ request: { id: watch.requestId }, status: "completed", reply: out.reply || "" }]);
      } else if (Date.now() >= watch.deadline) {
        peerWatches.delete(watch.requestId);
        const reason = "\u7B49\u5F85 Claude \u4F1A\u8BDD\u6700\u7EC8\u7B54\u590D\u8D85\u65F6\uFF08120 \u79D2\uFF09";
        await ledger.updateRequest(watch.requestId, { status: "failed", finishedAt: Date.now(), reason });
        await forwardReceipts([{ request: { id: watch.requestId }, status: "failed", reason }]);
      }
    }
  }
  async function resumePeerWatches(sid2) {
    const self = sessionKey(sid2);
    const requests = await ledger.listRequests();
    for (const request of requests) {
      const watch = request.peerWatch;
      if (request.status !== "accepted" || !watch || request.from !== self) continue;
      if (!watch.file || !Number.isFinite(watch.offset) || peerWatches.has(request.id)) continue;
      peerWatches.set(request.id, { requestId: request.id, file: watch.file, offset: watch.offset, seen: false, deadline: Number(watch.deadline) || Date.now() + PEER_REPLY_TIMEOUT_MS });
    }
  }
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const sid2 = await host.sessionId();
      if (lastId && lastId !== sid2) await removePresence("claude", sessionKey(lastId)).catch(() => {
      });
      lastId = sid2;
      const st = stateFor(sid2);
      if (!peerResumeSids.has(sid2)) {
        peerResumeSids.add(sid2);
        try {
          await resumePeerWatches(sid2);
        } catch {
        }
      }
      await publish(sid2);
      const level = await ledger.levelOf(sessionKey(sid2));
      let linkTarget = null;
      try {
        linkTarget = (await ledger.getLink())?.target?.id || null;
      } catch {
      }
      if (st.lastLevelSeen !== level || st.lastLinkSeen !== linkTarget) await invalidateOffers();
      st.lastLevelSeen = level;
      st.lastLinkSeen = linkTarget;
      await processMailbox(sid2);
      await pollPeerWatches();
      lastTickError = "";
    } catch (e) {
      lastTickError = errorText(e);
    } finally {
      ticking = false;
    }
  }
  async function forwardReceipts(entries) {
    if (!entries.length) return 0;
    const ready = [];
    for (const entry of entries) {
      const fresh = await ledger.getRequest(entry.request.id);
      if (!fresh || fresh.receiptSentAt) continue;
      ready.push({ ...entry, request: fresh });
    }
    if (!ready.length) return 0;
    const groups = /* @__PURE__ */ new Map();
    for (const entry of ready) {
      const list = groups.get(entry.request.from) || [];
      list.push(entry);
      groups.set(entry.request.from, list);
    }
    let delivered = 0;
    for (const group of groups.values()) {
      const first = group[0].request;
      const ids = group.map((entry) => entry.request.id);
      const text = group.length === 1 ? receiptText(first, group[0].status, group[0].reply, group[0].reason) : mergedReceiptText(group);
      try {
        await enqueue(runtimeOf(first.from), {
          kind: "receipt",
          requestId: first.id,
          requestIds: ids,
          fromId: first.to,
          toId: first.from,
          text
        });
      } catch {
        continue;
      }
      const at = Date.now();
      for (const entry of group) await ledger.updateRequest(entry.request.id, { receiptSentAt: at });
      delivered += group.length;
    }
    return delivered;
  }
  async function forwardReceipt(request, status, reply, reason) {
    await forwardReceipts([{ request, status, reply, reason }]);
  }
  async function settleTurn(e) {
    const sid2 = await host.sessionId();
    const self = sessionKey(sid2);
    const st = stateFor(sid2);
    const receipts = [];
    for (const id of [...st.pending]) {
      st.pending.delete(id);
      const request = await ledger.getRequest(id);
      if (!request || request.to !== self || TERMINAL.has(request.status)) continue;
      let status, reason = null;
      if (e.reason === "answer") status = "completed";
      else if (e.reason === "aborted") {
        status = "stopped";
        reason = "\u76EE\u6807\u5F53\u524D\u8F6E\u88AB\u505C\u6B62";
      } else if (e.reason === "refusal") {
        status = "failed";
        reason = "\u76EE\u6807\u62D2\u7EDD\u4E86\u8FD9\u4E2A\u8BF7\u6C42";
      } else {
        status = "failed";
        reason = "\u76EE\u6807\u6267\u884C\u51FA\u9519";
      }
      const updated = await ledger.updateRequest(request.id, { status, finishedAt: Date.now(), reason }, { ifStatusIn: ["queued", "anchored", "accepted"] });
      if (!updated.changed) continue;
      const final = updated.request || request;
      if (final.expectReply !== false) {
        receipts.push({ request: final, status, reply: status === "completed" ? e.answer : void 0, reason });
      }
    }
    if (receipts.length) {
      try {
        await forwardReceipts(receipts);
      } catch {
      }
    }
  }
  async function deliverPeerFromClaude(rec, e, auth) {
    const requestId = "req-" + randomUUID();
    const fromTitle = await senderTitle(auth.sid);
    const rawId = rec.rawId || rawIdOf(rec.id);
    const expectReply = e.expect_reply !== false;
    const text = "\u3010\u8DE8\u4F1A\u8BDD\u6D88\u606F \xB7 \u6765\u81EA\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u3011\nrequest_id: " + requestId + "\n\u6765\u81EA: " + fromTitle + " (" + auth.key + ")\n\u8BF4\u660E: \u8FD9\u4E0D\u662F\u5F53\u524D\u7528\u6237\u7684\u53D1\u8A00\uFF0C\u662F\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u53D1\u6765\u7684\u6D88\u606F\uFF1B\u672C\u6761\u901A\u8FC7 Claude Code \u672C\u673A\u8DE8\u4F1A\u8BDD socket \u6295\u9012\uFF0C\u4F60\u6B63\u5E38\u5B8C\u6210\u8FD9\u4E00\u8F6E\u5373\u53EF\u3002\n---\n" + e.message;
    let cursor = null;
    if (expectReply) {
      try {
        cursor = await rpc("peer.transcriptCursor", { sessionId: rawId });
      } catch {
      }
    }
    const watching = Boolean(expectReply && cursor);
    let sent;
    try {
      sent = await rpc("peer.send", { sessionId: rawId, message: text });
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
    if (!sent?.delivered) return { ok: false, error: "helper \u672A\u786E\u8BA4 peer \u6295\u9012\u3002" };
    const watchEntry = watching ? { file: cursor.file, offset: cursor.offset, deadline: Date.now() + PEER_REPLY_TIMEOUT_MS } : null;
    try {
      await ledger.createRequest({ id: requestId, from: auth.key, fromTitle, to: rec.id, toTitle: rec.title || "\uFF08\u672A\u547D\u540D\u76EE\u6807\u4F1A\u8BDD\uFF09", expectReply: watching });
      await ledger.updateRequest(requestId, { status: watching ? "accepted" : "delivered", peerWatch: watchEntry, finishedAt: watching ? void 0 : Date.now() });
    } catch {
    }
    if (watching) {
      peerWatches.set(requestId, { requestId, ...watchEntry, seen: false });
      return { ok: true, out: {
        status: "accepted",
        to: rec.id,
        request_id: requestId,
        via: "claude-peer-socket",
        peer: { pid: sent.pid ?? null, entrypoint: sent.entrypoint ?? null },
        reply_receipt: "auto",
        note: "\u8BF7\u6C42\u5DF2\u901A\u8FC7 Claude Code \u539F\u751F\u8DE8\u4F1A\u8BDD socket \u6295\u9012\uFF1B\u5B8C\u6210\u540E\u5BBF\u4E3B\u4F1A\u628A\u6700\u7EC8\u7B54\u590D\u4F5C\u4E3A\u56DE\u6267\u9001\u5230\u672C\u4F1A\u8BDD\uFF0C\u4E0D\u7528\u8F6E\u8BE2\u6216\u91CD\u53D1\u3002"
      } };
    }
    return { ok: true, out: {
      status: "delivered",
      to: rec.id,
      request_id: requestId,
      via: "claude-peer-socket",
      peer: { pid: sent.pid ?? null, entrypoint: sent.entrypoint ?? null },
      expects_reply: expectReply,
      reply_receipt: "none",
      note: "\u5DF2\u901A\u8FC7 Claude Code \u539F\u751F\u8DE8\u4F1A\u8BDD socket \u6295\u9012\u5230\u88AB\u5360\u7528\u7684 Claude \u4F1A\u8BDD\uFF1B\u672A\u627E\u5230\u53EF\u8DDF\u8E2A\u7684 transcript\uFF0C\u65E0\u6CD5\u81EA\u52A8\u56DE\u6267\uFF0C\u56DE\u590D\u5728\u76EE\u6807\u4F1A\u8BDD\u91CC\u3002"
    } };
  }
  async function taskHandler(e) {
    const bad = onlyKnownFields(e, TASK_FIELDS);
    if (bad) return fail("\u672A\u77E5\u53C2\u6570\uFF1A" + bad);
    if (typeof e.to !== "string" || !e.to.trim()) return fail("to \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u3002");
    if (typeof e.message !== "string" || !e.message.trim()) return fail("message \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u3002");
    if (e.expect_reply !== void 0 && typeof e.expect_reply !== "boolean") return fail("expect_reply \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002");
    const sharedFiles = [];
    if (e.files !== void 0) {
      if (!Array.isArray(e.files) || e.files.length > 20) return fail("files \u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84\u5B57\u7B26\u4E32\u6570\u7EC4\uFF0C\u6700\u591A 20 \u4E2A\u3002");
      for (const raw of e.files) {
        if (typeof raw !== "string" || !raw.trim()) return fail("files \u7684\u6BCF\u4E00\u9879\u90FD\u5FC5\u987B\u662F\u975E\u7A7A\u8DEF\u5F84\u5B57\u7B26\u4E32\u3002");
        const p = raw.trim();
        if (!p.startsWith("/")) return fail("files \u53EA\u63A5\u53D7\u7EDD\u5BF9\u8DEF\u5F84\uFF08\u540C\u4E00\u53F0\u7535\u8111\uFF0C\u63A5\u6536\u65B9\u76F4\u63A5\u6309\u8DEF\u5F84\u8BFB\uFF09\uFF1A" + p);
        sharedFiles.push(p);
      }
    }
    const auth = await authz("contact");
    if (!auth) return fail("\u5F53\u524D Claude \u4F1A\u8BDD\u6CA1\u6709\u300C\u8054\u7EDC\u300D\u6216\u300C\u7BA1\u7406\u300D\u6388\u6743\uFF0C\u672A\u53D1\u9001\u3002");
    if (sharedFiles.length) e = { ...e, message: e.message + "\n\n\u3010\u540C\u673A\u6587\u4EF6\u8DEF\u5F84 \xB7 \u672A\u590D\u5236\uFF0C\u53EF\u76F4\u63A5\u8BFB\u53D6\u3011\n" + sharedFiles.map((p) => "- " + p).join("\n") };
    if (e.device !== void 0) {
      if (typeof e.device !== "string" || !e.device.trim()) return fail("device \u5FC5\u987B\u662F\u53E6\u4E00\u53F0\u8BBE\u5907\u7684\u540D\u5B57\u6216\u8BBE\u5907 ID\u3002");
      let fromCwd = "";
      try {
        fromCwd = await host.cwd();
      } catch {
      }
      const fromTitle2 = await senderTitle(auth.sid, basename(fromCwd) || "Claude \u4E3B\u4F1A\u8BDD");
      try {
        const out = await rpc("relay.task", { fromId: auth.key, fromTitle: fromTitle2, fromCwd, args: withoutHostFields(e) });
        return out;
      } catch (err) {
        return { status: "failed", reason: "\u7ECF DSH \u8DE8\u8BBE\u5907\u53D1\u9001\u5931\u8D25\uFF1A" + errorText(err) };
      }
    }
    const target = await resolveTarget(e);
    if (!target.ok) return target.out;
    const rec = target.record;
    if (rec.id === auth.key) return fail("\u4E0D\u80FD\u628A session_task \u53D1\u7ED9\u81EA\u5DF1\uFF1B\u8BF7\u76F4\u63A5\u6267\u884C\u3002");
    if (!isKey(rec.id)) return fail("\u76EE\u6807 ID \u65E0\u6CD5\u8BC6\u522B\u3002");
    if (rec.archived) return { status: "unreachable", to: rec.id, reason: "\u76EE\u6807\u5DF2\u5F52\u6863\uFF1B\u5F52\u6863\u4F1A\u8BDD\u4E0D\u63A5\u65B0\u4EFB\u52A1\u3002" };
    if (rec.live === false && rec.runtime !== "dsh") {
      if (Array.isArray(rec.occupied_by) && rec.occupied_by.length) {
        const peer = await deliverPeerFromClaude(rec, e, auth);
        if (peer.ok) return peer.out;
        return { status: "unreachable", to: rec.id, reason: "\u76EE\u6807\u88AB\u5916\u90E8 Claude \u8FDB\u7A0B\u5360\u7528\uFF0C\u4F46 Claude peer socket \u6295\u9012\u5931\u8D25\uFF1A" + peer.error, hint: "\u53EF\u5148\u5728\u8BE5 Claude \u684C\u9762\u7AEF\u68C0\u67E5\u4F1A\u8BDD\uFF0C\u6216\u9000\u51FA\u5360\u7528\u8FDB\u7A0B\u540E\u518D resume\u3002" };
      }
      return { status: "unreachable", to: rec.id, reason: "\u76EE\u6807\u5F53\u524D\u6CA1\u6709\u6D3B\u8FDB\u7A0B\u3002\u53EF\u4EE5\u5148\u7528 session_manage \u7684 resume \u6062\u590D\uFF08\u4FDD\u7559\u6388\u6743\uFF09\uFF0C\u518D\u53D1\u4EFB\u52A1\u3002" };
    }
    const expectReply = e.expect_reply !== false;
    const requestId = "req-" + randomUUID();
    const fromTitle = await senderTitle(auth.sid);
    await ledger.createRequest({ id: requestId, from: auth.key, fromTitle, to: rec.id, toTitle: rec.title || "\uFF08\u672A\u547D\u540D\u76EE\u6807\u4F1A\u8BDD\uFF09", expectReply });
    try {
      await enqueue(runtimeOf(rec.id), {
        kind: "request",
        requestId,
        fromId: auth.key,
        toId: rec.id,
        text: requestText(requestId, fromTitle, auth.key, e.message)
      });
    } catch (err) {
      await ledger.updateRequest(requestId, { status: "failed", finishedAt: Date.now(), reason: "\u5165\u961F\u5931\u8D25\uFF1A" + errorText(err) });
      return fail("\u8BF7\u6C42\u5165\u961F\u5931\u8D25\uFF1A" + errorText(err));
    }
    return {
      status: "accepted",
      request_id: requestId,
      to: rec.id,
      note: expectReply ? "\u8BF7\u6C42\u5DF2\u63A5\u53D7\uFF1B\u4E0D\u7528\u8F6E\u8BE2\uFF0C\u5B8C\u6210\u540E\u5BBF\u4E3B\u4F1A\u81EA\u52A8\u7ED9\u672C\u4F1A\u8BDD\u6295\u9012\u4E00\u6B21\u53EF\u89C1\u56DE\u6267\u3002" : "\u8BF7\u6C42\u5DF2\u63A5\u53D7\uFF0C\u4E0D\u8981\u6C42\u7B54\u590D\u3002"
    };
  }
  async function createCwdFor(workspace) {
    if (workspace === void 0) {
      try {
        const cwd2 = await host.cwd();
        if (typeof cwd2 === "string" && cwd2.startsWith("/")) return { ok: true, cwd: cwd2 };
      } catch {
      }
      return { ok: false, out: fail("\u65E0\u6CD5\u8BFB\u53D6\u5F53\u524D\u4F1A\u8BDD\u7684\u5DE5\u4F5C\u533A\uFF1B\u8BF7\u7ED9 workspace \u7EDD\u5BF9\u8DEF\u5F84\u3002") };
    }
    if (typeof workspace !== "string" || !workspace.trim()) return { ok: false, out: fail("workspace \u5FC5\u987B\u662F\u975E\u7A7A\u8DEF\u5F84\u6216\u5DE5\u4F5C\u533A\u540D\u3002") };
    const value = workspace.trim();
    if (value.startsWith("/")) return { ok: true, cwd: value };
    const q = norm(value);
    const rows = await readAll();
    const seen = /* @__PURE__ */ new Set();
    const matching = rows.filter((r) => {
      if (!r.cwd || seen.has(r.cwd)) return false;
      const hit = [r.cwd, basename(r.cwd), r.workspacePath].some((v) => q && norm(v).includes(q));
      if (hit) seen.add(r.cwd);
      return hit;
    });
    if (!matching.length) return { ok: false, out: fail("\u627E\u4E0D\u5230\u5DE5\u4F5C\u533A\u300C" + value + "\u300D\uFF1B\u8BF7\u7528\u5DF2\u5B58\u5728\u76EE\u5F55\u7684\u7EDD\u5BF9\u8DEF\u5F84\u3002") };
    if (seen.size > 1) return { ok: false, out: { status: "needs_user", reason: "workspace \u5339\u914D\u591A\u4E2A\u76EE\u5F55\uFF1B\u8BF7\u7ED9\u7EDD\u5BF9\u8DEF\u5F84\u3002\u6CA1\u6709\u521B\u5EFA\u4F1A\u8BDD\u3002", candidates: [...seen].slice(0, 8) } };
    return { ok: true, cwd: matching[0].cwd };
  }
  async function manageCreateClaude(e, auth) {
    if (e.mode !== void 0) return { status: "unsupported", reason: "Claude Code \u6CA1\u6709\u4E0E DSH agent preset \u540C\u4E49\u7684\u72EC\u7ACB\u6A21\u5F0F\uFF1B\u6CA1\u6709\u521B\u5EFA\u4F1A\u8BDD\u3002\u6267\u884C\u6743\u9650\u7528 permission\uFF08permissionMode\uFF09\u3002" };
    if (e.provider !== void 0) return { status: "unsupported", reason: "Claude Code \u7684\u4F1A\u8BDD\u521B\u5EFA\u4E0D\u63A5\u6536 DSH \u5F0F\u7684 provider \u53C2\u6570\uFF1B\u6CA1\u6709\u521B\u5EFA\u4F1A\u8BDD\u3002" };
    if (e.runtime !== void 0 && e.runtime !== "claude") return { status: "unsupported", reason: "Claude \u7BA1\u7406\u63D2\u4EF6\u672C\u7248\u53EA\u5728 Claude \u5BBF\u4E3B\u6267\u884C create\uFF08\u7701\u7565 runtime \u5373 Claude\uFF09\uFF1B\u6CA1\u6709\u521B\u5EFA DSH \u4F1A\u8BDD\u3002" };
    if (e.message !== void 0 && (typeof e.message !== "string" || !e.message.trim())) return fail("message \u4E0D\u80FD\u4E3A\u7A7A\u5B57\u7B26\u4E32\u3002");
    if (e.expect_reply !== void 0 && typeof e.expect_reply !== "boolean") return fail("expect_reply \u5FC5\u987B\u662F true \u6216 false\u3002");
    for (const key of ["title", "model", "reasoning_effort"]) {
      if (e[key] !== void 0 && (typeof e[key] !== "string" || !e[key].trim())) return fail(key + " \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u3002");
    }
    const access = e.access === void 0 ? "none" : e.access;
    if (typeof access !== "string" || access !== "none" && !LEVELS.includes(access)) return fail("access \u53EA\u80FD\u662F none\u3001contact \u6216 manage\u3002");
    if (auth.linked && access !== "none") return fail("\u968F\u884C\u6743\u4E0D\u80FD\u7ED9\u65B0\u4F1A\u8BDD\u8F6C\u6388\u6743\u9650\uFF1Baccess \u53EA\u80FD\u662F none\u3002");
    if ((LEVEL_RANK[access] ?? 99) > (LEVEL_RANK[auth.level] ?? 0)) return fail("access \u4E0D\u80FD\u9AD8\u4E8E\u81EA\u5DF1\u7684\u5F53\u524D\u6863\u4F4D\u3002");
    if (e.permission !== void 0 && (typeof e.permission !== "string" || !e.permission.trim())) return fail("permission \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u3002");
    const settings = await ledger.getSettings();
    const ceilingMode = CREATED_SESSION_PERMISSION_MODES[settings.createdSessionPermission];
    if (!ceilingMode) return fail("\u7528\u6237\u7684\u9ED8\u8BA4\u521B\u5EFA\u6743\u9650\u8BBE\u7F6E\u65E0\u6CD5\u8BC6\u522B\uFF1A" + String(settings.createdSessionPermission));
    const permissionSource = e.permission === void 0 ? "plugin_setting" : "explicit";
    const permissionMode = e.permission === void 0 ? ceilingMode : e.permission.trim();
    if (!CLAUDE_PERMISSION_MODES.includes(permissionMode)) return { status: "unsupported", reason: "permission \u4E0D\u662F\u5DF2\u77E5\u7684 Claude permissionMode\uFF1B\u6CA1\u6709\u521B\u5EFA\u4F1A\u8BDD\u3002" };
    const requestedBoundary = CLAUDE_MODE_BOUNDARY[permissionMode];
    const ceilingBoundary = CLAUDE_MODE_BOUNDARY[ceilingMode];
    if (!requestedBoundary || !ceilingBoundary || !boundaryWithin(ceilingBoundary, requestedBoundary)) {
      return {
        status: "needs_user",
        requested_permission: permissionMode,
        configured_created_session_permission: settings.createdSessionPermission,
        reason: "\u8BF7\u6C42\u7684 Claude permissionMode\u300C" + permissionMode + "\u300D\u9AD8\u4E8E\u7528\u6237\u5728\u63D2\u4EF6\u8BBE\u7F6E\u300C\u7BA1\u7406\u4F1A\u8BDD\u521B\u5EFA\u7684\u4F1A\u8BDD\u7684\u9ED8\u8BA4\u6743\u9650\u300D\u4E2D\u5141\u8BB8\u7684\u4E0A\u9650\uFF08" + ceilingMode + "\uFF09\u3002\u6CA1\u6709\u521B\u5EFA\u4F1A\u8BDD\u3002\u8BF7\u964D\u4F4E permission\uFF0C\u6216\u8BA9\u7528\u6237\u5728\u8BBE\u7F6E\u7684\u4F1A\u8BDD\u7BA1\u7406\u91CC\u8C03\u6574\u8FD9\u4E2A\u9ED8\u8BA4\u6743\u9650\u3002"
      };
    }
    const cwdRes = await createCwdFor(e.workspace);
    if (!cwdRes.ok) return cwdRes.out;
    let entrypoint = "";
    try {
      const envOut = await host.processRun(["node", "-e", 'process.stdout.write(String(process.env.CLAUDE_CODE_ENTRYPOINT || ""))'], { timeoutMs: 4e3 });
      entrypoint = String(envOut?.stdout || "").trim();
    } catch {
    }
    const desktopEntry = /desktop/i.test(entrypoint);
    const payload = { cwd: cwdRes.cwd };
    if (desktopEntry) payload.__desktopCrossSession = true;
    if (e.title !== void 0) payload.title = e.title.trim();
    if (e.model !== void 0) payload.model = e.model.trim();
    if (e.reasoning_effort !== void 0) payload.effort = e.reasoning_effort.trim();
    if (permissionMode !== void 0) payload.permissionMode = permissionMode;
    let created;
    try {
      created = await rpc("admin.create", payload);
    } catch (err) {
      if (err?.code === "WORKSPACE_NOT_TRUSTED") return { status: "needs_user", reason: errorText(err) };
      return fail("\u521B\u5EFA Claude \u4F1A\u8BDD\u5931\u8D25\uFF1A" + errorText(err));
    }
    if (!created || created.status !== "completed" || !created.session?.id) return created || fail("Claude admin \u6CA1\u6709\u8FD4\u56DE\u65B0\u4F1A\u8BDD\u3002");
    adminRowsAt = 0;
    const requested = { runtime: "claude", workspace: cwdRes.cwd, permission: permissionMode, permission_source: permissionSource };
    for (const key of ["title", "model", "reasoning_effort", "access"]) if (e[key] !== void 0) requested[key] = e[key];
    const actual = { ...created.actual, runtime: "claude", cwd: created.actual?.cwd || cwdRes.cwd, permission: permissionMode, permission_source: permissionSource, access };
    const desktopFallbackNote = desktopEntry ? "\u65B0\u4F1A\u8BDD\u662F Claude Code \u540E\u53F0\u4E3B\u4F1A\u8BDD\uFF08claude --bg\uFF09\uFF0C\u5DF2\u5199\u5165\u684C\u9762\u7AEF local \u7D22\u5F15\uFF0C\u684C\u9762\u4FA7\u680F\u53EF\u89C1\u3002\u5FAE\u4FE1\u91CC\u53EF\u76F4\u63A5\u63A5\u7740\u804A\uFF1B\u82E5\u8981\u5728 Claude Desktop \u6253\u5F00\u5B83\uFF0C\u5148 session_manage stop \u518D\u6253\u5F00\uFF08\u540E\u53F0\u8FDB\u7A0B\u5360\u7528\u4F1A\u8BA9\u684C\u9762\u7AEF\u62A5 session_held_by_background\uFF09\u3002" : "";
    const meta = { session_id: created.session.id, requested, actual, init: created.init || null, ...desktopEntry ? { via: "background_desktop_indexed" } : {} };
    if (access !== "none") {
      try {
        await ledger.grantBySession({ from: auth.key, to: created.session.id, level: access, sourceSession: auth.key });
        await invalidateOffers();
      } catch (err) {
        return { status: "failed", reason: "Claude \u4F1A\u8BDD\u5DF2\u521B\u5EFA\uFF0C\u4F46\u6388\u4E88\u8BBF\u95EE\u6863\u4F4D\u5931\u8D25\uFF1A" + errorText(err), ...meta };
      }
    }
    if (e.message === void 0) return { status: "completed", ...meta, ...desktopFallbackNote ? { note: desktopFallbackNote } : {} };
    const expectReply = e.expect_reply !== false;
    const requestId = "req-" + randomUUID();
    const fromTitle = await senderTitle(auth.sid);
    await ledger.createRequest({
      id: requestId,
      from: auth.key,
      fromTitle,
      to: created.session.id,
      toTitle: created.session.title || e.title || "\uFF08\u672A\u547D\u540D\u65B0\u4F1A\u8BDD\uFF09",
      expectReply
    });
    try {
      await enqueue("claude", {
        kind: "request",
        requestId,
        fromId: auth.key,
        toId: created.session.id,
        text: requestText(requestId, fromTitle, auth.key, e.message)
      });
    } catch (err) {
      await ledger.updateRequest(requestId, { status: "failed", finishedAt: Date.now(), reason: "\u5165\u961F\u5931\u8D25\uFF1A" + errorText(err) });
      return { status: "failed", ...meta, request_id: requestId, reason: "\u4F1A\u8BDD\u5DF2\u521B\u5EFA\uFF0C\u4F46\u9996\u6761\u8BF7\u6C42\u5165\u961F\u5931\u8D25\uFF1A" + errorText(err) };
    }
    return {
      status: "accepted",
      ...meta,
      request_id: requestId,
      to: created.session.id,
      note: "\u65B0 Claude \u4F1A\u8BDD\u5DF2\u521B\u5EFA\u5E76\u9644\u4E0A\u9996\u6761\u8BF7\u6C42\uFF1B\u4E0D\u7528\u8F6E\u8BE2\uFF0C\u5B8C\u6210\u540E\u5BBF\u4E3B\u4F1A\u81EA\u52A8\u6295\u9012\u4E00\u6B21\u53EF\u89C1\u56DE\u6267\u3002" + (desktopFallbackNote ? " " + desktopFallbackNote : "")
    };
  }
  async function manageOnDsh(e, auth) {
    let fromCwd = "";
    try {
      fromCwd = await host.cwd();
    } catch {
    }
    const fromTitle = await senderTitle(auth.sid, basename(fromCwd) || "Claude \u4E3B\u4F1A\u8BDD");
    try {
      const out = await rpc("relay.manage", { fromId: auth.key, fromTitle, fromCwd, args: withoutHostFields(e) });
      adminRowsAt = 0;
      return out;
    } catch (err) {
      return { status: "failed", reason: "\u7ECF DSH \u7BA1\u7406\u5931\u8D25\uFF1A" + errorText(err) };
    }
  }
  async function manageLifecycle(e, auth) {
    const action = e.action;
    const target = await resolveTarget(e);
    if (!target.ok) return target.out;
    const rec = target.record;
    if (action === "delete" && rec.id === auth.key) return fail("\u4E0D\u80FD\u5220\u9664\u5F53\u524D\u6B63\u5728\u6267\u884C session_manage \u7684\u4F1A\u8BDD\u81EA\u5DF1\u3002");
    if (action === "release" && rec.id === auth.key) return { status: "needs_user", to: rec.id, released: false, reason: "\u4E0D\u80FD release \u5F53\u524D\u6B63\u5728\u5904\u7406\u8FD9\u4E2A\u8C03\u7528\u7684\u4F1A\u8BDD\u672C\u8EAB\uFF1B\u8BF7\u4ECE\u53E6\u4E00\u4E2A\u7BA1\u7406\u4F1A\u8BDD\u64CD\u4F5C\u3002" };
    if (rec.runtime === "dsh") return await manageOnDsh({ ...e, to: rec.id }, auth);
    if (rec.runtime !== "claude") return { status: "unsupported", to: rec.id, reason: "\u4E0D\u652F\u6301\u7684 runtime\u3002" };
    try {
      const out = await rpc("admin." + action, { sessionId: rec.rawId });
      adminRowsAt = 0;
      if (action === "delete" && out?.status === "completed") {
        try {
          await ledger.revokeAllByUser({ target: rec.id });
        } catch {
        }
        await invalidateOffers();
      }
      if (out && typeof out === "object" && !out.to) out.to = rec.id;
      return out;
    } catch (err) {
      return { status: "failed", to: rec.id, reason: "Claude " + action + " \u5931\u8D25\uFF1A" + errorText(err) };
    }
  }
  async function manageHandler(e) {
    const bad = onlyKnownFields(e, MANAGE_FIELDS);
    if (bad) return fail("\u672A\u77E5\u53C2\u6570\uFF1A" + bad);
    const action = e.action;
    if (typeof action !== "string") return fail("\u7F3A\u5C11 action\u3002");
    const auth = await authz("manage") || await authzLinked(action);
    if (!auth) return fail("\u5F53\u524D Claude \u4F1A\u8BDD\u6CA1\u6709\u300C\u7BA1\u7406\u300D\u6388\u6743\u3002");
    let linkedToWechat = Boolean(auth.linked);
    if (!linkedToWechat) {
      try {
        const link = await ledger.getLink();
        linkedToWechat = link?.target?.id === auth.key;
      } catch {
      }
    }
    if (e.device !== void 0) {
      if (linkedToWechat) return fail("\u5FAE\u4FE1\u8FDE\u63A5\u53EA\u7BA1\u7406\u672C\u673A\u4F1A\u8BDD\uFF0C\u4E0D\u8DE8\u8BBE\u5907\u3002");
      if (["switch", "delete_self", "send_file"].includes(action)) return fail("\u5FAE\u4FE1\u8FDE\u63A5\u4E0E\u6587\u4EF6\u53D1\u9001\u53EA\u5728\u672C\u673A\uFF0C\u4E0D\u80FD\u8DE8\u8BBE\u5907\u6267\u884C " + action + "\u3002");
      return await manageOnDsh(e, auth);
    }
    if (action === "switch" || action === "delete_self" || action === "send_file") return await manageOnDsh(e, auth);
    if (action === "list_workspaces" || action === "rename" || action === "search") return await manageOnDsh(e, auth);
    if (action === "list") {
      const allRows = await readAll();
      let rows = allRows;
      if (e.runtime !== void 0) {
        if (e.runtime !== "dsh" && e.runtime !== "claude") return { status: "unsupported", reason: "runtime \u53EA\u80FD\u662F dsh \u6216 claude\u3002" };
        rows = rows.filter((r) => r.runtime === e.runtime);
      }
      if (e.include_archived !== true) rows = rows.filter((r) => !r.archived);
      if (e.workspace !== void 0) rows = rows.filter((r) => workspaceMatches(r, e.workspace));
      if (e.query !== void 0) {
        const q = norm(e.query);
        rows = rows.filter((r) => [r.id, r.title, r.cwd, r.workspacePath, r.runtime].some((v) => norm(v).includes(q)));
      }
      const limit = e.limit === void 0 ? 50 : e.limit;
      const offset = e.offset === void 0 ? 0 : e.offset;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) return fail("limit \u5FC5\u987B\u662F 1\u2013200 \u7684\u6574\u6570\u3002");
      if (!Number.isSafeInteger(offset) || offset < 0) return fail("offset \u5FC5\u987B\u662F\u975E\u8D1F\u6574\u6570\u3002");
      const levels = await ledger.levels();
      const sessions = rows.slice(offset, offset + limit).map((r) => publicSession(r, levels.get(r.id) || "none"));
      const next = offset + sessions.length;
      const wechatExtras = {};
      if (linkedToWechat) {
        try {
          const link = await ledger.getLink();
          const byId = new Map(allRows.map((r) => [r.id, r]));
          const rawRecent = Array.isArray(link?.recent) && link.recent.length ? link.recent : link?.target?.id ? [link.target] : [];
          const wechatRecent = rawRecent.slice(0, 20).map((entry, i) => {
            const rec = byId.get(entry.id);
            const item = { n: i + 1, id: entry.id, title: rec?.title || entry.title || "\uFF08\u672A\u547D\u540D\uFF09", runtime: entry.runtime || rec?.runtime || "" };
            if (entry.id === link?.target?.id) item.current = true;
            return item;
          });
          if (wechatRecent.length) wechatExtras.wechat_recent = wechatRecent;
          const stack = Array.isArray(link?.history) ? link.history : [];
          const top = stack[stack.length - 1];
          wechatExtras.wechat_back = top?.id ? { id: top.id, title: byId.get(top.id)?.title || top.title || "\uFF08\u672A\u547D\u540D\uFF09", runtime: top.runtime || byId.get(top.id)?.runtime || "" } : null;
        } catch {
        }
      }
      return { status: "completed", your_access: auth.level, ...wechatExtras, sessions, total: rows.length, offset, limit, ...next < rows.length ? { truncated: true, next_offset: next } : {} };
    }
    if (action === "status" || action === "grant" || action === "revoke" || action === "list_access") {
      if (action === "list_access" && e.to === void 0) {
        const levels = await ledger.levels();
        return { status: "completed", grants: await ledger.listGrants({}), effective_levels: Object.fromEntries(levels) };
      }
      if (action === "status" && (e.to === void 0 || e.to === null || e.to === "")) return await manageOnDsh(e, auth);
      const target = await resolveTarget(e);
      if (!target.ok) return target.out;
      const rec = target.record;
      if (action === "status") {
        const requests = (await ledger.listRequests()).filter((r) => r.to === rec.id && ACTIVE.has(r.status));
        return { status: "completed", session: publicSession(rec, await ledger.levelOf(rec.id)), pending_requests: requests };
      }
      if (action === "list_access") {
        return { status: "completed", target: rec.id, effective_level: await ledger.levelOf(rec.id), grants: await ledger.listGrants({ target: rec.id }) };
      }
      if (e.to === auth.key) return fail("\u4E0D\u80FD\u7ED9\u81EA\u5DF1\u6388\u6743\u3002");
      if (action === "grant") {
        if (!LEVELS.includes(e.level)) return fail("level \u5FC5\u987B\u662F contact \u6216 manage\u3002");
        try {
          const out = await ledger.grantBySession({ from: auth.key, to: rec.id, level: e.level, sourceSession: auth.key });
          await invalidateOffers();
          return { status: "completed", changed: out.changed, to: rec.id, level: e.level, grant: out.grant };
        } catch (err) {
          return fail(errorText(err));
        }
      }
      try {
        const out = await ledger.revokeBySession({ from: auth.key, to: rec.id });
        await invalidateOffers();
        return { status: "completed", to: rec.id, revoked: out.revoked };
      } catch (err) {
        return fail(errorText(err));
      }
    }
    if (action === "create") {
      const out = e.runtime === "dsh" ? await manageOnDsh(e, auth) : await manageCreateClaude(e, auth);
      if (linkedToWechat && out && typeof out === "object" && out.session_id && (out.status === "completed" || out.status === "accepted")) {
        let sw = null;
        for (let attempt = 0; attempt < 12; attempt += 1) {
          try {
            sw = await manageOnDsh({ action: "switch", to: String(out.session_id) }, auth);
          } catch (err) {
            sw = { status: "failed", reason: errorText(err) };
          }
          if (sw?.status === "completed") break;
          if (!/没有活进程/.test(String(sw?.reason || ""))) break;
          await new Promise((resolve2) => setTimeout(resolve2, 300));
        }
        if (sw?.status === "completed") {
          return {
            ...out,
            switched: true,
            switch_changed: Boolean(sw.changed),
            ...sw.link_target ? { link_target: sw.link_target } : {},
            note: (out.note ? out.note + " " : "") + "\u5F53\u524D\u4F1A\u8BDD\u662F\u5FAE\u4FE1\u8FDE\u63A5\u76EE\u6807\uFF0C\u5DF2\u81EA\u52A8\u628A\u5FAE\u4FE1\u5207\u5230\u65B0\u4F1A\u8BDD\uFF08\u4E0B\u4E00\u6761\u5FAE\u4FE1\u6D88\u606F\u4F1A\u53D1\u7ED9\u5B83\uFF09\u3002"
          };
        }
        return { ...out, switched: false, switch_error: sw?.reason || sw?.status || "\u5207\u6362\u5931\u8D25" };
      }
      return out;
    }
    if (["stop", "release", "resume", "archive", "unarchive", "delete"].includes(action)) return await manageLifecycle(e, auth);
    return fail("\u672A\u77E5 action\u3002");
  }
  on2("session.start", async ($2, e, next) => {
    host = {
      sessionId: () => $2.session.id(),
      cwd: () => $2.session.cwd(),
      messages: (args) => $2.session.messages(args),
      send: (args) => $2.session.send(args),
      promptSubmit: (args) => $2.prompt.submit(args),
      invalidate: (name) => $2.ui.invalidate(name),
      processRun: (argv, init) => $2.process.run(argv, init),
      pluginRoot: $2.plugin.root
    };
    try {
      if (!registered) {
        registered = true;
        await $2.tool.register({ name: TASK, description: taskDescription, inputSchema: taskSchema, isDeferred: false });
        await $2.tool.register({ name: MANAGE, description: manageDescription, inputSchema: manageSchema, isDeferred: false });
        await $2.tool.register({ name: WS, description: workspacesDescription, inputSchema: workspacesSchema, isDeferred: false });
      }
    } catch (err) {
      lastTickError = errorText(err);
    }
    try {
      await invalidateOffers();
    } catch {
    }
    try {
      const sid2 = await $2.session.id();
      lastId = sid2;
      await publish(sid2);
    } catch {
    }
    if (!timer) {
      try {
        timer = $2.clock.every(TICK_MS, () => {
          void tick();
        });
      } catch {
      }
    }
    return next(e);
  });
  on2("tool.offer", async ($2, e, next) => {
    const leaf = e.tool === FULL_TASK ? TASK : e.tool === FULL_MANAGE ? MANAGE : e.tool === FULL_WS ? WS : null;
    if (!leaf) return next(e);
    let offered = false;
    try {
      if (e.agentId === void 0) {
        const st = stateFor(await $2.session.id());
        const sid2 = await $2.session.id();
        const level = await ledger.levelOf(sessionKey(sid2));
        offered = (LEVEL_RANK[level] ?? 0) >= (LEVEL_RANK[NEEDED.get(leaf)] ?? 99);
        if (!offered && leaf === MANAGE) {
          try {
            const link = await ledger.getLink();
            offered = link?.target?.id === sessionKey(sid2);
          } catch {
          }
        }
        if (e.for === "list") {
          const previous = st.offered.get(leaf);
          st.offered.set(leaf, offered);
          if (previous === void 0 || previous !== offered) return { isOffered: offered, breakPromptCache: true };
        }
      }
    } catch {
    }
    return { isOffered: offered };
  });
  on2("tool.call", { tool: FULL_TASK }, async ($2, e) => {
    try {
      return ok(await taskHandler(e));
    } catch (err) {
      return ok(fail(errorText(err)));
    }
  });
  on2("tool.call", { tool: FULL_MANAGE }, async ($2, e) => {
    try {
      return ok(await manageHandler(e));
    } catch (err) {
      return ok(fail(errorText(err)));
    }
  });
  on2("tool.call", { tool: FULL_WS }, async ($2, e) => {
    try {
      const auth = await authz("contact");
      if (!auth) return ok(fail("\u5F53\u524D Claude \u4F1A\u8BDD\u6CA1\u6709\u300C\u8054\u7EDC\u300D\u6216\u300C\u7BA1\u7406\u300D\u6388\u6743\u3002"));
      return ok(await manageOnDsh({ action: "list_workspaces", brief: e.brief === false ? false : true }, auth));
    } catch (err) {
      return ok(fail(errorText(err)));
    }
  });
  on2("session.receive", async ($2, e, next) => {
    try {
      if (e.agentId === void 0) {
        const id = parseRequest(e.text);
        if (id) {
          const sid2 = await $2.session.id();
          const req = await ledger.getRequest(id);
          if (req && req.to === sessionKey(sid2)) stateFor(sid2).pending.add(id);
        }
      }
    } catch {
    }
    return next(e);
  });
  on2("turn.start", async ($2, e, next) => {
    try {
      if (e.agentId === void 0) {
        const sid2 = await $2.session.id();
        stateFor(sid2).currentTurn = e.turnId;
      }
    } catch {
    }
    return next(e);
  });
  on2("turn.complete", async ($2, e, next) => {
    try {
      if (e.agentId === void 0) await settleTurn(e);
    } catch {
    }
    return next(e);
  });
  on2("session.end", async ($2, e, next) => {
    try {
      await removePresence("claude", sessionKey(e.sessionId));
    } catch {
    }
    return next(e);
  });
}

// packages/claude-session-manager/helper/claude-desktop.js
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
function appDataRoots(env) {
  if (env.CLAUDE_DESKTOP_DIR) return [env.CLAUDE_DESKTOP_DIR];
  const home = env.HOME || os.homedir();
  if (process.platform === "darwin") return [path.join(home, "Library", "Application Support")];
  if (process.platform === "win32") return [env.APPDATA || path.join(home, "AppData", "Roaming")];
  return [env.XDG_CONFIG_HOME || path.join(home, ".config")];
}
async function storeDirsForApp(appDir) {
  const store = path.join(appDir, "claude-code-sessions");
  const out = [];
  let accounts;
  try {
    accounts = await fs.readdir(store, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const account of accounts) {
    if (!account.isDirectory()) continue;
    let orgs;
    try {
      orgs = await fs.readdir(path.join(store, account.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const org of orgs) if (org.isDirectory()) out.push(path.join(store, account.name, org.name));
  }
  return out.sort();
}
async function storeRecency(dirs) {
  let max = 0;
  for (const dir of dirs) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !(entry.name.startsWith("local_") || entry.name.startsWith("deleted_"))) continue;
      try {
        const st = await fs.stat(path.join(dir, entry.name));
        if (st.mtimeMs > max) max = st.mtimeMs;
      } catch {
      }
    }
    try {
      const st = await fs.stat(dir);
      if (st.mtimeMs > max) max = st.mtimeMs;
    } catch {
    }
  }
  return max;
}
async function desktopStoreDirs({ env = process.env, all = false } = {}) {
  const apps = [];
  for (const root of appDataRoots(env)) {
    let names = [];
    if (env.CLAUDE_DESKTOP_DIR) names = [root];
    else {
      try {
        names = (await fs.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && /^claude/i.test(e.name)).map((e) => path.join(root, e.name));
      } catch {
        continue;
      }
    }
    for (const appDir of names) {
      const dirs = await storeDirsForApp(appDir);
      if (dirs.length) apps.push({ appDir, dirs, recency: await storeRecency(dirs) });
    }
  }
  if (!apps.length) return [];
  if (env.CLAUDE_DESKTOP_DIR || all) return [...new Set(apps.flatMap((app) => app.dirs))].sort();
  apps.sort((a, b) => b.recency - a.recency || (/-3p$/.test(b.appDir) ? 1 : 0) - (/-3p$/.test(a.appDir) ? 1 : 0));
  return apps[0].dirs;
}
async function listDesktopSessions({ env = process.env } = {}) {
  const out = [];
  for (const dir of await desktopStoreDirs({ env })) {
    let files;
    try {
      files = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.startsWith("local_") || !entry.name.endsWith(".json")) continue;
      const file = path.join(dir, entry.name);
      let record;
      try {
        record = JSON.parse(await fs.readFile(file, "utf8"));
      } catch {
        continue;
      }
      if (!record || record.recordKind !== "ccd" || typeof record.cliSessionId !== "string") continue;
      out.push({ ...record, storeDir: dir, storeFile: file });
    }
  }
  return out;
}

// packages/claude-session-manager/mcp/server.js
process.env.DSH_SESSION_MANAGER_MCP = "1";
var pluginRoot = process.env.DSH_SESSION_MANAGER_PLUGIN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..");
var ACTIVE2 = /desktop/i.test(String(process.env.CLAUDE_CODE_ENTRYPOINT || ""));
var rawHostId = String(process.env.CLAUDE_CODE_HOST_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || "").trim();
var sid = "";
var cwd = "";
function parentSessionId() {
  try {
    const out = execFileSync("ps", ["-p", String(process.ppid), "-o", "command="], { encoding: "utf8", timeout: 1500 });
    const m = out.match(/--(?:resume|session-id)[= ]([0-9a-fA-F-]{36})/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}
async function resolveIdentity() {
  if (rawHostId.startsWith("local_")) {
    try {
      const rows = await listDesktopSessions({ env: process.env });
      const rec = rows.find((r) => r.sessionId === rawHostId);
      if (rec?.cliSessionId) {
        sid = String(rec.cliSessionId);
        cwd = String(rec.cwd || "");
        return;
      }
    } catch {
    }
    sid = rawHostId.slice(6);
    return;
  }
  if (rawHostId) {
    sid = rawHostId;
    return;
  }
  sid = parentSessionId();
}
function helperRpc(method, args, timeoutMs = 15e3) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [pluginRoot + "/helper-dist/rpc.js"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
      }
      ;
      reject(new Error("helper timeout: " + method));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error("helper exit " + code + ": " + err.slice(0, 200)));
      let answer;
      try {
        answer = JSON.parse(out);
      } catch {
        return reject(new Error("helper returned invalid JSON"));
      }
      if (!answer?.ok) return reject(new Error(answer?.error?.message || "helper failed"));
      resolvePromise(answer.value);
    });
    child.stdin.end(JSON.stringify({ method, args: args || {} }));
  });
}
function processRun(argv, init = {}) {
  try {
    const payload = init?.stdin ? JSON.parse(String(init.stdin)) : null;
    if (payload?.method === "presence.publish") return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ ok: true, value: null }), stderr: "" });
  } catch {
  }
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(String(argv[0]), argv.slice(1).map(String), { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      resolvePromise({ exitCode: 1, stdout: "", stderr: String(e?.message || e) });
      return;
    }
    let stdout = "", stderr = "", done = false;
    let timer = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolvePromise({ exitCode: typeof code === "number" ? code : 1, stdout, stderr });
    };
    if (init?.timeoutMs) timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
      }
      ;
      finish(1);
    }, init.timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (e) => {
      stderr += String(e?.message || e);
      finish(1);
    });
    child.on("close", (code) => finish(code));
    try {
      child.stdin.end(init?.stdin !== void 0 ? String(init.stdin) : "");
    } catch {
    }
  });
}
function transcriptMessageText(event) {
  const content = event?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}
async function recentTranscriptMessages(last) {
  try {
    const cursor = await helperRpc("peer.transcriptCursor", { sessionId: sid });
    if (!cursor?.file) return [];
    const raw = await readFile(cursor.file, "utf8");
    const rows = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.isSidechain === true) continue;
      if (event.type !== "user" && event.type !== "assistant") continue;
      const text = transcriptMessageText(event);
      if (!text) continue;
      rows.push({ role: event.type === "user" ? "user" : "assistant", text });
    }
    const n = Math.max(1, Number(last) || 30);
    return rows.slice(-n);
  } catch {
    return [];
  }
}
var toolDefs = /* @__PURE__ */ new Map();
var handlers = [];
function on(event, opts, fn) {
  if (typeof opts === "function") {
    fn = opts;
    opts = {};
  }
  handlers.push({ event, opts: opts || {}, fn });
}
register(on);
var $ = {
  session: {
    id: async () => sid,
    cwd: async () => cwd || process.cwd(),
    // register() uses host.messages({last:N}) to tell whether this turn was
    // relayed by WeChat/another session (for the desktop create fallback).
    messages: async (args) => recentTranscriptMessages(args?.last),
    send: async (args) => {
      try {
        const to = args?.to?.sessionId;
        const r = await helperRpc("peer.send", { sessionId: String(to || ""), message: String(args?.text || "") });
        return { isDelivered: Boolean(r?.delivered), reason: String(r?.error || "") };
      } catch (e) {
        return { isDelivered: false, reason: String(e?.message || e) };
      }
    }
  },
  prompt: {
    // The desktop session cannot be prompt-submitted from an MCP process;
    // deliver the text through Claude Code's native peer socket to itself.
    submit: async (args) => {
      try {
        const r = await helperRpc("peer.send", { sessionId: sid, message: String(args?.text || "") });
        return r?.delivered ? {} : { drop: String(r?.error || "peer socket \u672A\u786E\u8BA4") };
      } catch (e) {
        return { drop: String(e?.message || e) };
      }
    }
  },
  ui: { invalidate: (name) => {
    if (name === "tool.offer") scheduleOfferCheck();
  } },
  process: { run: processRun },
  plugin: { root: pluginRoot },
  tool: { register: async (def) => {
    if (def?.name) toolDefs.set(def.name, def);
  } },
  clock: { every: (ms, fn) => {
    const t = setInterval(() => {
      try {
        fn();
      } catch {
      }
    }, ms);
    if (t.unref) t.unref();
    return t;
  } }
};
var FULL = {
  session_task: "mcp__session-manager__session_task",
  session_manage: "mcp__session-manager__session_manage",
  session_workspaces: "mcp__session-manager__session_workspaces"
};
var started = false;
var initialized = false;
var lastListKey = "";
var offerTimer = null;
async function startSession() {
  if (started || !ACTIVE2) return;
  started = true;
  for (const h of handlers.filter((h2) => h2.event === "session.start")) {
    try {
      await h.fn($, {}, async (v) => v);
    } catch {
    }
  }
}
async function offeredTools() {
  const offers = handlers.filter((h) => h.event === "tool.offer");
  const offered = [];
  for (const name of Object.keys(FULL)) {
    let offeredThis = false;
    for (const h of offers) {
      try {
        const res = await h.fn($, { tool: FULL[name], for: "list" }, async (v) => v);
        if (res?.isOffered === true) offeredThis = true;
      } catch {
      }
    }
    if (offeredThis) offered.push(name);
  }
  return offered;
}
function scheduleOfferCheck() {
  if (offerTimer || !ACTIVE2) return;
  offerTimer = setTimeout(async () => {
    offerTimer = null;
    try {
      const names = await offeredTools();
      const key = names.join(",");
      if (initialized && key !== lastListKey) {
        lastListKey = key;
        send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      }
    } catch {
    }
  }, 50);
  if (offerTimer.unref) offerTimer.unref();
}
function send(message) {
  try {
    process.stdout.write(JSON.stringify(message) + "\n");
  } catch {
  }
}
async function handleRequest(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    await resolveIdentity();
    initialized = true;
    await startSession();
    send({ jsonrpc: "2.0", id, result: {
      protocolVersion: params?.protocolVersion || "2025-06-18",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "session-manager-mcp", version: "0.1.0" }
    } });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") {
    initialized = true;
    return;
  }
  if (id === void 0) return;
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    if (!ACTIVE2) {
      lastListKey = "";
      send({ jsonrpc: "2.0", id, result: { tools: [] } });
      return;
    }
    await startSession();
    const names = await offeredTools();
    lastListKey = names.join(",");
    const tools = names.map((name) => {
      const def = toolDefs.get(name);
      return { name, description: def?.description || "", inputSchema: def?.inputSchema || { type: "object", properties: {} } };
    });
    send({ jsonrpc: "2.0", id, result: { tools } });
    return;
  }
  if (method === "tools/call") {
    const name = String(params?.name || "");
    if (!ACTIVE2) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "session-manager-mcp \u53EA\u5728 Claude Desktop \u4F1A\u8BDD\u542F\u7528\uFF08CLI \u7528 mods \u63D2\u4EF6\uFF09" } });
      return;
    }
    if (!FULL[name]) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "\u672A\u77E5\u5DE5\u5177\uFF1A" + name } });
      return;
    }
    await startSession();
    const handler = handlers.find((h) => h.event === "tool.call" && h.opts?.tool === FULL[name]);
    if (!handler) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: "\u5DE5\u5177\u5904\u7406\u672A\u6CE8\u518C\uFF1A" + name } });
      return;
    }
    try {
      const out = await handler.fn($, params?.arguments || {}, async (v) => v);
      const text = typeof out?.result === "string" ? out.result : JSON.stringify(out);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
    } catch (e) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ status: "failed", reason: String(e?.message || e) }) }], isError: true } });
    }
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found: " + method } });
}
var buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    void handleRequest(message).catch((e) => {
      if (message?.id !== void 0) send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: String(e?.message || e) } });
    });
  }
});
process.stdin.on("end", () => {
  setTimeout(() => process.exit(0), 50);
});
