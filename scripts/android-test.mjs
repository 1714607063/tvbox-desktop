// 使用独立的内存存储和回环 HTTP 服务，测试从订阅到播放器的调用，绝不读取用户配置。
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const out = join(root, 'out')
await mkdir(out, { recursive: true })
const dir = await mkdtemp(join(out, 'android-test-'))
after(() => rm(dir, { recursive: true, force: true }))
const options = {
  absWorkingDir: root, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
  alias: { '@shared': join(root, 'src/shared') }
}
await build({
  ...options, entryPoints: ['src/main/services/spiderWorker.ts'], outfile: join(dir, 'spiderWorker.js')
})
await build({
  ...options,
  stdin: {
    contents: ['config', 'settings', 'sources', 'sites', 'search', 'detail', 'parse', 'home', 'category', 'playbackHeaders']
      .map(name => 'export * from "./' + name + '"').join('\n'),
    resolveDir: join(root, 'src/main/services')
  },
  outfile: join(dir, 'api.cjs'),
  plugins: [{
    name: 'memory-only',
    setup(ctx) {
      ctx.onResolve({ filter: /^\.\/store$/ }, () => ({ path: 'store', namespace: 'memory' }))
      ctx.onLoad({ filter: /.*/, namespace: 'memory' }, () => ({ contents: `
        const db = new Map()
        export const readStore = async (k,v) => db.get(k) ?? v
        export const writeStore = (k,v) => db.set(k,v)
      ` }))
    }
  }]
})
const api = createRequire(import.meta.url)(join(dir, 'api.cjs'))
const calls = []
let config
const classes = [{ type_id: '6', type_name: '动作片' }]
const row = {
  vod_id: '42', vod_name: '测试剧', vod_pic: '/a.jpg',
  vod_play_from: 'cdn', vod_play_url: '第一集$opaque-id'
}
const server = createServer((req, res) => {
  const url = new URL(req.url, origin)
  const q = Object.fromEntries(url.searchParams)
  const path = url.pathname
  calls.push({ path, q, headers: req.headers })
  const json = (value) => res.end(JSON.stringify(value))
  if (path === '/config') return json(config)
  if (path === '/xml') return res.end(`<?xml version="1.0" encoding="utf-8"?>
    <rss><class><ty id="6">动作片</ty></class><list pagecount="3"><video>
    <id>42</id><name><![CDATA[测试剧]]></name><pic>/a.jpg</pic>
    <dl><dd flag="one"><![CDATA[第一集$/ep1.m3u8#第二集$/ep2.m3u8]]></dd>
    <dd flag="two">全集$${origin}/all.mp4</dd></dl></video></list></rss>`)
  if (path === '/api') return res.end('callback(' + JSON.stringify({
    code: 1, class: classes, list: [{ ...row, vod_play_url: '正片$' + origin + '/film.mp4' }]
  }) + ');')
  if (path === '/t4') {
    if (q.play === 'invalid') return json({
      url: origin + '/invalid.mp4', danmaku: origin + '/comments.xml', danmu: 'C:/comments.json', danmuku: '{bad'
    })
    if (q.play === 'oversized') return json({
      url: origin + '/large.mp4', danmu: Array(50_001).fill({ time: 3, text: '过多' })
    })
    if (q.play === 'parsed') return json({
      url: 'opaque', playUrl: origin + '/resolve?url=', danmu: '[{"time":5,"text":"保留站点弹幕"}]'
    })
    if (q.play) return json({ parse: 0, url: ['高清', origin + '/stream'], format: 'application/x-mpegURL',
      danmaku: '<i><d p="2.5,5,25,16711680,0,0,0,0">内嵌弹幕</d></i>',
      header: JSON.stringify({ Referer: origin + '/ref', Cookie: 'restricted=1' }) })
    return json({ class: classes, list: [row] })
  }
  if (path === '/resolve') {
    if (q.url === 'opaque') return json({ url: origin + '/resolved.mp4' })
    if (q.url === 'no-video') return json({ danmaku: origin + '/wrong.m3u8', danmu: "location.href='" + origin + "/comments'" })
    return json({ data: {
      url: origin + '/resolved.mp4', header: { 'User-Agent': 'Demo' },
      danmuku: { comments: [{ p: '4,4,255,0', m: '解析弹幕' }] }
    } })
  }
  if (path === '/helper.js') return res.end('export const title = "测试剧"')
  if (path === '/row') return json(row)
  if (path === '/spider.js') return res.end(`
    import {title} from './helper.js'
    let cfg
    export default {
      init(ext) { cfg = ext },
      home() { return { class: ${JSON.stringify(classes)} } },
      homeVod() { return {list: [JSON.parse(req('/row').content)]} },
      async category() { return this.homeVod() },
      async search(wd) {
        if (cfg.tag !== '正确' || typeof process !== 'undefined' || typeof require !== 'undefined') throw Error('初始化失败')
        const result = await http('/row')
        const item = JSON.parse(result.content)
        item.vod_name = title + pdfh('<i>!</i>', 'i&&Text')
        return JSON.stringify({list:[item]})
      },
      async detail(id) { return this.homeVod() },
      play(flag, id, flags) {
        if (flag !== 'cdn' || id !== 'opaque-id' || !flags.includes('cdn')) throw Error('播放参数错误')
        return {parse:0,url:'${origin}/js.m3u8',danmu:[{time:3,text:'脚本弹幕'}]}
      }
    }
  `)
  if (path === '/legacy.js') return res.end(`
    export function __jsEvalReturn() {
      let key
      return {
        init(config){ key = config.skey },
        async search() { const r = await req('/row'); return {list:[{...JSON.parse(r.content),vod_name:key}]} }
      }
    }
  `)
  if (path === '/loop.js') return res.end('export default { search() { for(;;){} } }')
  res.statusCode = 404
  res.end()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
after(() => server.close())
const origin = 'http://127.0.0.1:' + server.address().port
const site = (key, type, api, extra) => ({ key, name: key, type, api, ...extra })
config = {
  sites: [
    site('xml', 0, './xml'),
    site('json', '1', './api', { header: '{"User-Agent":"TVBoxTest"}' }),
    site('t4', 4, './t4', { ext: 'extra' }),
    site('js', 3, './spider.js', { ext: {tag:'正确'} }),
    site('jar', 3, 'csp_Demo'), site('py', 3, './spider.py'),
    site('jx', 1, './api', { playUrl: './resolve?url=', searchable: 0 }),
    site('legacy', 3, './legacy.js', {enabled: false}),
    site('loop', 3, './loop.js', {enabled: false, timeout: 1})
  ],
  spider: './spider.jar', flags: ['cdn'], allowJs: true,
  parses: [{name:'解析',url:'./resolve?url=',type:0}]
}
const source = await api.addSource({name:'安卓测试', url: origin + '/config'})
const synced = await api.syncSource(source.id)
test('通用请求默认 10 秒，已同步站点跟随通用设置并保留单独指定的超时', async () => {
  assert.equal((await api.getSettings()).timeout, 10)
  assert.equal((await api.getSite('json')).timeout, 10)
  try {
    await api.saveSettings({ timeout: 20 })
    assert.equal((await api.getSite('json')).timeout, 20)
    assert.equal((await api.getSite('loop')).timeout, 1)
  } finally {
    await api.saveSettings({ timeout: 10 })
  }
})

test('区分安卓类型与旧版桌面类型，缓存和配置不能擅自授权 JS', async () => {
  assert.equal(synced.error, undefined)
  assert.equal(synced.supportedCount, 4)
  const parsed = api.getParsed(source.id)
  assert.deepEqual(parsed.sites.map((s) => s.protocol), ['xml','cms','t4','js','spider','spider','cms','js','js'])
  assert.equal(parsed.sites[4].jar, origin + '/spider.jar')
  assert.equal(parsed.parses[0].type, 0)
  const desktop = await api.loadConfigSource({id:'demo',name:'示例',kind:'file',url:join(root,'samples/demo-config.json')})
  assert.deepEqual(desktop.sites.map((s) => s.type), [3,3,1,0,2])
  assert.deepEqual(desktop.sites.map((s) => !!s.unsupported), [false,false,false,true,true])
  assert.deepEqual((await api.searchableSites()).map((s) => s.key).sort(), ['json','t4','xml'])
  assert.equal(calls.some((c) => c.path.endsWith('.js')), false)
})
test('聚合搜索、首页、分类和详情共用 XML、JSON、T4 协议', async () => {
  const response = await api.searchAll('中文词')
  assert.equal(response.results.length, 3)
  for (const result of response.results) {
    assert.equal(result.ok, true, result.message)
    assert.equal(result.list[0].vod_pic, origin + '/a.jpg')
    assert.equal((await api.testSite(result.siteKey)).ok, true)
  }
  assert.equal(calls.find((c) => c.path === '/api').headers['user-agent'], 'TVBoxTest')
  assert.ok(calls.some((c) => c.path === '/xml' && c.q.wd === '中文词' && !c.q.ac))
  assert.ok(calls.some((c) => c.path === '/t4' && c.q.wd === '中文词' && c.q.extend === 'extra'))
  const home = await api.listHomeSections(true)
  assert.equal(home.filter((s) => s.items.length).length, 4)
  const page = await api.browseCategory('电影','',2)
  assert.equal(page.results.filter((s) => s.ok).length, 4)
  assert.ok(calls.some((c) => c.path === '/xml' && c.q.ac === 'videolist' && c.q.t === '6' && c.q.pg === '2'))
  const detail = await api.getVodDetail('xml','42')
  assert.deepEqual(detail.lines.map((line) => line.name), ['one','two'])
  assert.equal(detail.lines[0].episodes[1].url, origin + '/ep2.m3u8')
  assert.equal((await api.getVodDetail('json','42')).lines[0].episodes[0].url, origin + '/film.mp4')
})

async function searchWithProgress(wd, playerRequestId) {
  const progress = []
  const response = await api.searchAll(wd, { playerRequestId, concurrency: 1 }, (result, done, total) => {
    progress.push([result.siteKey, done, total])
  })
  assert.equal(response.wd, wd)
  assert.equal(response.total, 3)
  assert.deepEqual(progress, response.results.map((r, i) => [r.siteKey, i + 1, response.total]))
  for (const result of response.results) assert.equal(result.ok, true, result.message)
  return response.results.map(r => r.siteKey).sort()
}

const searchSites = ['json', 't4', 'xml']
test('同一关键词的前台搜索与播放页找片源同时完成，进度分别汇总', async () => {
  const results = await Promise.all([
    searchWithProgress('同一关键词'), searchWithProgress('同一关键词', 'player-shared')
  ])
  assert.deepEqual(results, [searchSites, searchSites])
})

for (const cancelPlayer of [false, true]) {
  const label = cancelPlayer ? '播放页' : '前台'
  test('取消' + label + '搜索时丢弃在途结果，不影响另一边继续查站点', async () => {
    const id = 'player-cancel-' + label
    const cancelled = '取消' + label
    // 等首个请求到达回环服务再取消，确保覆盖在途结果，避免依靠定时器猜测时机。
    const cancel = req => {
      if (new URL(req.url, origin).searchParams.get('wd') === cancelled) {
        api.cancelSearch(cancelPlayer ? id : undefined)
      }
    }
    server.on('request', cancel)
    try {
      const results = await Promise.all([
        searchWithProgress(cancelPlayer ? '继续前台' : cancelled),
        searchWithProgress(cancelPlayer ? cancelled : '继续播放页', id)
      ])
      assert.deepEqual(results, cancelPlayer ? [searchSites, []] : [[], searchSites])
      assert.equal(calls.filter(c => c.q.wd === cancelled).length, 1)
    } finally {
      server.off('request', cancel)
    }
  })
}

test('播放页新查询替换旧查询，旧 ID 的延迟取消不影响新查询', async () => {
  const previous = searchWithProgress('上一部', 'player-old')
  const current = searchWithProgress('下一部', 'player-current')
  api.cancelSearch('player-old')
  assert.deepEqual(await Promise.all([previous, current]), [[], searchSites])
})

test('T4 和站点解析器返回真实地址，敏感请求头只限同一窗口和精确播放地址', async () => {
  const detail = await api.getVodDetail('t4','42')
  const result = await api.resolvePlayUrl(detail.lines[0].episodes[0].url,{siteKey:'t4',flag:'cdn'})
  assert.equal(result.url, origin + '/stream', result.error)
  assert.ok(calls.some((c) => c.path === '/t4' && c.q.play === 'opaque-id' && c.q.flag === 'cdn'))
  assert.equal(result.format, 'application/x-mpegURL')
  assert.deepEqual(result.danmu, [{ time: 2.5, text: '内嵌弹幕', mode: 1, color: '#ff0000' }])
  api.registerPlayback(1, result)
  assert.equal(api.playbackHeadersFor(1, result.url).Cookie,'restricted=1')
  assert.deepEqual(api.playbackHeadersFor(1, origin + '/ep.ts'), {Referer:origin+'/ref'})
  assert.deepEqual(api.playbackHeadersFor(2, result.url), {})
  assert.deepEqual(api.playbackHeadersFor(1, 'https://other.invalid/ep.ts'), {})
  const jx = await api.resolvePlayUrl('id?abc=42',{siteKey:'jx'})
  assert.equal(jx.url, origin + '/resolved.mp4')
  assert.equal(jx.header['User-Agent'],'Demo')
  assert.deepEqual(jx.danmu, [{ time: 4, text: '解析弹幕', mode: 2, color: '#0000ff' }])
  assert.ok(!('danmu' in jx.attempts[0]))
  assert.ok(calls.some((c) => c.path === '/resolve' && c.q.url === 'id?abc=42'))
})
test('内嵌弹幕经过二次解析仍可使用，跳过链接、路径、坏数据和过量弹幕，不增加请求', async () => {
  const start = calls.length
  const parsed = await api.resolvePlayUrl('parsed', { siteKey: 't4' })
  assert.equal(parsed.url, origin + '/resolved.mp4')
  assert.equal(parsed.danmu[0].text, '保留站点弹幕')
  for (const id of ['invalid', 'oversized']) {
    const result = await api.resolvePlayUrl(id, { siteKey: 't4' })
    assert.equal(result.ok, true, result.error)
    assert.equal(result.danmu, undefined)
  }
  const missing = await api.resolvePlayUrl('no-video', { siteKey: 'jx' })
  assert.equal(missing.ok, false)
  assert.deepEqual(calls.slice(start).map((c) => c.path), ['/t4', '/resolve', '/t4', '/t4', '/resolve'])
})
test('直接读取 JSON 播放页和使用指定解析器都返回当前弹幕', async () => {
  const page = await api.resolvePlayUrl(origin + '/resolve')
  const parser = await api.resolvePlayUrl(origin + '/page', { prefer: '解析' })
  for (const result of [page, parser]) {
    assert.equal(result.url, origin + '/resolved.mp4', result.error)
    assert.equal(result.danmu[0].text, '解析弹幕')
    assert.ok(!('danmu' in result.attempts[0]))
  }
})
test('JS 授权、模块导入、同步和异步请求、播放、兼容工厂和中断', async () => {
  await api.updateSource(source.id,{allowJs:true})
  const js = await api.getSite('js')
  const search = await api.searchSite(js, '中文词')
  assert.equal(search.ok,true, search.message)
  assert.equal(search.list[0].vod_name,'测试剧!')
  const detail = await api.getVodDetail('js','42')
  const play = await api.resolvePlayUrl(detail.lines[0].episodes[0].url, {siteKey:'js',flag:'cdn'})
  assert.equal(play.url,origin+'/js.m3u8',play.error)
  assert.deepEqual(play.danmu, [{ time: 3, text: '脚本弹幕', mode: 0, color: '#ffffff' }])
  assert.equal((await api.testSite('js')).ok,true)
  const legacy = await api.searchSite(await api.getSite('legacy'),'测试')
  assert.equal(legacy.list[0]?.vod_name,'legacy',legacy.message)
  const loop = await api.searchSite(await api.getSite('loop'),'测试')
  assert.match(loop.message,/超时|interrupt/)
  await api.updateSource(source.id,{allowJs:false})
  assert.ok((await api.getSite('js')).unsupported)
})
test('同步失败保留缓存，停用再启用能恢复，换地址收回脚本权限', async () => {
  await assert.rejects(api.updateSource(source.id,{t4Endpoints:{jar:'file:///test'}}),/HTTP/)
  await api.updateSource(source.id,{t4Endpoints:{jar:origin+'/t4'}})
  assert.equal((await api.getSite('jar')).protocol,'t4')
  assert.equal((await api.getSite('jar')).jar,undefined)
  assert.equal((await api.testSite('jar')).ok,true)
  await api.syncSource(source.id)
  assert.equal((await api.getSite('jar')).linkedT4,true)
  config = '错误响应'
  assert.ok((await api.syncSource(source.id)).error)
  assert.ok(await api.getSite('json'))
  await api.updateSource(source.id,{enabled:false})
  assert.equal((await api.getSites()).length,0)
  await api.updateSource(source.id,{enabled:true,allowJs:true})
  assert.equal((await api.getSite('js')).unsupported, undefined)
  const changed = await api.updateSource(source.id,{url:origin + '/another'})
  assert.equal(changed.allowJs,false)
  assert.equal(changed.t4Endpoints,undefined)
  assert.equal(changed.raw,undefined)
})
test('本地中文路径、catvod 类入口、分页、详情数组、播放参数与目录隔离', async () => {
  const subdir = join(dir,'订阅')
  await mkdir(subdir)
  await writeFile(join(dir,'outside.js'), 'export default { search: () => ({list:[]}) }')
  await writeFile(join(subdir,'目录.js'), `
    import { Spider } from 'catvod'
    export default class Demo extends Spider {
      init(ext) { this.title = JSON.parse(ext).title }
      homeContent() { return {class:[{type_id:'movie', type_name:'电影'}]} }
      categoryContent(tid,pg) { return this.page([{vod_id:tid, vod_name:this.title}],pg,20) }
      searchContent(wd,quick,pg) { return {list:[{vod_id:pg,vod_name:this.title + wd}]} }
      detailContent(ids) { return {list:ids.map(id=>({vod_id:id,vod_name:this.title,vod_play_url:'正片$'+id}))} }
      playerContent(flag,id) { return {url:'https://unit.invalid/'+id+'.mp4',parse:0} }
    }
  `)
  const path = join(subdir,'local.json')
  await writeFile(path, JSON.stringify({sites:[
    site('local',3,'./目录.js',{ext:{title:'本地'}}),site('outside',3,'../outside.js')
  ]}))
  const local = await api.addSource({url:path})
  await api.syncSource(local.id)
  await api.updateSource(local.id,{allowJs:true})
  // 此测试直接调用服务，模拟主进程在订阅更新后对分类缓存的处理。
  api.clearCategoryCache()
  const result = await api.searchSite(await api.getSite('local'),'搜索')
  assert.equal(result.list[0]?.vod_name,'本地搜索',result.message)
  const page = await api.browseCategory('电影','',1)
  assert.equal(page.results[0].list[0]?.vod_id,'movie',page.results[0].message)
  const detail = await api.getVodDetail('local','555')
  assert.equal(detail.lines[0].episodes[0].url,'555')
  assert.equal((await api.resolvePlayUrl('555',{siteKey:'local'})).url,'https://unit.invalid/555.mp4')
  const denied = await api.searchSite(await api.getSite('outside'),'搜索')
  assert.equal(denied.ok,false)
})
