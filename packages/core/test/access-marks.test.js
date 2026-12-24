import test from 'node:test'
import assert from 'node:assert/strict'
import { ACCESS_TITLE_MARKS, stripAccessTitleMark, titleWithAccessMark } from '../src/access-marks.js'

test('会话标题标记：联络/管理前缀可加、可换、可剥掉，不重复叠加', () => {
  assert.equal(titleWithAccessMark('项目甲', 'contact'), ACCESS_TITLE_MARKS.contact + '项目甲')
  assert.equal(titleWithAccessMark('项目甲', 'manage'), ACCESS_TITLE_MARKS.manage + '项目甲')
  assert.equal(titleWithAccessMark(ACCESS_TITLE_MARKS.manage + '项目甲', 'contact'), ACCESS_TITLE_MARKS.contact + '项目甲')
  assert.equal(titleWithAccessMark(ACCESS_TITLE_MARKS.contact + '项目甲', 'none'), '项目甲')
  assert.equal(titleWithAccessMark(ACCESS_TITLE_MARKS.contact + '项目甲', undefined), '项目甲')
  assert.equal(stripAccessTitleMark('项目甲'), '项目甲')
  assert.equal(stripAccessTitleMark('🛡️ 管理｜旧标题'), '旧标题', '旧 emoji 前缀迁移时可剥掉')
  assert.equal(stripAccessTitleMark('💬 联络｜旧标题'), '旧标题')
})

test('会话标题标记：只剥开头标记，不动名字里的同样文字', () => {
  const marked = titleWithAccessMark('关于 🛡️ 管理｜ 的讨论', 'manage')
  assert.equal(stripAccessTitleMark(marked), '关于 🛡️ 管理｜ 的讨论')
  assert.equal(titleWithAccessMark(marked, 'manage'), marked)
})