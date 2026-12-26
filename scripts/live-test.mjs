// node scripts/live-test.mjs。内存编译直播服务，只替换设置、缓存和配置存储，避免读写用户数据。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from './live'
      export * from './liveConfig'
      export { loadConfigSource } from './config'
      export { setConfig } from './sources'
      export { probeLines } from './liveHealth'
    `,
    resolveDir: fileURLToPath(new URL('../src/main/services/', import.meta.url))
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=live-test.bundle.mjs' },
  write: false,
  alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) },
  plugins: [{
    name: 'isolated-storage',
    setup(ctx) {
      ctx.onResolve({ filter: /^\.\/(settings|sources|store)$/ }, ({ path }) => ({ path, namespace: 'test' }))
      ctx.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: `
          let config
          export const getSettings = async () => ({ timeout: 3, userAgent: 'Test' })
          export const listSources = async () => [{ id: 'test', enabled: true }]
          export const getParsed = () => config
          export const setConfig = (c) => { config = c }
          export const readStore = (_, fallback) => fallback
          export const writeStore = () => {}
        `
      }))
    }
  }]
})
const {
  clearLiveCache, liveHeadersFor, loadConfigSource, loadLive, normalizeLives, parseLiveContent,
  probeLines, setConfig
} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const base = 'https://unit.invalid'
const media = base + '/one.m3u8'
const proxy = (url) => 'proxy://do=live&type=txt&ext=' + Buffer.from(url).toString('base64')
const redirect = (url) => ({ group: 'redirect', channels: [{ name: 'live', urls: [proxy(url)] }] })
assert.equal(normalizeLives([redirect(base)])[0].url, base)
assert.equal(normalizeLives([proxy(base), { url: base }]).length, 1)
assert.equal(normalizeLives([proxy(base).replace('do=live', 'do=unknown')]).length, 0)

// 即使根仓为本地文件，远程子仓和 proxy 包装也不能引用本地文件。
const local = { allowLocal: true }
const file = 'file:///D:/test/live.txt'
assert.equal(normalizeLives([file], local).length, 1)
assert.equal(normalizeLives([file]).length, 0)
assert.equal(normalizeLives([proxy(file), { remote: true, url: file }, { remote: true, url: 'C:/a' }], local).length, 0)
const group = (urls) => ({ group: 'G', channels: [{ name: 'alpha', urls }] })
assert.equal(normalizeLives([group([file, 'javascript:void(0)'])]).length, 0)
const inline = normalizeLives([group([media, media, base + '/two'])])[0].channels[0]
assert.equal(inline.group, 'G')
assert.deepEqual(inline.urls, [media, base + '/two'])

// TXT、M3U、JSON，包含多地址、相对路径、台标逗号、内联请求头和签名参数。
const txt = 'G,#genre#\nalpha,' + media
const addresses = (text) => parseLiveContent(text).map((ch) => ch.url)
assert.deepEqual(addresses(txt + '#' + base + '/two#t=1'), [media, base + '/two#t=1'])
assert.deepEqual(addresses(txt + '?token=ab$cd'), [media + '?token=ab$cd'])
assert.deepEqual(addresses(Buffer.from(txt).toString('base64')), [media])
assert.deepEqual(addresses(JSON.stringify([{ name: 'G', channel: [{ name: 'alpha', urls: [media] }] }])), [media])
assert.deepEqual(addresses(JSON.stringify([{ name: 'alpha', url: media }])), [media])
const custom = parseLiveContent(txt + '$HD|User-Agent=Test&Cookie=not-used')[0]
assert.equal(custom.url, media)
assert.deepEqual(custom.header, { 'User-Agent': 'Test' })
const m3u = `#EXTM3U
#EXTINF:-1 group-title="Group" tvg-logo="/icons/1,2.png",alpha
#EXTVLCOPT:http-user-agent=Test
one.m3u8`
assert.deepEqual(parseLiveContent(m3u, base + '/list.m3u')[0], {
  name: 'alpha', group: 'Group', logo: base + '/icons/1,2.png', url: media,
  header: { 'User-Agent': 'Test' }
})

// 测试真实 HTTP 请求、循环引用、去重及默认头和频道头的优先级。
const hits = []
const server = createServer((req, res) => {
  hits.push(req.url)
  switch (req.url) {
    case '/root':
      return res.end(JSON.stringify({ lives: [
        { name: 'A', url: './list.json', ua: 'Playlist UA', header: { 'X-Test': 'ok' } },
        { name: 'A2', url: './list.json' },
        { name: 'bad', url: file },
        { name: 'B', groups: [{ name: 'G', channel: [
          { name: 'alpha', urls: ['./one.m3u8', './second'], ua: 'Channel UA', logo: './logo.png' }
        ] }] },
        redirect(origin + '/live.txt'),
        { name: 'D', url: './master.m3u8' }
      ] }))
    case '/list.json':
      if (req.headers['user-agent'] !== 'Playlist UA' || req.headers['x-test'] !== 'ok') {
        return res.writeHead(403).end()
      }
      return res.end(JSON.stringify({ lives: [
        { url: './list.json' }, { url: './more.m3u' }, { url: file },
        { groups: [{ name: 'G', channel: [{ name: 'nested', urls: ['./third'] }] }] }
      ] }))
    case '/more.m3u':
      return res.end('#EXTM3U\n#EXTINF:-1 group-title="G",alpha\n#EXTVLCOPT:http-user-agent=Test\n./fourth.m3u8')
    case '/live.txt':
      return res.end(`G,#genre#\nalpha,${origin}/second#${origin}/fifth`)
    case '/one.m3u8':
      if (req.headers['user-agent'] !== 'Channel UA') return res.writeHead(403).end()
      return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts')
    case '/master.m3u8':
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=256000\nsub.m3u8')
    default:
      return res.writeHead(404).end()
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const config = await loadConfigSource({ id: 'test', kind: 'url', url: origin + '/root', name: 'test' }, 3)
  assert.equal(config.lives.length, 4)
  setConfig(config)
  const result = await loadLive(true)
  const channels = result.groups.flatMap((g) => g.channels)
  assert.deepEqual(hits.sort(), ['/root', '/list.json', '/more.m3u', '/live.txt', '/master.m3u8'].sort())
  assert.deepEqual(channels.map((c) => c.name).filter((n) => !n.startsWith('danking')).sort(), ['D', 'alpha', 'nested'])
  assert.deepEqual(channels.find((c) => c.name === 'alpha').urls.map((o) => o.url),
    ['/fourth.m3u8', '/one.m3u8', '/second', '/fifth'].map((u) => origin + u))
  const line = origin + '/one.m3u8'
  assert.deepEqual(liveHeadersFor(line), { 'User-Agent': 'Channel UA' })
  assert.deepEqual(liveHeadersFor(origin + '/fourth.m3u8'), { 'User-Agent': 'Test' })
  assert.deepEqual(liveHeadersFor(origin + '/third'), { 'User-Agent': 'Playlist UA' })
  assert.deepEqual(liveHeadersFor(origin + '/other'), {})
  assert.equal((await probeLines([line]))[line].ok, true)
  assert(!JSON.stringify(result).includes('X-Test'))
  clearLiveCache()
  assert.deepEqual(liveHeadersFor(line), {})
  console.log(`直播兼容测试通过，${result.total} 条线路，${channels.length} 个频道，${hits.length} 次本地 HTTP 请求`)
} finally {
  server.close()
}
