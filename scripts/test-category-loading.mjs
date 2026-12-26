// node scripts/test-category-loading.mjs
// 内存编译分类服务。站点、设置和网络响应均由测试提供，不读取用户数据或启动 Electron。
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './category'; export { setSites } from './sites'",
    resolveDir: fileURLToPath(new URL('../src/main/services/', import.meta.url))
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=category-loading-test.bundle.mjs' },
  plugins: [{
    name: 'offline-catalog',
    setup(ctx) {
      ctx.onResolve({ filter: /^\.\/(sites|settings|sources|spider)$/ }, () => ({ path: 'mock', namespace: 'test' }))
      ctx.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        let sites
        export const setSites = value => { sites = value }
        export const getSites = async () => sites
        export const getSettings = async () => ({ concurrency: 8, timeout: 2, userAgent: 'Test' })
        export const listSources = async () => []
        export const getParsed = () => undefined
        export const runSpider = () => { throw new Error('测试只使用 CMS') }
      ` }))
    }
  }]
})
const { browseCategory, clearCategoryCache, listCategories, setSites } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

function mockSites(t, keys, respond) {
  clearCategoryCache()
  setSites(keys.map(key => ({ key, name: key, enabled: true, protocol: 'cms', api: 'https://test.invalid/' + key })))
  const calls = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input)
    const query = { site: url.pathname.slice(1), ...Object.fromEntries(url.searchParams) }
    calls.push(query)
    return Response.json(await respond(query))
  })
  return calls
}

const catalog = (hk = 14) => ({
  code: 1,
  class: [
    { type_id: 2, type_name: '连续剧' },
    { type_id: 13, type_pid: 2, type_name: '国产剧' },
    { type_id: hk, type_pid: 2, type_name: '香港剧' }
  ]
})
const videos = (pagecount, ...ids) => ({ code: 1, pagecount, list: ids.map(id => ({ vod_id: id, vod_name: id })) })
const hkSites = tree => tree.find(b => b.name === '电视剧').subs.find(s => s.name === '香港').sites

test('目录并发去重，切换、翻页复用目录，失败冷却 5 分钟，正常目录缓存 10 分钟', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const keys = ['ok', 'offline', 'error', 'empty']
  const calls = mockSites(t, keys, ({ site, ac }) => {
    if (ac === 'detail') return videos(3, site)
    if (site === 'offline') throw new Error('连接超时')
    if (site === 'error') return { code: 0 }
    if (site === 'empty') return { code: 1, class: [] }
    return catalog()
  })
  const counts = () => keys.map(key => calls.filter(q => q.site === key && q.ac === 'list').length)
  await Promise.all([listCategories(), listCategories()])
  await browseCategory('电视剧', '国产')
  await browseCategory('电视剧', '香港')
  await browseCategory('电视剧', '香港', 2)
  now += 299_999
  await listCategories()
  assert.deepEqual(counts(), [1, 1, 1, 1])
  assert.deepEqual(calls.filter(q => q.ac === 'detail').map(q => [q.site, q.t, q.pg]),
    [['ok', '13', '1'], ['ok', '14', '1'], ['ok', '14', '2']])
  now += 2
  await listCategories()
  assert.deepEqual(counts(), [1, 2, 2, 2])
  now += 300_001
  await listCategories()
  assert.deepEqual(counts(), [2, 3, 3, 3])
  clearCategoryCache()
  await listCategories()
  assert.deepEqual(counts(), [3, 4, 4, 4])
})

test('首次目录尚有慢站未返回时，快站已能浏览香港剧', async t => {
  const slow = Promise.withResolvers()
  const calls = mockSites(t, ['slow', 'fast'], ({ site, ac }) =>
    ac === 'detail' ? videos(1, site) : site === 'slow' ? slow.promise : catalog())
  const snapshots = []
  const tree = listCategories(partial => snapshots.push(partial))
  await setImmediate()
  const early = snapshots.at(-1)
  const page = browseCategory('电视剧', '香港')
  const beforeSlow = await Promise.race([page, setImmediate()])
  slow.resolve(catalog(15))
  await page
  assert.equal(hkSites(await tree).length, 2)
  assert.deepEqual(hkSites(early).map(s => s.siteKey), ['fast'])
  assert.deepEqual(beforeSlow?.results.map(r => r.siteKey), ['fast'])
  assert.equal(calls.filter(q => q.ac === 'list').length, 2)
})

test('点开香港后才到的目录只补查新增站点，先前的站点不重复请求', async t => {
  const lateCatalog = Promise.withResolvers()
  const fastPage = Promise.withResolvers()
  const calls = mockSites(t, ['fast', 'late'], ({ site, ac }) => {
    if (ac === 'list') return site === 'late' ? lateCatalog.promise : catalog()
    return site === 'fast' ? fastPage.promise : videos(1, site)
  })
  const tree = listCategories()
  await setImmediate()
  const page = browseCategory('电视剧', '香港')
  await setImmediate()
  lateCatalog.resolve(catalog(15))
  await tree
  fastPage.resolve(videos(1, 'fast'))
  assert.deepEqual((await page).results.map(r => r.siteKey), ['fast', 'late'])
  assert.deepEqual(calls.filter(q => q.ac === 'detail').map(q => q.t), ['14', '15'])
})

test('目录过期后可先用旧目录翻页，后台更新失败后保留快照，冷却结束后重试', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const slow = Promise.withResolvers()
  let attempts = 0
  mockSites(t, ['a'], ({ ac, t }) => {
    if (ac === 'detail') return videos(4, t)
    attempts++
    if (attempts === 2) return slow.promise
    return catalog(attempts === 1 ? 14 : 15)
  })
  await listCategories()
  now += 600_001
  const page = browseCategory('电视剧', '香港', 2)
  const beforeSlow = await Promise.race([page, setImmediate()])
  slow.resolve({ code: 0 })
  await page
  assert.equal(beforeSlow?.results[0].list[0].vod_id, '14')
  assert.equal(attempts, 2)
  assert.deepEqual(hkSites(await listCategories())[0].typeIds, ['14'])
  now += 300_001
  assert.deepEqual(hkSites(await listCategories())[0].typeIds, ['15'])
  assert.equal(attempts, 3)
})

test('香港页先返回快站，随后合并慢站结果，正确计算总页数', async t => {
  const slow = Promise.withResolvers()
  const calls = mockSites(t, ['slow', 'fast'], ({ site, ac }) => {
    if (ac === 'list') return catalog(site === 'slow' ? 15 : 14)
    return site === 'slow' ? slow.promise : videos(2, 'fast-1')
  })
  await listCategories()
  const partials = []
  const pending = browseCategory('电视剧', '香港', 1, partial => partials.push(partial))
  await setImmediate()
  const first = partials.at(-1)
  slow.resolve(videos(5, 'slow-1'))
  const page = await pending
  assert.deepEqual(first?.results.flatMap(r => r.list.map(v => v.vod_id)), ['fast-1'])
  assert.deepEqual(page.results.flatMap(r => r.list.map(v => v.vod_id)).sort(), ['fast-1', 'slow-1'])
  assert.equal(page.pageCount, 5)
  assert.deepEqual(calls.filter(q => q.ac === 'detail').map(q => q.t).sort(), ['14', '15'])
})

test('全部子分类仍按站点交替合并、去重，并取最浅的子分类页数', async t => {
  mockSites(t, ['a'], ({ ac, t }) => {
    if (ac === 'list') return catalog()
    return t === '13' ? videos(3, '国产', '重复') : videos(5, '香港', '重复')
  })
  const page = await browseCategory('电视剧', '', 1)
  assert.deepEqual(page.results[0].list.map(v => v.vod_id), ['国产', '香港', '重复'])
  assert.equal(page.pageCount, 3)
})

test('同名站点更换配置后，旧目录迟到也不会覆盖新分类 ID', async t => {
  const old = Promise.withResolvers()
  let count = 0
  mockSites(t, ['a'], () => ++count === 1 ? old.promise : catalog(15))
  const pending = listCategories()
  await setImmediate()
  clearCategoryCache()
  await listCategories()
  old.resolve(catalog(14))
  await pending
  assert.deepEqual(hkSites(await listCategories())[0].typeIds, ['15'])
  assert.equal(count, 2)
})
