// node scripts/test-danmu-store.mjs 仅使用独立临时目录。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './danmu'; export * from './danmuParser'",
    resolveDir: fileURLToPath(new URL('../src/main/services/', import.meta.url))
  },
  alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) },
  platform: 'node', format: 'esm', bundle: true, write: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=danmu-store-test.bundle.mjs' }
})
const { createDanmuStore, parseDanmu, MAX_DANMU_BYTES, MAX_DANMU_COUNT } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

const first = { time: 0, text: '开始', color: '#ff0000', mode: 1 }
const second = { time: 2.5, text: 'A & B', color: '#0000ff', mode: 2 }
const third = { time: 3, text: '滚动', color: '#ffffff', mode: 0 }
const xml = '\uFEFF<?xml version="1.0" encoding="UTF-8"?><i>' +
  '<d p="2.5,4,25,255,123,0,0,0">A &amp; B</d>' +
  '<d p="0,5,25,16711680"><![CDATA[开始]]></d>' +
  '<d p="3,1,25,16777215">滚动</d><d p="5,8,25,0">脚本</d></i>'

async function fixture(t) {
  const root = await realpath(tmpdir())
  const dir = await mkdtemp(join(root, 'tvbox-danmu-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(dir)), root)
    assert.match(basename(dir), /^tvbox-danmu-[a-z0-9]+$/i)
    await rm(dir, { recursive: true, force: true })
  })
  const folder = join(dir, 'danmu')
  return { dir, folder, store: createDanmuStore(folder) }
}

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

test('拒绝链接、非弹幕数据、外部实体、超大文件与过量记录', () => {
  for (const raw of ['https://example.test/a.xml', '{}', '[]', '<html/>', '{', '<!DOCTYPE i><i/>']) {
    assert.throws(() => parseDanmu(raw))
  }
  assert.throws(() => parseDanmu('测'.repeat(Math.ceil(MAX_DANMU_BYTES / 3))), /8 MiB/)
  assert.throws(() => parseDanmu(JSON.stringify(Array(MAX_DANMU_COUNT + 1).fill(0))), /5 万/)
  assert.throws(() => parseDanmu('<d/>'.repeat(MAX_DANMU_COUNT * 4 + 1)), /标签过多/)
})

test('按集导入、重启、替换和清除，保留其他剧集与原始文件', async t => {
  const { dir, folder, store } = await fixture(t)
  const key = '../剧名/第一集'
  const other = '../剧名/第二集'
  const file = join(dir, '本集.XML')
  const replacement = join(dir, '替换.json')
  await writeFile(file, xml)
  await writeFile(replacement, JSON.stringify([second]))
  assert.deepEqual(Object.keys(store).sort(), ['clear', 'get', 'importFile'])
  assert.deepEqual(await store.get(key), { imported: [] })
  const track = { imported: [first, second, third], fileName: '本集.XML' }
  assert.deepEqual(await store.importFile(key, file), track)
  const reopened = createDanmuStore(folder)
  assert.deepEqual(await reopened.get(key), track)
  assert.deepEqual(await reopened.get(other), { imported: [] })
  await reopened.importFile(other, file)
  assert.deepEqual(await reopened.importFile(key, replacement), { imported: [second], fileName: '替换.json' })
  assert.deepEqual(await reopened.clear(key), { imported: [] })
  assert.deepEqual(await reopened.get(other), track)
  assert.equal(await readFile(file, 'utf8'), xml)
  assert.equal(await readFile(replacement, 'utf8'), JSON.stringify([second]))
  const files = await readdir(folder)
  assert.equal(files.length, 1)
  assert.match(files[0], /^[a-f0-9]{64}\.imported\.json$/)
})

test('导入失败、非法标识不会覆盖已保存的弹幕', async t => {
  const { dir, store } = await fixture(t)
  const file = join(dir, '弹幕.xml')
  await writeFile(file, xml)
  const saved = await store.importFile('k', file)
  for (const key of ['', null, 1, 'x'.repeat(4097)]) await assert.rejects(store.get(key))
  await assert.rejects(store.importFile('k', join(dir, '内容.txt')), /XML/)
  await writeFile(file, '<i/>')
  await assert.rejects(store.importFile('k', file), /有效弹幕/)
  await writeFile(file, Buffer.from([0xff, 0xff]))
  await assert.rejects(store.importFile('k', file), /UTF-8/)
  await writeFile(file, Buffer.alloc(MAX_DANMU_BYTES + 1))
  await assert.rejects(store.importFile('k', file), /8 MiB/)
  assert.deepEqual(await store.get('k'), saved)
})

test('同一集连续导入、清除和查询按顺序完成，保留无关文件', async t => {
  const { dir, folder, store } = await fixture(t)
  const file = join(dir, '弹幕.json')
  await writeFile(file, JSON.stringify([second]))
  await mkdir(folder)
  const other = join(folder, 'other.json')
  await writeFile(other, 'other')
  const [, loaded, , cleared] = await Promise.all([
    store.importFile('k', file), store.get('k'), store.clear('k'), store.get('k')
  ])
  assert.deepEqual(loaded, { fileName: '弹幕.json', imported: [second] })
  assert.deepEqual(cleared, { imported: [] })
  assert.deepEqual(await readdir(folder), ['other.json'])
  assert.equal(await readFile(other, 'utf8'), 'other')
})

test('损坏的副本不会被静默删除，支持重新导入或清除', async t => {
  const { dir, folder, store } = await fixture(t)
  const file = join(dir, '弹幕.json')
  await writeFile(file, JSON.stringify([second]))
  const track = await store.importFile('k', file)
  const path = join(folder, (await readdir(folder))[0])
  for (const bad of [Buffer.from([0xff]), Buffer.from('{"items":[{}]}'), Buffer.from('{')]) {
    await writeFile(path, bad)
    assert.deepEqual(await store.get('k'), { imported: [], damaged: true })
    assert.deepEqual(await readFile(path), bad)
  }
  assert.deepEqual(await store.importFile('k', file), track)
  assert.deepEqual(await store.get('k'), track)
  await writeFile(path, 'null')
  assert.deepEqual(await store.get('k'), { imported: [], damaged: true })
  assert.deepEqual(await store.clear('k'), { imported: [] })
  assert.deepEqual(await store.get('k'), { imported: [] })
})

test('磁盘读取问题不会误报为数据损坏', async t => {
  const { dir, folder, store } = await fixture(t)
  const source = join(dir, '弹幕.xml')
  await writeFile(source, xml)
  await store.importFile('k', source)
  const file = join(folder, (await readdir(folder))[0])
  await store.clear('k')
  await mkdir(file)
  await assert.rejects(store.get('k'), error => !/损坏/.test(error.message))
})
