// 默认完全离线。显式加 --live 时用一个公开剧名验证检索、实际读取和缓存。
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const { outputFiles } = await build({
  stdin: { contents: [
    "export * from './src/main/services/danmuOnline'",
    "export * from './src/main/services/danmuHttp'",
    "export * from './src/shared/danmuMatch'"
  ].join('\n'), resolveDir: root },
  alias: { '@shared': join(root, 'src/shared') },
  platform: 'node', format: 'esm', bundle: true, write: false,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')' },
  footer: { js: '//# sourceURL=danmu-online-test.bundle.mjs' }
})
const { createDanmuOnline, rankDanmu, mergeDanmu, danmuRequest } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

const query = { title: '庆余年', episode: '第01集', year: '2019' }
const live = process.argv.includes('--live')
delete process.env.DANDANPLAY_APP_ID
delete process.env.DANDANPLAY_APP_SECRET

async function make(t) {
  const parent = await realpath(tmpdir())
  const dir = await mkdtemp(join(parent, 'tvbox-danmu-online-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(dir)), parent)
    assert.match(basename(dir), /^tvbox-danmu-online-[a-z0-9]+$/i)
    await rm(dir, { recursive: true, force: true })
  })
  return { client: createDanmuOnline(dir), dir }
}

test('按片名、集号、季数和年份匹配，歧义时不擅自选集', () => {
  const a = { ...query, platform: 'iqiyi', episode: 'EP1', url: 'a' }
  const b = { ...a, year: '2020', url: 'b' }
  const c = { ...a, title: '庆余年第二季', url: 'c' }
  const d = { ...a, episode: '第1集 预告', url: 'd' }
  assert.deepEqual(rankDanmu(query, [b, c, d, a, a]).auto, [a])
  assert.deepEqual(rankDanmu({ ...query, episode: 'E01' }, [{ ...a, title: '旧名' }, a]).auto, [a])
  assert.deepEqual(rankDanmu(query, [a, { ...a, year: '', url: 'alt' }]).auto, [a])
  assert.deepEqual(rankDanmu({ ...query, year: '' }, [a, b]).auto, [])
  assert.deepEqual(rankDanmu({ ...query, year: '' }, [a, { ...b, platform: 'youku' }]).auto, [])
  assert.deepEqual(rankDanmu(query, [a, { ...a, url: 'e' }]).auto, [])
  assert.deepEqual(rankDanmu({ ...query, episode: '' }, [a]).auto, [])
  assert.deepEqual(rankDanmu({ ...query, episode: '第2集' }, [a]).sorted, [])
  assert.deepEqual(rankDanmu({ ...query, episode: '' }, [a]).sorted, [])
  assert.equal(rankDanmu({ ...query, episode: '第12期' }, [{ ...a, episode: '第12期：决赛 2025-06-07' }]).auto.length, 1)
  assert.equal(rankDanmu({ ...query, episode: 'HD' }, [{ ...a, episode: '正片' }]).auto.length, 1)
})

test('候选和自动加载都只保留当前集，兼容补零、不同平台和同日更新', () => {
  const rows = ['第1集', 'EP01', '第2集', '第10集', '第11集', '第1集 预告', '第1集（上）'].map((episode, i) =>
    ({ ...query, episode, platform: i === 1 ? 'bilibili' : 'qq', url: String(i) }))
  const expected = rows.slice(0, 2)
  assert.deepEqual(rankDanmu(query, rows), { sorted: expected, auto: expected })
  const dated = [rows[0], rows[2]].map(row => ({ ...row, episode: row.episode + ' 2025-06-07' }))
  assert.deepEqual(rankDanmu({ ...query, episode: '第01集 2025-06-07' }, dated).sorted, [dated[0]])
  assert.deepEqual(rankDanmu({ ...query, episode: '20250607' }, [dated[1]]).sorted, [dated[1]])
  assert.deepEqual(rankDanmu({ ...query, episode: '第20250607期' }, [dated[1]]).sorted, [dated[1]])
})

test('跨平台合并相同时间的重复项，抽样保留片尾', () => {
  const rows = [5, 1, 1.2, 1.9, 3, 30].map(time => ({ text: '同一句', time }))
  assert.deepEqual(mergeDanmu([rows.slice(0, 2), rows.slice(2)]).map(i => i.time), [1, 3, 5, 30])
  assert.equal(mergeDanmu([rows], 2).at(-1).time, 30)
})

const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
const fake = async url => {
  const u = new URL(url)
  if (u.hostname === 'search.bilibili.com') return new Response('<html></html>')
  if (u.hostname === 'api.so.360kan.com' && u.pathname === '/index') {
    return json({ code: 0, data: { longData: { rows: [{
      titleTxt: query.title, year: 2019, cat_id: '2', seriesSite: 'qq',
      seriesPlaylinks: [{ url: 'https://v.qq.com/x/cover/album/i0032qxbi2v.html' }]
    }] } } })
  }
  if (u.pathname.includes('/barrage/base/')) return json({ segment_index: { s: { segment_name: 'part' } } })
  if (u.pathname.includes('/barrage/segment/')) return json({ barrage_list: [
    { content: '测试', time_offset: '1000', content_style: { gradient_colors: ['ff1964', 'fbf076'] } }
  ] })
  if (u.pathname.endsWith('/search/episodes')) {
    assert.equal(u.searchParams.get('episode'), '1')
    assert.equal(u.searchParams.get('anime'), query.title)
    return json({ animes: [{ animeTitle: query.title, year: 2019, episodes: [{ episodeId: 20001, episodeTitle: '第1集' }] }] })
  }
  if (u.pathname.endsWith('/comment/20001')) return json({ comments: [{ p: '1,1,123,0', m: '测试' }, { p: '2,5,255,0', m: '合并' }] })
  throw new Error('意外请求 ' + u.origin + u.pathname)
}

test('目录与兼容服务合并，限定候选，换集后旧结果不可继续加载，缓存损坏可恢复', async t => {
  const { client, dir } = await make(t)
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(!init.headers.Cookie && !init.headers.Authorization && !init.headers['X-AppId'])
    calls.push(url)
    return fake(url)
  })
  const found = await client.search('q', query, 'https://example.org/token/api/v2/')
  assert.deepEqual(found.warnings, [])
  assert.deepEqual(found.choices.map(row => row.platform), ['qq', 'dandan'])
  assert.equal(found.recommended.length, 2)
  assert.ok(!JSON.stringify(found).includes('https://'))
  await assert.rejects(client.load('x', ['https://example.org'], true), /过期/)
  await assert.rejects(client.load('x', Array(2).fill(found.recommended[0]), true), /每个平台/)
  const one = await client.load('single', found.recommended, false)
  assert.equal(one.items.length, 1)
  const multi = await client.load('both', found.recommended, true)
  assert.deepEqual(multi.items.map(item => item.text), ['测试', '合并'])
  assert.deepEqual(multi.items[0], { text: '测试', time: 1, color: '#ff1964', endColor: '#fbf076', mode: 0 })
  const size = calls.length
  const reopened = createDanmuOnline(dir)
  const next = await reopened.search('q2', query, 'https://example.org/token/api/v2/')
  const repeated = await reopened.load('cached', next.recommended, true)
  assert.deepEqual(repeated.items, multi.items)
  assert.equal(calls.length, size + 3)
  for (const name of await readdir(dir)) await writeFile(join(dir, name), '{')
  assert.equal((await reopened.load('reload', next.recommended, true)).loaded.length, 2)
  assert.ok(calls.length > size + 3)
  await client.search('q3', query, '')
  await assert.rejects(client.load('stale', found.recommended, true), /过期/)
})

test('关闭或换集会中断请求，不把视频地址当关键词，也不访问外部跳转', async t => {
  const { client } = await make(t)
  const requests = t.mock.method(globalThis, 'fetch', (_, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
  await assert.rejects(client.search('bad', { ...query, title: 'https://site/movie?id=123' }, ''), /不要输入播放地址/)
  assert.equal(requests.mock.callCount(), 0)
  const pending = client.search('first', query, '')
  client.cancel('first')
  await assert.rejects(pending, /aborted/i)
  requests.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: 'https://example.org/' } }))
  await assert.rejects(danmuRequest('https://api.so.360kan.com/', new AbortController().signal), /不受支持/)
})

test('单个平台失败时自动改选，官方凭证仅用于官方请求且不传到加速域名', async t => {
  const { client } = await make(t)
  process.env.DANDANPLAY_APP_ID = 'test-id'
  process.env.DANDANPLAY_APP_SECRET = 'example-key'
  t.after(() => { delete process.env.DANDANPLAY_APP_ID; delete process.env.DANDANPLAY_APP_SECRET })
  const headers = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    headers.push([new URL(url).hostname, init.headers])
    if (url.includes('/barrage/base/')) return new Response(null, { status: 503 })
    if (url.includes('api.dandanplay.net/api/v2/comment/')) {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.dandanplay.net/comment/20001' } })
    }
    return fake(url)
  })
  const result = await client.search('a', query, '')
  const track = await client.load('b', result.recommended, false)
  assert.equal(track.loaded[0], result.choices.find(c => c.platform === 'dandan').id)
  assert.match(track.warnings[0], /503/)
  assert.ok(headers.some(([host]) => host === 'cdn.dandanplay.net'))
  for (const [host, h] of headers) {
    assert.equal(Boolean(h['X-Signature']), host === 'api.dandanplay.net')
    assert.ok(!JSON.stringify(h).includes('example-key'))
  }
})

test('公开示例剧集的端到端验证', { skip: !live }, async t => {
  const { client } = await make(t)
  const result = await client.search('demo', query, '')
  console.log('可选平台', result.choices.slice(0, 5).map(c => [c.platform, c.title, c.year, c.episode]), result.warnings)
  assert.ok(result.recommended.length, '应有可自动匹配的分集')
  const track = await client.load('load', result.recommended, false)
  console.log('实测条数', track.items.length, '末条时间', track.items.at(-1)?.time, '秒', track.warnings)
  console.log('含颜色', track.items.filter(row => row.color !== '#ffffff' || row.endColor).length,
    '其中双色渐变', track.items.filter(row => row.endColor).length)
  assert.ok(track.items.length)
  assert.ok(track.items.every((row, i, rows) => row.time >= 0 && (!i || row.time >= rows[i - 1].time)))
  t.mock.method(globalThis, 'fetch', () => { throw new Error('缓存未命中') })
  const cached = await client.load('cache', track.loaded, true)
  assert.equal(cached.items.length, track.items.length)
  assert.ok(cached.items.every(({ time, color, endColor }, i) =>
    time === track.items[i].time && color === track.items[i].color && endColor === track.items[i].endColor))
})
