/** DSH 版本敏感 API 的统一适配层。升级 DSH 时先改这里，并跑 plugin.test.js 的 compat 测试。 */

/**
 * Workspace 的“目录”在 DSH 0.4 从 workspace.path 迁到了默认环境的第一个资源。
 * 新 API 缺失时退回旧 .path，避免一次 DSH 更新就让整个 list/create/workspace 匹配崩掉。
 */
export function workspaceMainDirectoryOf(ctx, workspace) {
  if (!workspace || typeof workspace !== 'object') return ''
  try {
    const envId = workspace.defaultEnvironmentId
    const envs = ctx?.workspaceRegistry?.environments
    if (envId !== undefined && envId !== null && typeof envs?.mainDirectory === 'function') {
      const dir = envs.mainDirectory(envId)
      if (typeof dir === 'string' && dir) return dir
    }
  } catch {}
  return typeof workspace.path === 'string' ? workspace.path : ''
}

/** 0.4 的 sessionSearch 是可选服务；旧部署没有它时返回 null，由调用者回落旧搜索。 */
export function optionalSessionSearch(ctx) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('sessionSearch') : null
    if (viaGet) return viaGet
    return ctx?.sessionSearch || null
  } catch {
    return null
  }
}

/** DSH 0.4.0-rc.2 and newer: sessionController.resolveAgent() returns the Agent
 * directly on success and throws on failure. Older hosts/mocks may return
 * { agent } or { error }. Normalize both shapes to the Agent or null. */
export function resolvedAgentOf(result) {
  if (!result || typeof result !== 'object') return null
  if (result.agent && typeof result.agent === 'object') return result.agent
  if (result.error) return null
  return (result.session || typeof result.steer === 'function') ? result : null
}
