export const name = 'dsh-team-autonomy'
export const inject = ['tools', 'agentTeams', 'subagents']

// This is deliberately a small, optional capability. It is not part of the
// cross-session protocol and does not require a session-manager grant.
const DESCRIPTION = '是否使用智能体团队协作，由你根据当前任务自行判断。省略 enabled 查看当前状态；true 开启，false 关闭。从下一步模型步起生效；已有的 Team 任务和子 Agent 保留。只有根主 Agent 能使用。'

function lossless(value) { return JSON.parse(JSON.stringify(value)) }
function errorText(error) { const text = String(error?.message ?? error ?? '未知错误'); return text.length > 400 ? text.slice(0, 400) + '…' : text }

export function apply(ctx) {
  let disposed = false
  function isRoot(agent) {
    if (!agent || disposed) return false
    try { return ctx.subagents.rootOf(agent) === agent } catch { return false }
  }

  const tool = {
    name: 'team_mode',
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: { enabled: { type: 'boolean', description: 'true 开启 Team；false 关闭；省略只看当前状态。' } },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'], additionalProperties: true },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute(args, exec) {
      try {
        const agent = exec?.agent
        if (!isRoot(agent)) return lossless({ status: 'forbidden', reason: '只有根主 Agent 可以查看或切换自己的 Team；子 Agent 没有开关。' })
        if (args?.enabled !== undefined && typeof args.enabled !== 'boolean') return lossless({ status: 'failed', reason: 'enabled 必须是布尔值。' })
        if (args?.enabled !== undefined && Object.keys(args).some(key => key !== 'enabled')) return lossless({ status: 'failed', reason: '不接受 enabled 以外的字段。' })
        const before = ctx.agentTeams.isEnabled(agent) === true
        if (args?.enabled === undefined) return lossless({ status: 'completed', enabled: before })
        if (args.enabled === before) return lossless({ status: 'completed', enabled: before, changed: false })
        await ctx.agentTeams.setEnabled(agent, args.enabled, exec.signal)
        return lossless({ status: 'completed', enabled: args.enabled, changed: true, note: '从下一步模型步起生效；已有 Team 任务和子 Agent 保留。' })
      } catch (error) {
        return lossless({ status: 'failed', reason: errorText(error) })
      }
    },
  }

  // Read-only from DSH's own Team state; no second flag and no "enabled"
  // mutation from the menu. The host's native Team tools still own their UI.
  const registry = {
    get(toolName, scope) {
      if (toolName !== 'team_mode') return undefined
      return scope === undefined || isRoot(scope) ? tool : undefined
    },
    getAll(scope) {
      return scope === undefined || isRoot(scope) ? [tool] : []
    },
  }
  ctx.effect(() => ctx.tools.include(registry), 'dsh-team-autonomy: root-only team_mode')
  ctx.effect(() => () => { disposed = true }, 'dsh-team-autonomy: dispose')
}
