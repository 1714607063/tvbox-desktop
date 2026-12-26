// node scripts/xbpq-test.mjs
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './xbpq'; export { parseConfig } from './config'",
    resolveDir: fileURLToPath(new URL('../src/main/services/', import.meta.url))
  },
  alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=xbpq-test.bundle.mjs' }
})
const { parseConfig, searchXbpq, detailXbpq } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

const searchPage = [
  '<article><a href="/unrelated">广告</a></article><main>',
  '<article><a href="../detail/a" title="测试 &amp; 甲"><img src="/pic.jpg"/><i>完结</i></a></article>',
  '<article><a href="../detail/a" title="重复影片"></a></article>',
  '<article><a href="../detail/b" title="测试乙"></a></article>',
  '<article><a href="javascript:alert(1)" title="不可用"></a></article></main>'
].join('')
const detailPage = [
  '<h1>测试 &amp; 甲</h1><section>简介：只在<b>本机</b>测试</section><div>主演：甲</div>',
  '<nav><i>测试一线</i><i>备用</i><i>测试二线</i></nav>',
  '<ul><a href="../play/a1">第一集</a><a href="/play/a2?x=1&amp;y=2">第二集</a></ul>',
  '<ul><a href="/ignored">备用</a></ul>',
  '<ul><a href="/other.m3u8">正片</a><a href="file:///private">无效</a></ul>'
].join('')
const rules = {
  '请求头': 'X-Test$xbpq#User-Agent$UnitTest',
  '搜索url': '/vod/search?wd={wd}&pg={pg}', '搜索二次截取': '<main>&&</main>',
  '搜索数组': '<article>&&</article>', '搜索标题': 'title="&&"', '搜索副标题': '<i>$$</i>',
  '搜索图片': 'src="&&"', '搜索链接': 'href="&&"',
  '简介': '简介：&&</section>', '主演': '主演：&&</div>',
  '线路数组': '<i>&&</i>[不包含:备用]', '线路标题': '>&&<[替换:测试>>空]',
  '播放数组': '<ul>&&</ul>', '播放列表': '<a&&</a>', '播放标题': '>&&<', '播放链接': 'href="&&"'
}
const calls = []
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  let body = ''
  for await (const chunk of req) body += chunk
  calls.push({ url, method: req.method, headers: req.headers, body })
  if (url.pathname === '/ext.json') return res.end('// JSON5\n' + JSON.stringify(rules).replace(/}$/, ',}'))
  if (url.pathname === '/vod/search') return res.end(searchPage)
  if (url.pathname === '/detail/a') return res.end(detailPage)
  if (url.pathname === '/slow') return
  res.writeHead(404).end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
try {
  const base = 'http://127.0.0.1:' + server.address().port
  const site = parseConfig({
    spider: base + '/unused.jar',
    sites: [{ key: 'local', name: '本地测试', type: 3, api: 'csp_XBPQ', ext: base + '/ext.json' }]
  }, { sourceId: 'test', sourceName: 'test' }).sites[0]
  assert.equal(site.protocol, 'xbpq')
  assert.equal(site.unsupported, undefined)
  const hits = await searchXbpq(site, '测试 + &', 5)
  assert.equal(calls[1].url.searchParams.get('wd'), '测试 + &')
  assert.equal(calls[1].url.searchParams.get('pg'), '1')
  assert.equal(calls[1].headers['x-test'], 'xbpq')
  assert.equal(calls[1].headers['user-agent'], 'UnitTest')
  assert.deepEqual(hits.map((v) => v.vod_name), ['测试 & 甲', '测试乙'])
  assert.equal(hits[0].vod_id, base + '/detail/a')
  assert.equal(hits[0].vod_pic, base + '/pic.jpg')
  assert.equal(hits[0].vod_remarks, '完结')
  const detail = await detailXbpq(site, hits[0].vod_id)
  assert.equal(detail.vod_name, '测试 & 甲')
  assert.equal(detail.vod_actor, '甲')
  assert.match(detail.vod_content, /本机/)
  assert.deepEqual(detail.lines.map((line) => line.name), ['一线', '二线'])
  assert.deepEqual(detail.lines[0].episodes, [
    { name: '第一集', url: base + '/play/a1', index: 0 },
    { name: '第二集', url: base + '/play/a2?x=1&y=2', index: 1 }
  ])
  assert.deepEqual(detail.lines[1].episodes, [{ name: '正片', url: base + '/other.m3u8', index: 0 }])
  const inline = { ...site, ext: JSON.stringify({
    主页url: base, 搜索url: '/vod/search;post;query={wd}', 数组: rules.搜索数组,
    二次截取: rules.搜索二次截取, 播放数组: rules.播放数组
  }) }
  assert.equal((await searchXbpq(inline, '本地', 1)).length, 1)
  assert.equal(calls.at(-1).method, 'POST')
  assert.equal(new URLSearchParams(calls.at(-1).body).get('query'), '本地')
  assert.equal((await detailXbpq(inline, hits[0].vod_id)).lines[0].episodes.length, 2)
  await assert.rejects(searchXbpq({ ...site, ext: 'file:///private' }, 'a', 1), /HTTP/)
  await assert.rejects(searchXbpq({ ...site, ext: '{搜索url: run()}' }, 'a', 1), /JSON/)
  await assert.rejects(searchXbpq({ ...site, ext: '{}' }, 'a', 1), /搜索数组/)
  await assert.rejects(searchXbpq({ ...site, ext: base + '/slow', timeout: 0.1 }, 'a', 1), /超时/)
  assert.ok(!calls.some(({ url }) => url.pathname.endsWith('.jar')))
  console.log('XBPQ 声明式规则测试通过，覆盖 GET、POST、内嵌规则、远程规则、多线路和失败路径')
} finally {
  server.closeAllConnections()
  server.close()
}
