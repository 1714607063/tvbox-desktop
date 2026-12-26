// node scripts/test-home-sections.mjs，仅模拟配置与站点响应，不访问网络或用户数据。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './home'; export { fixture } from './sites'",
    resolveDir: fileURLToPath(new URL('../src/main/services/', import.meta.url))
  },
  platform: 'node', format: 'esm', bundle: true, write: false,
  alias: { '@shared': fileURLToPath(new URL('../src/shared/', import.meta.url)) },
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')' },
  footer: { js: '//# sourceURL=home-sections-test.bundle.mjs' },
  plugins: [{
    name: 'offline-home',
    setup(ctx) {
      ctx.onResolve({ filter: /^\.\/(sites|settings|sources|spider)$/ }, () => ({ path: 'mock', namespace: 'test' }))
      ctx.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        export const fixture = {}
        export const getSites = async () => fixture.sites
        export const getSettings = async () => ({ concurrency: fixture.concurrency, timeout: 2, userAgent: 'Test', siteSort: fixture.mode })
        export const listSources = async () => [{ id: 'test', enabled: true }]
        export const getParsed = () => ({ home: { sections: fixture.sections } })
        export const runSpider = () => { throw new Error('测试只使用 CMS') }
      ` }))
    }
  }]
})
const { listHomeSections, clearHomeCache, fixture } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

function site(key, health, overrides) {
  return { key, name: key, enabled: true, protocol: 'cms', api: 'https://test.invalid/' + key, health, ...overrides }
}

const success = { code: 1, list: [{ vod_id: '1', vod_name: '测试影片' }] }
function setup(t, sites, sections, respond = () => success) {
  clearHomeCache()
  Object.assign(fixture, { sites, sections, mode: 'speed', concurrency: 1 })
  const calls = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input)
    const key = url.pathname.slice(1)
    calls.push(key)
    return Response.json(await respond(key, Object.fromEntries(url.searchParams)))
  })
  return calls
}

test('最快源先成功就停止，保留原栏目标题并标记真实供片站点，缓存命中不再请求', async t => {
  const calls = setup(t, [
    site('original', 480), site('off', 1, { enabled: false }), site('html', 2, { protocol: 'html' }),
    site('unsupported', 3, { unsupported: '不支持' }), site('fast', 5, { name: '快站' })
  ], [{ title: '本周推荐', site: 'original' }])
  const home = await listHomeSections()
  assert.deepEqual(home.map(s => [s.title, s.siteKey, s.siteName, s.items[0]?.siteKey]),
    [['本周推荐', 'fast', '快站', 'fast']])
  assert.deepEqual([...new Set(calls)], ['fast'])
  const count = calls.length
  assert.deepEqual(await listHomeSections(), home)
  assert.equal(calls.length, count)
})

test('一个栏目串行尝试，网络失败、业务失败、空结果或无效影片才换源，成功后不再尝试', async t => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const calls = setup(t, [
    site('slow', 90), site('empty', 20), site('invalid', 30), site('failed', -1),
    site('ok', 40), site('business', 10), site('network', 0), site('untested')
  ], [{ site: 'slow' }], async key => {
    if (key === 'network') {
      started.resolve()
      await pending.promise
      throw new Error('网络异常')
    }
    if (key === 'business') return { ...success, code: 0 }
    if (key === 'empty') return { code: 1, list: [] }
    if (key === 'invalid') return { list: [{ vod_id: '2', vod_name: ' ' }, { vod_name: '缺少编号' }] }
    return success
  })
  const result = listHomeSections()
  await started.promise
  assert.deepEqual([...new Set(calls)], ['network'])
  pending.resolve()
  const [row] = await result
  assert.equal(row.siteKey, 'ok')
  assert.deepEqual([...new Set(calls)], ['network', 'business', 'empty', 'invalid', 'ok'])
})

test('最近速度和平均速度改变优先顺序时不复用上一次的栏目缓存', async t => {
  const a = site('a', 120, { testStats: { averageMs: 30 } })
  const b = site('b', 60, { testStats: { averageMs: 80 } })
  setup(t, [a, b], [{ site: 'a' }])
  assert.equal((await listHomeSections())[0].siteKey, 'b')
  fixture.mode = 'average'
  assert.equal((await listHomeSections())[0].siteKey, 'a')
  b.testStats.averageMs = 10
  assert.equal((await listHomeSections())[0].siteKey, 'b')
})

test('同速或都未测时优先使用原栏目指定的站点，支持中文名', async t => {
  const a = site('a')
  const b = site('b', undefined, { name: '原站' })
  const calls = setup(t, [a, b], [{ site: '原站' }])
  assert.equal((await listHomeSections())[0].siteKey, 'b')
  a.health = b.health = 32
  assert.equal((await listHomeSections(true))[0].siteKey, 'b')
  assert.deepEqual([...new Set(calls)], ['b'])
})

test('四个栏目同源命中仍保留标题和顺序，跨站分类按名称映射，保留综艺最近更新', async t => {
  const preset = JSON.parse(await readFile(new URL('../samples/public-sources.json', import.meta.url), 'utf8'))
  const sections = preset.tvboxDesktop.home.sections
  assert.deepEqual(sections.map(s => s.title), ['电影 · 动作片', '电视剧 · 国产剧', '动漫 · 日本', '综艺 · 最近更新'])
  const classes = [
    [1, '电影'], [6, '动作片', 1], [13, '喜剧片', 1],
    [2, '连续剧'], [113, '国产剧', 2],
    [3, '综艺'], [42, '大陆综艺', 3],
    [4, '动漫'], [142, '日韩动漫', 4]
  ].map(([type_id, type_name, type_pid = 0]) => ({ type_id, type_name, type_pid }))
  const video = type_id => ({ vod_id: String(type_id), vod_name: '影片' + type_id, type_id,
    type_name: classes.find(c => c.type_id === type_id)?.type_name })
  const calls = setup(t, [
    site('dyttzy', 1, { enabled: false }), site('ffzy', 50), site('lzi', 1, { enabled: false }),
    site('guangsu', 300), site('subo', 1, { enabled: false })
  ], sections, (_, q) => q.ac === 'list'
    ? { code: 1, class: classes }
    : { code: 1, list: (q.t ? [Number(q.t)] : [13, 42, 113]).map(video) })
  fixture.concurrency = 5
  const home = await listHomeSections()
  assert.deepEqual(home.map(s => s.title), sections.map(s => s.title))
  assert.equal(new Set(home.map(s => s.key)).size, sections.length)
  assert.ok(home.every(s => s.origin === 'config' && s.siteKey === 'ffzy' && !s.error))
  assert.deepEqual(home.map(s => s.items.map(v => v.vod_id)), [['6'], ['113'], ['142'], ['42']])
  // 整轮只有一次目录、一次最近更新和三个分类页。
  assert.deepEqual(calls, Array(5).fill('ffzy'))
})

test('旧版订阅跳过电影最近更新，不请求该栏目，电影天堂仍能为其他栏目供片', async t => {
  const old = { title: '电影 · 最近更新', site: 'dyttzy' }
  const calls = setup(t, [site('dyttzy', 1)], [old])
  assert.deepEqual(await listHomeSections(), [])
  assert.deepEqual(calls, [])
  fixture.sections = [old, { title: '电影 · 动作片', site: 'dyttzy', typeId: 6 }]
  const home = await listHomeSections()
  assert.deepEqual(home.map(s => [s.title, s.siteKey]), [['电影 · 动作片', 'dyttzy']])
  assert.deepEqual(calls, ['dyttzy'])
})

test('仅缺少对应分类的栏目继续尝试下一站，成功后不请求第三站', async t => {
  const calls = setup(t, [site('fast', 1), site('second', 2), site('last', 3)], [
    { title: '综艺 · 最近更新', site: 'off' },
    { title: '电视剧 · 国产剧', site: 'off', typeId: 13 }
  ], (key, q) => {
    if (q.ac === 'list') return {
      class: key === 'fast' ? [{ type_id: 13, type_name: '动漫' }] : [{ type_id: 23, type_name: '国产剧' }]
    }
    if (key === 'second' && q.t === '23') return success
    if (key === 'fast' && !q.t) return { list: [{ ...success.list[0], type_name: '大陆综艺' }] }
    return { list: [] }
  })
  const home = await listHomeSections()
  assert.deepEqual(home.map(row => row.siteKey), ['fast', 'second'])
  assert.deepEqual(calls, ['fast', 'fast', 'second', 'second'])
})

test('所有源均无内容时保留栏目，未测速优先于上次测速失败的站点', async t => {
  const calls = setup(t, [site('failed', -1), site('unknown'), site('ok', 10)],
    [{ title: '本周推荐', site: 'failed' }], () => ({ list: [] }))
  const [row] = await listHomeSections()
  assert.equal(row.title, '本周推荐')
  assert.ok(row.error && !row.items.length)
  assert.deepEqual(calls, ['ok', 'unknown', 'failed'])
})

test('所有源停用时仍保留原栏目并提示无可用源，不发送请求', async t => {
  const calls = setup(t, [site('off', 5, { enabled: false })],
    [{ title: '推荐', site: 'off' }, { title: '动漫 · 日本', site: 'off', typeId: 42 }])
  const home = await listHomeSections()
  assert.deepEqual(home.map(s => s.title), ['推荐', '动漫 · 日本'])
  assert.ok(home.every(s => s.error && !s.items.length))
  assert.deepEqual(calls, [])
})

test('没有配置栏目时仍按每个已启用且兼容的站点各展示一行', async t => {
  const calls = setup(t, [site('a', 80), site('off', 1, { enabled: false }), site('b', 10)], [])
  const home = await listHomeSections()
  assert.ok(home.every(s => s.origin === 'default'))
  assert.deepEqual(home.map(s => s.siteKey).sort(), ['a', 'b'])
  assert.deepEqual([...new Set(calls)].sort(), ['a', 'b'])
})

test('加载中停用站点后，旧任务不再请求后续站点或覆盖新缓存', async t => {
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const old = site('old', 1)
  const calls = setup(t, [old, site('current', 5)], [{ site: 'old' }], async key => {
    if (key !== 'old') return success
    started.resolve()
    return pending.promise
  })
  const previous = listHomeSections()
  await started.promise
  old.enabled = false
  clearHomeCache()
  const current = await listHomeSections()
  pending.resolve({ code: 1, list: [] })
  await previous
  assert.deepEqual(current.map(s => s.siteKey), ['current'])
  assert.deepEqual(await listHomeSections(), current)
  assert.deepEqual(calls, ['old', 'current'])
})
