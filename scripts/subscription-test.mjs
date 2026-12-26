// node scripts/subscription-test.mjs
// 内存编译项目模块。测试只读取仓库示例和下方模拟响应，无需启动 Electron 或联网。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/main/services/subscription'; export { parseConfig } from './src/main/services/config'",
    resolveDir: fileURLToPath(new URL('../', import.meta.url))
  },
  alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=subscription-test.bundle.mjs' }
})
const { loadSubscription, parseSubscriptionText, parseConfig } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)
const origin = 'https://test.invalid'
const load = (path) => loadSubscription(origin + path, 'url', 1)
const parse = (raw) => parseConfig(raw, { sourceId: 'test', sourceName: '测试', kind: 'file' })

function mockFiles(t, files) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname
    calls.push(path)
    const value = files[path]
    if (value === undefined) return new Response('', { status: 404 })
    return new Response(typeof value === 'string' ? value : JSON.stringify(value))
  })
  return calls
}

test('旧版桌面配置、注释、尾逗号、BOM 和普通 Base64', async () => {
  const demo = await loadSubscription(new URL('../samples/demo-config.json', import.meta.url).href, 'file', 1)
  assert.equal(demo.sites[1].desktopFormat, true)
  assert.equal(demo.sites[3].api, 'csp_DemoSpider')
  const body = '\uFEFF// 测试\n{sites: [{ api: "https://example.org/path//x", },], /* 注释 */}'
  for (const text of [body, Buffer.from(body).toString('base64')]) {
    assert.deepEqual(parseSubscriptionText(text), { sites: [{ api: 'https://example.org/path//x' }] })
  }
  assert.throws(() => parseSubscriptionText('{sites: run()}'))
})

test('多仓按声明顺序展开，子仓的路径、方言和请求头相互独立', async (t) => {
  const calls = mockFiles(t, {
    '/root': {
      format: 'tvbox-desktop/1', header: { ua: 'desktop' },
      sites: [{ key: 'desktop', api: 'cms.domain.org/path', type: 3 }],
      urls: [{ url: './sub/list.json' }, './two', './bad', 'file:///private', './two#again']
    },
    '/sub/list.json': {
      urls: ['../root', './nested'], spider: './lib.jar;md5;abc', header: { ua: 'android' },
      sites: [
        { key: 'child', api: 'csp_Example', type: 3, ext: './data.json' },
        { key: 'script', api: '../scripts/main.js', type: 3, ext: 'rules/demo.js' },
        { key: 'tpl', api: './api/{ac}?wd={wd}', type: 1 }
      ],
      lives: [{ url: '../live.txt' }, { url: 'file:///D:/private' }],
      parses: [{ url: './jx?url=' }], flags: ['a'], headers: [{ host: 'a.b', header: { ua: 'test' } }]
    },
    '/sub/nested': Buffer.from('{sites:[{key:"xml",api:"/xml",type:0}],flags:["b"]}').toString('base64'),
    '/two': { sites: [{ key: 't4', api: './t4', type: 4 }] }
  })
  const raw = await load('/root')
  assert.deepEqual(calls, ['/root', '/sub/list.json', '/two', '/bad', '/sub/nested'])
  assert.match(raw.notice, /部分/)
  assert.equal(raw.sites[0].api, 'cms.domain.org/path')
  const cfg = parse(raw)
  assert.deepEqual(cfg.sites.map((s) => s.protocol), ['cms', 'spider', 'js', 'cms', 'xml', 't4'])
  assert.equal(cfg.sites[1].jar, origin + '/sub/lib.jar;md5;abc')
  assert.equal(cfg.sites[1].ext, origin + '/sub/data.json')
  assert.equal(cfg.sites[1].header['User-Agent'], 'android')
  assert.equal(cfg.sites[2].api, origin + '/scripts/main.js')
  assert.equal(cfg.sites[2].ext, origin + '/sub/rules/demo.js')
  assert.equal(cfg.sites[3].api, origin + '/sub/api/{ac}?wd={wd}')
  assert.equal(cfg.sites[5].header, undefined)
  assert.equal(cfg.sites[5].jar, undefined)
  assert.deepEqual(cfg.lives.map((l) => l.url), [origin + '/live.txt'])
  assert.equal(cfg.parses[0].url, origin + '/sub/jx?url=')
  assert.deepEqual(cfg.flags, ['a', 'b'])
  assert.equal(cfg.headers.length, 1)
})

test('storeHouse 多仓嵌套 urls，支持独立站点数组，拒绝错误对象', async (t) => {
  mockFiles(t, {
    '/store': { storeHouse: [{sourceName: '仓库', sourceUrl: './list'}] },
    '/list': { urls: [{name: '线路', url: './sites'}] },
    '/sites': [{ key: 'abc', api: './api', type: 1 }],
    '/error': { code: 403, msg: 'invalid token' }
  })
  assert.equal(parse(await load('/store')).sites[0].api, origin + '/api')
  await assert.rejects(load('/error'), /未找到 TVBox 配置/)
})

test('直播订阅兼容 M3U、TXT、内嵌分组及平铺频道', async (t) => {
  mockFiles(t, {
    '/live.m3u': '#EXTM3U\n#EXTINF:-1,One\nhttps://test.invalid/a.m3u8',
    '/live.txt': '新闻,#genre#\nOne,https://test.invalid/b.m3u8',
    '/base64': Buffer.from('新闻，#类型#\nOne，https://test.invalid/b.m3u8').toString('base64'),
    '/plain': 'One,https://test.invalid/c.m3u8',
    '/groups': [{ group: '新闻', channels: [{ name: 'One', urls: ['./a.m3u8', 'huya://123'] }] }],
    '/flat': [{ name: 'One', url: './b.m3u8' }, { name: 'Two', urls: ['/c.m3u8'] }]
  })
  for (const path of ['/live.m3u', '/live.txt', '/base64', '/plain']) {
    assert.equal(parse(await load(path)).lives[0].url, origin + path)
  }
  const grouped = parse(await load('/groups')).lives[0].channels
  assert.equal(grouped[0].group, '新闻')
  assert.deepEqual(grouped[0].urls, [origin + '/a.m3u8', 'huya://123'])
  assert.deepEqual(parse(await load('/flat')).lives[0].channels.map((ch) => ch.name), ['One', 'Two'])
})

test('拒绝只有循环和失效链接的多仓，限制嵌套深度和总文档数', async (t) => {
  const files = { '/bad': { urls: ['./bad', 'file:///private', './missing'] } }
  files['/many'] = { urls: Array.from({ length: 40 }, (_, i) => '/doc-' + i) }
  for (let i = 0; i < 40; i++) files['/doc-' + i] = { sites: [{ key: 's' + i, api: '/api' }] }
  for (let i = 0; i < 8; i++) files['/depth-' + i] = { sites: [{ key: 's' + i }], urls: ['/depth-' + (i + 1)] }
  mockFiles(t, files)
  await assert.rejects(load('/bad'), /多仓/)
  assert.equal((await load('/many')).sites.length, 31)
  assert.equal((await load('/depth-0')).sites.length, 5)
})

test('网络请求超时后终止加载', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  )
  await assert.rejects(loadSubscription(origin + '/timeout', 'url', 0.05), /超时/)
})
