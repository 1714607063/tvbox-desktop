// node scripts/test-site-health.mjs
// 只使用内存配置和模拟响应，避免访问真实站点或改动用户的启用开关。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { testSite, setSitesEnabled } from './sites'
      export * from './sites'
      export { reset, replaceSource, readStore, writeStore, getParsed, XbpqRuleError } from './sources'
      export { useApp } from '@/store/useApp'
      window.api.sites = { test: testSite, setAllEnabled: setSitesEnabled }
    `,
    resolveDir: fileURLToPath(new URL('../src/main/services/', import.meta.url))
  },
  platform: 'node', format: 'esm', bundle: true, write: false,
  alias: { '@': fileURLToPath(new URL('../src/renderer/src', import.meta.url)) },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) +
      '); const window = { api: {} }; const navigator = { onLine: true }'
  },
  footer: { js: '//# sourceURL=site-health-test.bundle.mjs' },
  plugins: [{
    name: 'offline-sites',
    setup(ctx) {
      ctx.onResolve({ filter: /^\.\/(sources|store|settings|vod|xbpq)$/ }, () => ({ path: 'mock', namespace: 'test' }))
      ctx.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        let source, respond
        const db = new Map()
        export const replaceSource = (base = 'https://test.invalid/') => {
          source = { sites: ['a', 'b', 'c'].map(key => ({
            key, name: key, sourceId: 'test', enabled: true, protocol: 'cms', api: base + key
          })) }
        }
        export const reset = fn => { db.clear(); replaceSource(); respond = fn }
        export const listSources = async () => [{ id: 'test', enabled: true }]
        export const getParsed = id => id === 'test' ? source : undefined
        export const readStore = async (key, fallback) => {
          if (!db.has(key)) db.set(key, fallback)
          return db.get(key)
        }
        export const writeStore = (key, value) => db.set(key, value)
        export const getSettings = async () => ({ timeout: 2 })
        export const hasCatalog = site => site.protocol === 'cms'
        export const requestVod = site => respond(site.key)
        export const resolveHeader = () => ({})
        export class XbpqRuleError extends Error {}
        export const searchXbpq = site => respond(site.key)
      ` }))
    }
  }]
})
const { testSite, getSite, getSites, setSitesEnabled, reset, replaceSource, readStore, writeStore,
  getParsed, XbpqRuleError, useApp } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)
const success = { code: 1, list: [{ vod_name: '测试' }] }

test('XBPQ 未匹配、规则错误和网络失败都计为测试失败，批量自动关闭并保留成功均值', async () => {
  let initial = true
  reset(key => {
    if (initial) return success.list
    if (key === 'a') return []
    if (key === 'b') throw new XbpqRuleError('XBPQ 搜索规则不支持')
    throw new Error('HTTP 503')
  })
  for (const site of getParsed('test').sites) site.protocol = 'xbpq'
  const first = await testSite('a')
  assert.equal(first.ok, true)
  initial = false
  const sites = await getSites()
  let summary
  useApp.setState({ sites, settings: { autoDisableSites: true }, notify: text => { summary = text } })
  await useApp.getState().testSites(sites)
  const { sites: displayed, siteTestResults } = useApp.getState()
  assert.match(siteTestResults.get('a').message, /未匹配/)
  assert.equal(siteTestResults.get('b').message, 'XBPQ 搜索规则不支持')
  for (const site of displayed) {
    assert.equal(siteTestResults.get(site.key).ok, false)
    assert.ok(!siteTestResults.get(site.key).inconclusive)
    assert.equal(site.enabled, false)
    assert.equal(site.health, -1)
    assert.equal(site.testStats.attempts, site.key === 'a' ? 2 : 1)
  }
  assert.equal(displayed[0].testStats.averageMs, first.ms)
  assert.deepEqual(await getSites(), displayed)
  assert.match(summary, /不可用 3 个，已自动关闭 3 个/)
})

test('单站测试遵守自动关闭开关，成功或未执行搜索的站点保留启用状态', async () => {
  reset(key => {
    if (key === 'a') throw new XbpqRuleError('XBPQ 未找到搜索表单或可用的搜索建议')
    return success.list
  })
  for (const site of getParsed('test').sites) Object.assign(site, { protocol: 'xbpq', searchable: site.key !== 'c' })
  const sites = await getSites()
  useApp.setState({ sites, settings: { autoDisableSites: false }, notify: () => {} })
  await useApp.getState().testSites([sites[0]])
  assert.equal((await getSite('a')).enabled, true)
  assert.equal((await getSite('a')).health, -1)
  useApp.setState({ settings: { autoDisableSites: true } })
  await useApp.getState().testSites([useApp.getState().sites[0]])
  assert.equal((await getSite('a')).enabled, false)
  await useApp.getState().testSites(useApp.getState().sites.slice(1))
  assert.equal((await getSite('b')).enabled, true)
  assert.equal((await getSite('c')).enabled, true)
  assert.equal((await getSite('c')).testStats, undefined)
})

test('XBPQ 不可搜索时跳过探测，保留手动停用状态', async () => {
  let calls = 0
  reset(() => { calls++; return [] })
  Object.assign(getParsed('test').sites[0], { protocol: 'xbpq', searchable: false })
  await setSitesEnabled(['a'], false)
  const result = await testSite('a')
  assert.equal(result.inconclusive, true)
  assert.equal(calls, 0)
  assert.deepEqual((await readStore('sites')).a, { enabled: false })
})

test('并发测速保存每站耗时，失败时覆盖旧成绩且不直接改变启用状态', async t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const keys = ['a', 'b', 'c']
  const replies = keys.map(() => Promise.withResolvers())
  const started = Promise.withResolvers()
  let count = 0
  reset(key => {
    if (++count === keys.length) started.resolve()
    if (count <= keys.length) return replies[keys.indexOf(key)].promise
    if (key === 'a') return { code: 0, list: success.list }
    if (key === 'b') return { code: 1, list: [] }
    throw new Error('请求超时')
  })
  const pending = keys.map(testSite)
  await started.promise
  for (const i of [2, 0, 1]) {
    now += 15
    replies[i].resolve(success)
    const result = await pending[i]
    assert.equal(result.ok, true)
    assert.equal(result.ms, now - 1000)
    assert.equal((await getSite(keys[i])).health, result.ms)
  }
  const failed = await Promise.all(keys.map(testSite))
  for (const [i, key] of keys.entries()) {
    assert.equal(failed[i].ok, false)
    const site = await getSite(key)
    assert.equal(site.health, -1)
    assert.equal(site.enabled, true)
  }
})

test('批量停用后手动测试成功只更新耗时，不重新启用', async () => {
  reset(() => success)
  await setSitesEnabled(['a', 'b'], false)
  const result = await testSite('a')
  assert.equal(result.ok, true)
  assert.equal((await getSite('a')).health, result.ms)
  assert.equal((await getSite('a')).enabled, false)
  assert.equal((await getSite('b')).enabled, false)
  assert.equal((await getSite('c')).enabled, true)
})

test('切换配置后同名站点的旧测速结果不能覆盖新成绩', async () => {
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  let first = true
  reset(() => {
    if (!first) return success
    first = false
    started.resolve()
    return late.promise
  })
  const pending = testSite('a')
  await started.promise
  replaceSource()
  const current = await testSite('a')
  assert.equal(current.ok, true)
  late.resolve({ code: 0 })
  await assert.rejects(pending, /配置已更新/)
  assert.equal((await getSite('a')).health, current.ms)
})

test('逐次保存成功和失败耗时，0ms 参与平均，失败不影响成功均值', async t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const samples = [
    { at: 1500, ms: 500, ok: false },
    { at: 1500, ms: 0, ok: true },
    { at: 1601, ms: 101, ok: true },
    { at: 2401, ms: 800, ok: false }
  ]
  let i = 0
  reset(() => {
    const sample = samples[i++]
    now += sample.ms
    return sample.ok ? success : { code: 0 }
  })
  for (const [attempts, successes, averageMs] of [[1, 0, undefined], [2, 1, 0], [3, 2, 50.5], [4, 2, 50.5]]) {
    const { testStats } = await testSite('a')
    assert.equal(testStats.attempts, attempts)
    assert.equal(testStats.successes, successes)
    assert.equal(testStats.averageMs, averageMs)
    assert.deepEqual((await getSite('a')).testStats, testStats)
  }
  const saved = JSON.parse(JSON.stringify(await readStore('sites')))
  assert.deepEqual(Object.values(saved.a.testHistory).map(h => h.samples), [samples])
  writeStore('sites', saved)
  const site = await getSite('a')
  assert.equal(site.health, -1)
  assert.equal(site.testStats.averageMs, 50.5)
})

test('旧版单次成功耗时只纳入一次，旧失败标记不当作耗时', async t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  reset(() => { now += 10; return success })
  writeStore('sites', { a: { health: 40 }, b: { health: -1 } })
  assert.deepEqual((await getSite('a')).testStats, { attempts: 1, successes: 1, averageMs: 40 })
  await testSite('a')
  assert.deepEqual((await testSite('a')).testStats, { attempts: 3, successes: 3, averageMs: 20 })
  const history = Object.values((await readStore('sites')).a.testHistory)[0]
  assert.deepEqual(history.samples[0], { at: null, ms: 40, ok: true })
  assert.deepEqual((await testSite('b')).testStats, { attempts: 1, successes: 1, averageMs: 10 })
})

test('同名站点切换接口后独立统计，切回原地址保留历史', async t => {
  let now = 1000
  let ms = 15
  t.mock.method(Date, 'now', () => now)
  reset(() => { now += ms; return success })
  await testSite('a')
  replaceSource('https://other.invalid/api?key=')
  const changed = await getSite('a')
  assert.equal(changed.health, undefined)
  assert.equal(changed.testStats, undefined)
  ms = 55
  assert.deepEqual((await testSite('a')).testStats, { attempts: 1, successes: 1, averageMs: 55 })
  assert.doesNotMatch(JSON.stringify(await readStore('sites')), /other\.invalid/)
  replaceSource()
  assert.deepEqual((await getSite('a')).testStats, { attempts: 1, successes: 1, averageMs: 15 })
})
