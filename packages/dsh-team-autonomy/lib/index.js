// packages/dsh-team-autonomy/src/index.js
var name = "dsh-team-autonomy";
var inject = ["tools", "agentTeams", "subagents"];
var DESCRIPTION = "\u662F\u5426\u4F7F\u7528\u667A\u80FD\u4F53\u56E2\u961F\u534F\u4F5C\uFF0C\u7531\u4F60\u6839\u636E\u5F53\u524D\u4EFB\u52A1\u81EA\u884C\u5224\u65AD\u3002\u7701\u7565 enabled \u67E5\u770B\u5F53\u524D\u72B6\u6001\uFF1Btrue \u5F00\u542F\uFF0Cfalse \u5173\u95ED\u3002\u4ECE\u4E0B\u4E00\u6B65\u6A21\u578B\u6B65\u8D77\u751F\u6548\uFF1B\u5DF2\u6709\u7684 Team \u4EFB\u52A1\u548C\u5B50 Agent \u4FDD\u7559\u3002\u53EA\u6709\u6839\u4E3B Agent \u80FD\u4F7F\u7528\u3002";
function lossless(value) {
  return JSON.parse(JSON.stringify(value));
}
function errorText(error) {
  const text = String(error?.message ?? error ?? "\u672A\u77E5\u9519\u8BEF");
  return text.length > 400 ? text.slice(0, 400) + "\u2026" : text;
}
function apply(ctx) {
  let disposed = false;
  function isRoot(agent) {
    if (!agent || disposed) return false;
    try {
      return ctx.subagents.rootOf(agent) === agent;
    } catch {
      return false;
    }
  }
  const tool = {
    name: "team_mode",
    description: DESCRIPTION,
    parameters: {
      type: "object",
      properties: { enabled: { type: "boolean", description: "true \u5F00\u542F Team\uFF1Bfalse \u5173\u95ED\uFF1B\u7701\u7565\u53EA\u770B\u5F53\u524D\u72B6\u6001\u3002" } },
      additionalProperties: false
    },
    output: {
      schema: { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: true },
      render(_args, value) {
        return [{ type: "text", text: JSON.stringify(value) }];
      }
    },
    async execute(args, exec) {
      try {
        const agent = exec?.agent;
        if (!isRoot(agent)) return lossless({ status: "forbidden", reason: "\u53EA\u6709\u6839\u4E3B Agent \u53EF\u4EE5\u67E5\u770B\u6216\u5207\u6362\u81EA\u5DF1\u7684 Team\uFF1B\u5B50 Agent \u6CA1\u6709\u5F00\u5173\u3002" });
        if (args?.enabled !== void 0 && typeof args.enabled !== "boolean") return lossless({ status: "failed", reason: "enabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002" });
        if (args?.enabled !== void 0 && Object.keys(args).some((key) => key !== "enabled")) return lossless({ status: "failed", reason: "\u4E0D\u63A5\u53D7 enabled \u4EE5\u5916\u7684\u5B57\u6BB5\u3002" });
        const before = ctx.agentTeams.isEnabled(agent) === true;
        if (args?.enabled === void 0) return lossless({ status: "completed", enabled: before });
        if (args.enabled === before) return lossless({ status: "completed", enabled: before, changed: false });
        await ctx.agentTeams.setEnabled(agent, args.enabled, exec.signal);
        return lossless({ status: "completed", enabled: args.enabled, changed: true, note: "\u4ECE\u4E0B\u4E00\u6B65\u6A21\u578B\u6B65\u8D77\u751F\u6548\uFF1B\u5DF2\u6709 Team \u4EFB\u52A1\u548C\u5B50 Agent \u4FDD\u7559\u3002" });
      } catch (error) {
        return lossless({ status: "failed", reason: errorText(error) });
      }
    }
  };
  const registry = {
    get(toolName, scope) {
      if (toolName !== "team_mode") return void 0;
      return scope === void 0 || isRoot(scope) ? tool : void 0;
    },
    getAll(scope) {
      return scope === void 0 || isRoot(scope) ? [tool] : [];
    }
  };
  ctx.effect(() => ctx.tools.include(registry), "dsh-team-autonomy: root-only team_mode");
  ctx.effect(() => () => {
    disposed = true;
  }, "dsh-team-autonomy: dispose");
}
export {
  apply,
  inject,
  name
};
