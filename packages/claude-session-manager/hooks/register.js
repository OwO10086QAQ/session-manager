// packages/claude-session-manager/src/register.js
var TASK = "session_task";
var MANAGE = "session_manage";
var FULL_TASK = "mcp__session-manager__session_task";
var FULL_MANAGE = "mcp__session-manager__session_manage";
var NEEDED = /* @__PURE__ */ new Map([[TASK, "contact"], [MANAGE, "manage"]]);
var LEVEL_RANK = { none: 0, contact: 1, manage: 2 };
var ACTIVE = /* @__PURE__ */ new Set(["queued", "anchored", "accepted"]);
var TERMINAL = /* @__PURE__ */ new Set(["completed", "stopped", "failed", "delivered"]);
var TICK_MS = 1200;
var MAX_REPLY = 12e3;
var RUNTIMES = ["dsh", "claude"];
var LEVELS = ["contact", "manage"];
var host = null;
var localUuidCounter = 0;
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
  const out = await host.processRun(["node", host.pluginRoot + "/helper/rpc.js"], {
    stdin: JSON.stringify({ method, args }),
    timeoutMs: 15e3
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
  levelOf: (key) => rpc("ledger.levelOf", { key }),
  listGrants: (options = {}) => rpc("ledger.listGrants", { options }),
  listRequests: () => rpc("ledger.listRequests"),
  getRequest: (id) => rpc("ledger.getRequest", { id }),
  createRequest: (record) => rpc("ledger.createRequest", { record }),
  updateRequest: (id, patch, options = {}) => rpc("ledger.updateRequest", { id, patch, options }),
  grantBySession: (input) => rpc("ledger.grantBySession", { input }),
  revokeBySession: (input) => rpc("ledger.revokeBySession", { input })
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
async function claim(runtime, path) {
  const held = await rpc("mailbox.claim", { runtime, path });
  if (!held) return null;
  return {
    discard: () => rpc("mailbox.discard", { workPath: held.workPath }),
    release: () => rpc("mailbox.release", { workPath: held.workPath, originalPath: path })
  };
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
function parseRequest(text) {
  if (typeof text !== "string" || !text.includes("\u3010\u8DE8\u4F1A\u8BDD\u8BF7\u6C42 \xB7 \u6765\u81EA\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\u3011")) return null;
  const id = /^request_id: (req-[a-zA-Z0-9-]+)\s*$/m.exec(text);
  if (!id) return null;
  return id[1];
}
var taskDescription = "\u5411\u53E6\u4E00\u4E2A\u4E3B\u4F1A\u8BDD\uFF08DSH \u6216 Claude Code\uFF0C\u53EF\u8DE8\u5DE5\u4F5C\u533A\uFF09\u53D1\u4E00\u6761\u5177\u4F53\u8BF7\u6C42\u6216\u544A\u77E5\u3002to \u7528\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\uFF1B\u7ED3\u679C\u6A21\u7CCA\u4F1A\u8FD4\u56DE candidates \u4E14\u4E0D\u53D1\u9001\u3002expect_reply \u9ED8\u8BA4 true\uFF1A\u63A5\u53D7\u540E\u4E0D\u7528\u8F6E\u8BE2\u3001\u4E0D\u91CD\u53D1\uFF0C\u5BBF\u4E3B\u4F1A\u5728\u76EE\u6807\u5B8C\u6210\u8FD9\u4E00\u8F6E\u540E\u81EA\u52A8\u7ED9\u53D1\u8D77\u4F1A\u8BDD\u6295\u9012\u4E00\u6B21\u53EF\u89C1\u56DE\u6267\u3002expect_reply=false \u53EA\u6295\u9012\uFF0C\u4E0D\u7B49\u5F85\u7B54\u590D\u3002";
var manageDescription = "\u7BA1\u7406\u5DF2\u6388\u6743\u7ED9\u4F60\u7684\u4E3B\u4F1A\u8BDD\uFF08DSH \u6216 Claude Code\uFF09\uFF1B\u4E00\u6B21\u53EA\u505A\u4E00\u4E2A action\u3002list \u53EF\u6309 query/workspace/runtime \u67E5\u4E3B\u4F1A\u8BDD\uFF1Bstatus(to)\uFF1Bcreate \u4E00\u6B21\u8BBE\u7F6E\u5DE5\u4F5C\u533A\u3001\u6807\u9898\u3001\u6A21\u5F0F\u3001\u6743\u9650\u3001\u6A21\u578B\u3001provider\u3001\u63A8\u7406\u7B49\u7EA7\u5E76\u53EF\u9644\u9996\u6761\u8BF7\u6C42\uFF1Bstop \u53EA\u505C\u5F53\u524D\u4E00\u8F6E\uFF1Bresume \u6062\u590D\u6CA1\u6709\u6D3B\u8FDB\u7A0B\u7684\u4F1A\u8BDD\uFF1Barchive/unarchive\uFF1Bdelete\uFF1Bgrant(to,level=contact|manage) \u8F6C\u6388\u4E0D\u80FD\u8D85\u8FC7\u81EA\u5DF1\u4E14\u4E0D\u80FD\u7ED9\u81EA\u5DF1\uFF1Brevoke(to) \u53EA\u52A8\u81EA\u5DF1\u53D1\u51FA\u7684\u6388\u6743\uFF1Blist_access\u3002\u5BBF\u4E3B\u672A\u5B9E\u73B0\u7684\u52A8\u4F5C\u4F1A\u660E\u786E\u8FD4\u56DE unsupported\uFF0C\u4E0D\u80FD\u6539\u5DF2\u6709\u4F1A\u8BDD\u7684\u8BBE\u7F6E\u3002";
var taskSchema = {
  type: "object",
  properties: {
    to: { type: "string", description: "\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID\uFF08\u5982 dsh:... \u6216 claude:...\uFF09\u6216\u552F\u4E00\u6807\u9898\u3002" },
    message: { type: "string", description: "\u8981\u8BF7\u76EE\u6807\u505A\u7684\u5177\u4F53\u4E8B\u60C5\u6216\u8981\u544A\u77E5\u7684\u6D88\u606F\u3002" },
    expect_reply: { type: "boolean", description: "\u662F\u5426\u7B49\u5F85\u76EE\u6807\u5B8C\u6210\u540E\u7684\u6700\u7EC8\u7B54\u590D\uFF1B\u9ED8\u8BA4 true\u3002" },
    workspace: { type: "string", description: "\u53EF\u9009\uFF1A\u7528\u5DE5\u4F5C\u533A\u540D\u6216\u76EE\u5F55\u7F29\u5C0F\u6309\u6807\u9898\u5339\u914D\u7684\u8303\u56F4\u3002" }
  },
  required: ["to", "message"],
  additionalProperties: false
};
var manageSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "status", "create", "stop", "resume", "archive", "unarchive", "delete", "grant", "revoke", "list_access"] },
    to: { type: "string", description: "\u76EE\u6807\u4E3B\u4F1A\u8BDD\u7684\u7A33\u5B9A ID \u6216\u552F\u4E00\u6807\u9898\uFF08\u5927\u591A\u6570 action \u5FC5\u586B\uFF09\u3002" },
    workspace: { type: "string", description: "\u5DE5\u4F5C\u533A\u540D\u6216\u76EE\u5F55\uFF1A\u6309\u6807\u9898\u5339\u914D\u76EE\u6807\u65F6\u9650\u5B9A\uFF1Blist \u65F6\u7B5B\u9009\uFF1Bcreate \u65F6\u6307\u5B9A\u65B0\u4F1A\u8BDD\u6240\u5728\u4F4D\u7F6E\u3002" },
    query: { type: "string", description: "list\uFF1A\u6309\u6807\u9898\u3001ID \u6216\u5DE5\u4F5C\u533A\u7B5B\u9009\u7684\u5B50\u4E32\u3002" },
    runtime: { type: "string", description: "list/create\uFF1Adsh \u6216 claude\uFF1B\u5176\u4ED6 runtime \u8FD4\u56DE unsupported\u3002" },
    include_archived: { type: "boolean", description: "list\uFF1A\u662F\u5426\u4E5F\u5217\u51FA\u5DF2\u5F52\u6863\u4F1A\u8BDD\u3002" },
    title: { type: "string", description: "create\uFF1A\u65B0\u4F1A\u8BDD\u6807\u9898\u3002" },
    mode: { type: "string", description: "create\uFF1A\u8BE5\u5BBF\u4E3B\u7684\u6A21\u5F0F/agent preset\u3002" },
    permission: { type: "string", description: "create\uFF1A\u6267\u884C\u6743\u9650 preset\uFF1B\u4E0D\u80FD\u9AD8\u4E8E\u8C03\u7528\u8005\u81EA\u5DF1\u7684\u6267\u884C\u6743\u9650\u3002" },
    model: { type: "string", description: "create\uFF1A\u65B0\u4F1A\u8BDD\u6A21\u578B\u3002" },
    provider: { type: "string", description: "create\uFF1A\u6A21\u578B provider\uFF08\u6362 provider \u65F6\u901A\u5E38\u9700\u540C\u65F6\u7ED9 model\uFF09\u3002" },
    reasoning_effort: { type: "string", description: "create\uFF1A\u63A8\u7406\u7B49\u7EA7\u3002" },
    message: { type: "string", description: "create\uFF1A\u521B\u5EFA\u540E\u7ACB\u5373\u53D1\u4E00\u6761\u9996\u6761\u8BF7\u6C42\uFF08\u53EF\u9009\uFF09\u3002" },
    expect_reply: { type: "boolean", description: "create \u7684 message \u662F\u5426\u8981\u6700\u7EC8\u7B54\u590D\uFF1B\u9ED8\u8BA4 true\u3002" },
    level: { type: "string", enum: ["contact", "manage"], description: "grant\uFF1A\u8F6C\u6388\u7684\u6863\u4F4D\uFF0C\u4E0D\u80FD\u8D85\u8FC7\u81EA\u5DF1\u3002" }
  },
  required: ["action"],
  additionalProperties: false
};
var TASK_FIELDS = /* @__PURE__ */ new Set(["to", "message", "expect_reply", "workspace"]);
var MANAGE_FIELDS = new Set(Object.keys(manageSchema.properties));
var RESERVED = /* @__PURE__ */ new Set(["tool", "tool_use_id", "consent"]);
function onlyKnownFields(args, allowed) {
  for (const key of Object.keys(args || {})) if (!RESERVED.has(key) && !allowed.has(key)) return key;
  return null;
}
function register(on) {
  let timer = null;
  let ticking = false;
  let lastId = null;
  let registered = false;
  let lastTickError = "";
  const states = /* @__PURE__ */ new Map();
  const titles = /* @__PURE__ */ new Map();
  function stateFor(sid) {
    let st = states.get(sid);
    if (!st) {
      st = { pending: /* @__PURE__ */ new Set(), currentTurn: null, offered: /* @__PURE__ */ new Map(), lastLevelSeen: void 0 };
      states.set(sid, st);
    }
    return st;
  }
  async function authz(needed) {
    const sid = await host.sessionId();
    const key = sessionKey(sid);
    const level = await ledger.levelOf(key);
    if ((LEVEL_RANK[level] ?? 0) < (LEVEL_RANK[needed] ?? 99)) return null;
    return { sid, key, level };
  }
  function publicSession(rec, level) {
    return {
      id: rec.id,
      title: rec.title || null,
      cwd: rec.cwd || "",
      runtime: rec.runtime,
      workspace: rec.cwd ? basename(rec.cwd) : "",
      live: true,
      access: level
    };
  }
  async function readAll() {
    const out = [];
    for (const runtime of RUNTIMES) {
      let rows = [];
      try {
        rows = await readPresence(runtime);
      } catch {
      }
      for (const r of rows) out.push({ id: r.id, rawId: r.rawId || rawIdOf(r.id), title: r.title || null, cwd: r.cwd || "", runtime: r.runtime || runtime });
    }
    return out;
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
      let hits = rows.filter((r) => norm(r.title) === q && q);
      if (!hits.length) hits = rows.filter((r) => r.title && norm(r.title).includes(q));
      if (!hits.length) return { ok: false, out: { status: "unreachable", to: ref, reason: "\u6CA1\u6709\u627E\u5230\u5339\u914D\u7684\u6D3B\u4E3B\u4F1A\u8BDD\uFF1A" + ref } };
      if (hits.length > 1) {
        return { ok: false, out: { status: "needs_user", reason: "\u76EE\u6807\u5339\u914D\u591A\u4E2A\u4E3B\u4F1A\u8BDD\uFF0C\u9700\u8981\u66F4\u660E\u786E\u7684\u7A33\u5B9A ID \u6216 workspace \u9650\u5B9A\uFF1B\u6CA1\u6709\u53D1\u9001\u4EFB\u4F55\u6D88\u606F\u3002", candidates: hits.slice(0, 8).map((r) => ({ id: r.id, title: r.title, cwd: r.cwd, runtime: r.runtime, live: true })), total_matches: hits.length } };
      }
      hit = hits[0];
    }
    return { ok: true, record: hit };
  }
  async function publish(sid) {
    try {
      const cwd = await host.cwd();
      if (!titles.has(sid)) {
        try {
          const rows = await host.messages({ last: 30 });
          if (Array.isArray(rows)) {
            for (const row of rows) {
              if (row?.role === "user" && typeof row.text === "string" && !row.text.includes("\u3010\u8DE8\u4F1A\u8BDD")) {
                const t = oneLine(row.text).slice(0, 60);
                if (t) {
                  titles.set(sid, t);
                  break;
                }
              }
            }
          }
        } catch {
        }
      }
      await publishPresence({ runtime: "claude", id: sessionKey(sid), rawId: sid, title: titles.get(sid) || null, cwd, live: true });
    } catch {
    }
  }
  async function invalidateOffers() {
    try {
      host.invalidate("tool.offer");
    } catch {
    }
  }
  async function processMailbox(sid) {
    const self = sessionKey(sid);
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
            const submitted = await host.promptSubmit({ text: env.text, asUser: true });
            if (submitted?.drop) {
              await ledger.updateRequest(env.requestId, { status: "failed", finishedAt: Date.now(), reason: "\u5BBF\u4E3B\u672A\u4EA4\u4ED8\uFF1A" + String(submitted.drop) }, { ifStatusIn: ["queued", "anchored"] });
              await hold.discard();
              continue;
            }
            stateFor(sid).pending.add(env.requestId);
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
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const sid = await host.sessionId();
      if (lastId && lastId !== sid) await removePresence("claude", sessionKey(lastId)).catch(() => {
      });
      lastId = sid;
      const st = stateFor(sid);
      await publish(sid);
      const level = await ledger.levelOf(sessionKey(sid));
      if (st.lastLevelSeen !== void 0 && st.lastLevelSeen !== level) await invalidateOffers();
      st.lastLevelSeen = level;
      await processMailbox(sid);
      lastTickError = "";
    } catch (e) {
      lastTickError = errorText(e);
    } finally {
      ticking = false;
    }
  }
  async function forwardReceipt(request, status, reply, reason) {
    const text = receiptText(request, status, reply, reason);
    await enqueue(runtimeOf(request.from), { kind: "receipt", requestId: request.id, fromId: request.to, toId: request.from, text });
    await ledger.updateRequest(request.id, { receiptSentAt: Date.now() });
  }
  async function settleTurn(e) {
    const sid = await host.sessionId();
    const self = sessionKey(sid);
    const st = stateFor(sid);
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
        try {
          await forwardReceipt(final, status, status === "completed" ? e.answer : void 0, reason);
        } catch {
        }
      }
    }
  }
  async function taskHandler(e) {
    const bad = onlyKnownFields(e, TASK_FIELDS);
    if (bad) return fail("\u672A\u77E5\u53C2\u6570\uFF1A" + bad);
    if (typeof e.to !== "string" || !e.to.trim()) return fail("to \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u3002");
    if (typeof e.message !== "string" || !e.message.trim()) return fail("message \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u3002");
    if (e.expect_reply !== void 0 && typeof e.expect_reply !== "boolean") return fail("expect_reply \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002");
    const auth = await authz("contact");
    if (!auth) return fail("\u5F53\u524D Claude \u4F1A\u8BDD\u6CA1\u6709\u300C\u8054\u7EDC\u300D\u6216\u300C\u7BA1\u7406\u300D\u6388\u6743\uFF0C\u672A\u53D1\u9001\u3002");
    const target = await resolveTarget(e);
    if (!target.ok) return target.out;
    const rec = target.record;
    if (rec.id === auth.key) return fail("\u4E0D\u80FD\u628A session_task \u53D1\u7ED9\u81EA\u5DF1\uFF1B\u8BF7\u76F4\u63A5\u6267\u884C\u3002");
    if (!isKey(rec.id)) return fail("\u76EE\u6807 ID \u65E0\u6CD5\u8BC6\u522B\u3002");
    const expectReply = e.expect_reply !== false;
    const requestId = "req-" + randomUUID();
    let fromTitle = titles.get(auth.sid);
    if (!fromTitle) {
      try {
        fromTitle = basename(await host.cwd()) || "Claude \u4F1A\u8BDD";
      } catch {
        fromTitle = "Claude \u4F1A\u8BDD";
      }
    }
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
  async function manageHandler(e) {
    const bad = onlyKnownFields(e, MANAGE_FIELDS);
    if (bad) return fail("\u672A\u77E5\u53C2\u6570\uFF1A" + bad);
    const action = e.action;
    if (typeof action !== "string") return fail("\u7F3A\u5C11 action\u3002");
    const auth = await authz("manage");
    if (!auth) return fail("\u5F53\u524D Claude \u4F1A\u8BDD\u6CA1\u6709\u300C\u7BA1\u7406\u300D\u6388\u6743\u3002");
    if (action === "delete") return { status: "unsupported", reason: "Claude \u4FA7\u5C1A\u672A\u63A5\u5165\u5B98\u65B9\u5220\u9664\u4F1A\u8BDD\u5165\u53E3\uFF1B\u672C\u63D2\u4EF6\u4E0D\u5220\u9664\u4F1A\u8BDD\u6587\u4EF6\u3001\u7D22\u5F15\u6216\u65E5\u5FD7\u3002" };
    if (action === "list") {
      let rows = await readAll();
      if (e.runtime !== void 0) {
        if (e.runtime !== "dsh" && e.runtime !== "claude") return { status: "unsupported", reason: "runtime \u53EA\u80FD\u662F dsh \u6216 claude\u3002" };
        rows = rows.filter((r) => r.runtime === e.runtime);
      }
      if (e.workspace !== void 0) rows = rows.filter((r) => workspaceMatches(r, e.workspace));
      if (e.query !== void 0) {
        const q = norm(e.query);
        rows = rows.filter((r) => [r.id, r.title, r.cwd, r.runtime].some((v) => norm(v).includes(q)));
      }
      const levels = await ledger.levels();
      const sessions = rows.slice(0, 50).map((r) => publicSession(r, levels.get(r.id) || "none"));
      return { status: "completed", your_access: auth.level, sessions, total: rows.length, ...rows.length > 50 ? { truncated: true } : {} };
    }
    if (action === "status" || action === "grant" || action === "revoke" || action === "list_access") {
      if (action === "list_access" && e.to === void 0) {
        const levels = await ledger.levels();
        return { status: "completed", grants: await ledger.listGrants({}), effective_levels: Object.fromEntries(levels) };
      }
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
    if (["create", "stop", "resume", "archive", "unarchive"].includes(action)) {
      return { status: "unsupported", reason: "Claude \u4FA7\u8FD9\u4E00\u7248\u53EA\u63A5\u5165\u4E86\u8DE8\u4F1A\u8BDD\u53D1\u8BF7\u6C42\u4E0E\u5171\u540C\u7684 list/status/\u6388\u6743\u8D26\u672C\uFF1B" + action + " \u5C1A\u672A\u63A5\u5165\u5B98\u65B9\u63A5\u53E3\uFF0C\u6CA1\u6709\u6267\u884C\u4EFB\u4F55\u64CD\u4F5C\u3002" };
    }
    return fail("\u672A\u77E5 action\u3002");
  }
  on("session.start", async ($, e, next) => {
    host = {
      sessionId: () => $.session.id(),
      cwd: () => $.session.cwd(),
      messages: (args) => $.session.messages(args),
      send: (args) => $.session.send(args),
      promptSubmit: (args) => $.prompt.submit(args),
      invalidate: (name) => $.ui.invalidate(name),
      processRun: (argv, init) => $.process.run(argv, init),
      pluginRoot: $.plugin.root
    };
    try {
      if (!registered) {
        registered = true;
        await $.tool.register({ name: TASK, description: taskDescription, inputSchema: taskSchema, isDeferred: false });
        await $.tool.register({ name: MANAGE, description: manageDescription, inputSchema: manageSchema, isDeferred: false });
      }
    } catch (err) {
      lastTickError = errorText(err);
    }
    try {
      const sid = await $.session.id();
      lastId = sid;
      await publish(sid);
    } catch {
    }
    if (!timer) {
      try {
        timer = $.clock.every(TICK_MS, () => {
          void tick();
        });
      } catch {
      }
    }
    return next(e);
  });
  on("tool.offer", async ($, e, next) => {
    const leaf = e.tool === FULL_TASK ? TASK : e.tool === FULL_MANAGE ? MANAGE : null;
    if (!leaf) return next(e);
    let offered = false;
    try {
      if (e.agentId === void 0) {
        const st = stateFor(await $.session.id());
        const level = await ledger.levelOf(sessionKey(await $.session.id()));
        offered = (LEVEL_RANK[level] ?? 0) >= (LEVEL_RANK[NEEDED.get(leaf)] ?? 99);
        if (e.for === "list") {
          const previous = st.offered.get(leaf);
          st.offered.set(leaf, offered);
          if (previous !== void 0 && previous !== offered) return { isOffered: offered, breakPromptCache: true };
        }
      }
    } catch {
    }
    return { isOffered: offered };
  });
  on("tool.call", { tool: FULL_TASK }, async ($, e) => {
    try {
      return ok(await taskHandler(e));
    } catch (err) {
      return ok(fail(errorText(err)));
    }
  });
  on("tool.call", { tool: FULL_MANAGE }, async ($, e) => {
    try {
      return ok(await manageHandler(e));
    } catch (err) {
      return ok(fail(errorText(err)));
    }
  });
  on("session.receive", async ($, e, next) => {
    try {
      if (e.agentId === void 0) {
        const id = parseRequest(e.text);
        if (id) {
          const sid = await $.session.id();
          const req = await ledger.getRequest(id);
          if (req && req.to === sessionKey(sid)) stateFor(sid).pending.add(id);
        }
      }
    } catch {
    }
    return next(e);
  });
  on("turn.start", async ($, e, next) => {
    try {
      if (e.agentId === void 0) {
        const sid = await $.session.id();
        stateFor(sid).currentTurn = e.turnId;
      }
    } catch {
    }
    return next(e);
  });
  on("turn.complete", async ($, e, next) => {
    try {
      if (e.agentId === void 0) await settleTurn(e);
    } catch {
    }
    return next(e);
  });
  on("session.end", async ($, e, next) => {
    try {
      await removePresence("claude", sessionKey(e.sessionId));
    } catch {
    }
    return next(e);
  });
}
export {
  register
};
