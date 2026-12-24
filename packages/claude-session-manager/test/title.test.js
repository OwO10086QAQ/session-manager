import test from 'node:test'
import assert from 'node:assert/strict'
import { pickUserTitle } from '../src/register.js'

test('会话标题候选跳过 /reload-plugins 的 command 标记与斜杠命令', () => {
  const picked = pickUserTitle([
    { role: 'assistant', text: 'assistant text never becomes a title' },
    { role: 'user', text: '<command-name>/reload-plugins</command-name>\n<command-message>reload-plugins</command-message>\n<command-args></command-args>' },
    { role: 'user', text: '<local-command-caveat>The command below was run directly in Claude Code</local-command-caveat>' },
    { role: 'user', text: '/sess c' },
    { role: 'user', text: '现在呢？再试试' },
    { role: 'user', text: '后面的普通消息' },
  ])
  assert.equal(picked, '现在呢？再试试')
})

test('会话标题候选不接受系统注入与跨会话消息，只取真实用户文字', () => {
  const picked = pickUserTitle([
    { role: 'user', text: '<system-reminder>not a title</system-reminder>' },
    { role: 'user', text: '【跨会话请求 · 来自另一个主会话】\nrequest_id: req-x' },
    { role: 'user', text: '【跨会话回执 · 宿主自动投递】' },
    { role: 'user', text: '  帮我把这个插件修好  \n第二行' },
  ])
  assert.equal(picked, '帮我把这个插件修好 第二行')
})

test('没有真实用户文字时标题候选返回空串，不把命令文本当标题', () => {
  assert.equal(pickUserTitle([
    { role: 'user', text: '<command-name>/reload-plugins</command-name>' },
    { role: 'user', text: '/reload-plugins' },
    { role: 'user', text: '【跨会话回执 · 宿主自动投递】' },
  ]), '')
  assert.equal(pickUserTitle(null), '')
})
