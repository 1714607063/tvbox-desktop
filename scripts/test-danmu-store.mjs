// node scripts/test-danmu-store.mjs 离线测试播放源内嵌的 XML 和 JSON。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/main/services/danmuParser.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=danmu-parser-test.bundle.mjs' }
})
const { parseDanmu, MAX_DANMU_BYTES, MAX_DANMU_COUNT } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

const first = { time: 0, text: '开始', color: '#ff0000', mode: 1 }
const second = { time: 2.5, text: 'A & B', color: '#0000ff', mode: 2 }
const third = { time: 3, text: '滚动', color: '#ffffff', mode: 0 }
const xml = '\uFEFF<?xml version="1.0" encoding="UTF-8"?><i>' +
  '<d p="2.5,4,25,255,123,0,0,0">A &amp; B</d>' +
  '<d p="0,5,25,16711680"><![CDATA[开始]]></d>' +
  '<d p="3,1,25,16777215">滚动</d><d p="5,8,25,0">脚本</d></i>'

test('B 站 XML 支持时间、颜色、顶底模式、实体与 CDATA，跳过脚本并按时间排序', () => {
  assert.deepEqual(parseDanmu(xml), [first, second, third])
})

test('弹弹play 与 ArtPlayer JSON 统一为纯文本弹幕，忽略错误记录和自定义样式', () => {
  const data = { comments: [{ p: '2.5,4,255,guest', m: 'A & B' }, { p: '0,5,16711680,0', m: '开始' }] }
  assert.deepEqual(parseDanmu(JSON.stringify(data)), [first, second])
  assert.deepEqual(parseDanmu(JSON.stringify([
    { ...second, time: '2.5', color: '#00F', style: { color: 'red' } },
    { time: 3, text: ' 滚动\n', color: 'url(other)' },
    null, { time: '', text: '无时间' }, { time: -1, text: '负数' }, { time: 1, text: [] }
  ])), [second, third])
})

test('保留小数秒，区分平台十进制与裸十六进制色值，拒绝注入样式', () => {
  const row = { time: 65.321, text: '原色', mode: 0 }
  const packed = { ...row, color: '#01e240' }
  assert.deepEqual(parseDanmu('<i><d p="65.321,1,25,123456">原色</d></i>'), [packed])
  assert.deepEqual(parseDanmu('[{"p":"65.321,1,123456,guest","m":"原色"}]'), [packed])
  assert.deepEqual(parseDanmu(JSON.stringify([
    { ...row, color: 'ABCdef', endColor: '#00F' },
    { ...row, color: 'url(x)', endColor: 'red, url(x)' }
  ])), [{ ...row, color: '#abcdef', endColor: '#0000ff' }, { ...row, color: '#ffffff' }])
})

test('拒绝链接、非弹幕数据、外部实体、超大响应与过量记录', () => {
  for (const raw of ['https://example.test/a.xml', '{}', '[]', '<html/>', '{', '<!DOCTYPE i><i/>']) {
    assert.throws(() => parseDanmu(raw))
  }
  assert.throws(() => parseDanmu('测'.repeat(Math.ceil(MAX_DANMU_BYTES / 3))), /8 MiB/)
  assert.throws(() => parseDanmu(JSON.stringify(Array(MAX_DANMU_COUNT + 1).fill(0))), /5 万/)
  assert.throws(() => parseDanmu('<d/>'.repeat(MAX_DANMU_COUNT * 4 + 1)), /标签过多/)
})

test('播放源常见列表字段均可读取，相同时刻沿用原始顺序', () => {
  const sameTime = { ...second, time: 0 }
  for (const key of ['danmu', 'danmaku', 'danmuku', 'data']) {
    const payload = { [key]: [third, sameTime, first] }
    assert.deepEqual(parseDanmu(JSON.stringify(payload)), [sameTime, first, third])
  }
})

test('过滤空白、非有限时间、过长文本和嵌套标签，保留有效内容', () => {
  const valid = { ...first, text: '字'.repeat(500) }
  assert.deepEqual(parseDanmu(JSON.stringify([
    valid, { ...valid, text: valid.text + '字' }, { ...second, time: 'Infinity' },
    { ...third, text: '\u0000 \t' }, { ...third, text: 'a\n\tb' }
  ])), [valid, { ...third, text: 'a b' }])
  const nested = '<i><d p="2,1,25,0"><b>标签</b></d><d p="3,1,25,16777215">滚动</d></i>'
  assert.deepEqual(parseDanmu(nested), [third])
})
