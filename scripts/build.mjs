import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const targets = [
  ['packages/dsh-session-manager/src/index.js', 'packages/dsh-session-manager/lib/index.js'],
  ['packages/dsh-session-manager/src/access-cli.js', 'packages/dsh-session-manager/lib/access-cli.js'],
  ['packages/dsh-team-autonomy/src/index.js', 'packages/dsh-team-autonomy/lib/index.js'],
  ['packages/claude-session-manager/src/register.js', 'packages/claude-session-manager/hooks/register.js'],
]
for (const [entry, output] of targets) {
  const out = resolve(root, output)
  await mkdir(dirname(out), { recursive: true })
  await build({
    absWorkingDir: root,
    entryPoints: [resolve(root, entry)],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    legalComments: 'inline',
  })
  console.log('built ' + out)
}

// Claude Code installs a plugin by copying its directory into ~/.claude/plugins/cache.
// The package therefore cannot rely on the workspace's sibling packages or hoisted
// node_modules. Bundle every Node helper it invokes into a self-contained file.
const claudeHelpers = [
  ['packages/claude-session-manager/helper/rpc.js', 'packages/claude-session-manager/helper-dist/rpc.js'],
  ['packages/claude-session-manager/mcp/server.js', 'packages/claude-session-manager/helper-dist/mcp-server.js'],
  ['packages/claude-session-manager/helper/admin-daemon.js', 'packages/claude-session-manager/helper-dist/admin-daemon.js'],
  ['packages/claude-session-manager/helper/session-access.js', 'packages/claude-session-manager/helper-dist/session-access.js'],
]
for (const [entry, output] of claudeHelpers) {
  const out = resolve(root, output)
  await mkdir(dirname(out), { recursive: true })
  await build({
    absWorkingDir: root,
    entryPoints: [resolve(root, entry)],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    legalComments: 'inline',
  })
  console.log('built ' + out)
}

// The browser half is a plain script that registers a lazy module factory.
// It must never be bundled as Node code: React comes from the module table.
const clientOut = resolve(root, 'packages/dsh-session-manager/lib/client.js')
await mkdir(dirname(clientOut), { recursive: true })
await build({
  absWorkingDir: root,
  entryPoints: [resolve(root, 'packages/dsh-session-manager/src/client.js')],
  outfile: clientOut,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  legalComments: 'inline',
})
console.log('built ' + clientOut)
