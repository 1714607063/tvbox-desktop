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
const { parseConfig, searchXbpq, detailXbpq, XbpqRuleError, xbpqAddress } = await import(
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
  if (url.pathname === '/unavailable.json') return res.end(JSON.stringify({ 主页url: '/missing?token=hidden' }))
  if (url.pathname === '/vod/search') return res.end(searchPage)
  if (url.pathname === '/') return res.end([
    '<form action="/account"><input name="q"><input type="password"></form>',
    '<form action="https://example.invalid/search"><input name="wd"></form>',
    '<form action="/vodsearch/-------------.html?type=vod" method="get">',
    '<input type="hidden" name="mid" value="1"><input type="hidden" name="token" value="ignore">',
    '<input class="search-input" name="wd"></form>'
  ].join(''))
  if (url.pathname === '/post-form') return res.end(
    '<form action="/vod/search" method="post"><input name="searchword"></form>')
  if (url.pathname === '/vodsearch/-------------.html') return res.end([
    '<nav><a href="/category">测试分类</a></nav>',
    '<a href="/index.php/vod/detail/id/1.html" title="无关推荐">无关推荐</a>',
    '<div class="module-search-item"><a href="/index.php/vod/detail/id/2.html">',
    '<img alt="测试影片" data-original="/found.jpg"></a><div class="module-item-note">更新至3集</div></div>',
    '<a href="/index.php/vod/detail/id/2.html">测试影片</a>',
    '<a href="/vodplay/3"><img alt="测试播放"></a>'
  ].join(''))
  if (url.pathname === '/no-form') return res.end('<html>首页</html>')
  if (url.pathname === '/index.php/ajax/suggest') {
    if (url.searchParams.get('wd') === '停用') return res.end('{"code":999}')
    if (url.searchParams.get('wd') === '空') return res.end('{"code":1,"list":[]}')
    if (url.searchParams.get('wd') === '未开放') return res.writeHead(404).end()
    return res.end(JSON.stringify({ code: 1, url: '/search', list: [
      { id: 5, name: '甲', vod_link: '/detail/a', pic: '/a.jpg' },
      { id: 6, name: '重复', vod_link: '/detail/a' },
      { id: 7, name: '不安全', vod_link: 'javascript:foo()' }
    ] }))
  }
  if (url.pathname === '/empty-rule') return res.end('{}')
  if (url.pathname === '/reset') return res.destroy()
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
  assert.equal(site.api, 'csp_XBPQ')
  assert.equal(site.displayUrl, base + '/ext.json')
  assert.equal(xbpqAddress(base + '/ext.json?token=hidden'), base + '/ext.json')
  assert.equal(xbpqAddress("{主页URL: 'https://video.invalid/home', 搜索url: '/search?wd={wd}',}"), 'https://video.invalid/home')
  assert.equal(xbpqAddress('{"分类url":"https://category.invalid/show/{cateId}"}'), 'https://category.invalid/')
  assert.equal(xbpqAddress('{"搜索地址":"https://search.invalid/find;post;wd={wd}"}'), 'https://search.invalid/')
  assert.equal(xbpqAddress('{"主页":"https://user:password@video.invalid/"}'), '')
  assert.equal(xbpqAddress('{invalid'), '')
  assert.equal(calls.length, 0)
  let address
  const hits = await searchXbpq(site, '测试 + &', 5, url => { address = url })
  assert.equal(address, base + '/')
  assert.equal(calls.length, 2)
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
  const source = (ext) => ({ ...site, ext: JSON.stringify(ext) })
  // 截图对应的规则将三个字段都留空，主页和分类地址指向内容站。
  const auto = source({
    主页url: base + '/', 分类url: base + '/index.php/vod/show/id/{cateId}/page/{catePg}.html',
    搜索模式: '1', 搜索url: '', 搜索数组: '', 数组: '', 图片: 'data-original="&&"', 链接: 'href="&&"'
  })
  const cards = await searchXbpq(auto, '测试 + &', 10)
  assert.deepEqual(cards.map(v => v.vod_name), ['测试影片'])
  assert.equal(cards[0].vod_id, base + '/index.php/vod/detail/id/2.html')
  assert.equal(cards[0].vod_pic, base + '/found.jpg')
  assert.equal(cards[0].vod_remarks, '更新至3集')
  assert.equal(calls.at(-1).url.pathname, '/vodsearch/-------------.html')
  assert.deepEqual(Object.fromEntries(calls.at(-1).url.searchParams), { type: 'vod', mid: '1', wd: '测试 + &' })
  assert.equal(calls.at(-2).url.pathname, '/')
  const category = source({ 分类url: base + '/show/{cateId}-{catePg}.html', 数组: 'stui-vodlist__box&&</h4>' })
  assert.equal((await searchXbpq(category, '测试', 1))[0].vod_name, '测试影片')
  const post = source({ 主页url: base + '/post-form', 数组: rules.搜索数组, 二次截取: rules.搜索二次截取 })
  assert.equal((await searchXbpq(post, '测试', 1))[0].vod_name, '测试 & 甲')
  assert.equal(calls.at(-1).method, 'POST')
  assert.equal(new URLSearchParams(calls.at(-1).body).get('searchword'), '测试')
  const branch = source({
    搜索url: base + '/vod/search?wd=&pg={pg}', 数组: '默认--<li>&&</li>||搜索--<article>&&</article>',
    标题: '默认--<h2>&&</h2>||搜索--title="&&"', 二次截取: '<main>&&</main>'
  })
  assert.equal((await searchXbpq(branch, '测试', 1))[0].vod_name, '测试 & 甲')
  assert.equal(calls.at(-1).url.searchParams.get('wd'), '测试')
  const suggest = source({ 主页url: base + '/no-form' })
  const suggested = await searchXbpq(suggest, '甲', 10)
  assert.deepEqual(suggested.map(v => v.vod_id), [base + '/detail/a'])
  assert.equal(suggested[0].vod_pic, base + '/a.jpg')
  assert.deepEqual(await searchXbpq(suggest, '空', 1), [])
  await assert.rejects(searchXbpq(suggest, '停用', 1), XbpqRuleError)
  await assert.rejects(searchXbpq(suggest, '未开放', 1), XbpqRuleError)
  const count = calls.length
  await assert.rejects(searchXbpq({ ...site, ext: base + '/empty-rule' }, '不发送给规则仓库', 1), XbpqRuleError)
  assert.equal(calls.length, count + 1)
  await assert.rejects(searchXbpq({ ...site, ext: base + '/missing' }, 'a', 1), /下载规则失败.*HTTP 404/)
  await assert.rejects(searchXbpq({ ...site, ext: base + '/unavailable.json' }, 'a', 1,
    url => { address = url }), /请求主页失败.*HTTP 404/)
  assert.equal(address, base + '/missing')
  await assert.rejects(searchXbpq(source({ 主页url: base + '/missing' }), 'a', 1), /请求主页失败.*HTTP 404/)
  await assert.rejects(searchXbpq(source({ 搜索url: base + '/missing?wd={wd}' }), 'a', 1), /请求搜索页失败.*HTTP 404/)
  await assert.rejects(searchXbpq(source({ 搜索url: base + '/reset?wd={wd}' }), 'a', 1), /请求搜索页失败.*连接中断/)
  await assert.rejects(searchXbpq({ ...site, ext: 'file:///private' }, 'a', 1), /HTTP/)
  await assert.rejects(searchXbpq({ ...site, ext: '{搜索url: run()}' }, 'a', 1), /JSON/)
  await assert.rejects(searchXbpq({ ...site, ext: '{}' }, 'a', 1), /主页url 或分类url/)
  await assert.rejects(searchXbpq({ ...site, ext: base + '/slow', timeout: 0.1 }, 'a', 1), /超时/)
  assert.ok(!calls.some(({ url }) => url.pathname.endsWith('.jar')))
  console.log('XBPQ 规则测试通过，覆盖缺省搜索、同源表单、JSON、GET/POST、多线路和分阶段错误')
} finally {
  server.closeAllConnections()
  server.close()
}
