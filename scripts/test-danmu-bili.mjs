// node scripts/test-danmu-bili.mjs。使用固定响应，所有请求均在本地拦截。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/main/services/danmuBili.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=danmu-bili-test.bundle.mjs' }
})
const { searchBili, readBiliDanmu } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

const api = 'https://api.bilibili.com'
const root = 'https://www.bilibili.com'
const play = root + '/bangumi/play/'
const xml = '<i><d p="2.5,5,25,255">甲 &amp; 乙</d><d p="1,1,25,0">开头</d></i>'
const output = [
  { time: 1, text: '开头', mode: 0, color: '#000000' },
  { time: 2.5, text: '甲 & 乙', mode: 1, color: '#0000ff' }
]
const candidate = { platform: 'bilibili', title: '示例', year: '2022', episode: '第2集', url: play + 'ep22' }
const season = { code: 0, result: { episodes: [
  { id: 11, cid: 100, title: '1' }, { id: 22, cid: 200, title: '2' }
] } }
const search = 'https://search.bilibili.com/all?keyword=' + encodeURIComponent('示例')
const results = [
  '<div class="media-card">',
  '<a class="text_ellipsis" href="' + play + 'ss99"><em>示</em>例</a>',
  '<div class="media-card-content-head-label">动画 · 2022-05-20</div>',
  '<a href="' + play + 'ep11"><button>1</button></a>',
  '<a href="//www.bilibili.com/bangumi/play/ep22?from=search"><button>2</button>会员</a>',
  '<a href="' + play + 'ep22"><button>2</button></a>',
  '<a href="https://fake.invalid/bangumi/play/ep23"><button>2</button></a></div>',
  '<div class="media-card"><div class="media-card-content-head-title-tag">电影</div>',
  '<a class="text_ellipsis" href="' + play + 'ep51?theme=movie">示例电影</a>',
  '<a href="' + play + 'ep52"><button>预告</button></a></div>',
  '<a href="' + root + '/video/BV17x411w7KC">示例混剪</a>'
].join('')

function routes(t, ...expected) {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const [target, data] = expected.shift() ?? []
    assert.equal(url, target, '不应请求未预期的地址')
    assert.equal(options.headers.Cookie, undefined)
    assert.equal(options.headers.Referer, root + '/')
    if (typeof data === 'function') return data(controller)
    return new Response(typeof data === 'string' ? data : JSON.stringify(data))
  })
  t.after(() => assert.equal(expected.length, 0, '应当完成全部预期请求'))
  return controller.signal
}

test('公开搜索定位指定分集，忽略重复、非官方链接及其他集数', async t => {
  const signal = routes(t, [search, results])
  assert.deepEqual(await searchBili({ title: ' 示例 ', episode: 'EP02' }, signal), [candidate])
})

test('未指定集数列出各集，电影只返回正片，片名特殊字符不会拼成额外参数', async t => {
  const signal = routes(t, [search + '%26a%3D1', results])
  const list = await searchBili({ title: '示例&a=1', episode: '' }, signal)
  assert.deepEqual(list.map(row => [row.episode, row.url]), [
    ['第1集', play + 'ep11'], ['第2集', play + 'ep22'], ['正片', play + 'ep51']
  ])
})

test('EP、SS、MD 指向同一集时都能取到该集 XML，保留时间、颜色及模式', async t => {
  const dm = [api + '/x/v1/dm/list.so?oid=200', xml]
  const bySeason = [api + '/pgc/view/web/season?season_id=99', season]
  const signal = routes(t,
    [api + '/pgc/view/web/season?ep_id=22', season], dm,
    bySeason, dm,
    [api + '/pgc/review/user?media_id=123', { code: 0, result: { media: { season_id: 99 } } }], bySeason, dm)
  for (const url of [play + 'ep22', play + 'ss99', root + '/bangumi/media/md123']) {
    assert.deepEqual(await readBiliDanmu({ ...candidate, url }, signal), output)
  }
})

test('普通视频仅用 AV、BV 编号与分 P 参数，不采用外部提供的 cid', async t => {
  const video = { code: 0, data: { pages: [{ page: 1, cid: 100 }, { page: 2, cid: 200 }] } }
  const signal = routes(t,
    [api + '/x/web-interface/view?bvid=BV17x411w7KC', video], [api + '/x/v1/dm/list.so?oid=200', xml],
    [api + '/x/web-interface/view?aid=170001', video], [api + '/x/v1/dm/list.so?oid=100', xml])
  for (const id of ['BV17x411w7KC/?p=2&cid=400', 'av170001']) {
    assert.deepEqual(await readBiliDanmu({ ...candidate, url: root + '/video/' + id }, signal), output)
  }
})

test('不下载未匹配的分集、非法编号、异常域名和非 HTTPS 链接', async t => {
  const signal = routes(t,
    [api + '/pgc/view/web/season?ep_id=55', season],
    [api + '/pgc/view/web/season?season_id=99', season],
    [api + '/pgc/view/web/season?ep_id=22', { code: 0, result: { episodes: [{ id: 22, cid: '2&x' }] } }])
  for (const url of [play + 'ep55', play + 'ss99', play + 'ep22', play + 'epX', 'file:///ep22',
    'http://www.bilibili.com/bangumi/play/ep22', 'https://www.bilibili.com.test/bangumi/play/ep22',
    'https://a@www.bilibili.com/bangumi/play/ep22', 'https://www.bilibili.com:8080/bangumi/play/ep22']) {
    await assert.rejects(readBiliDanmu({ ...candidate, episode: '第9集', url }, signal), /分集|播放地址/)
  }
})

test('取消后停止请求，不继续下载弹幕', async t => {
  const signal = routes(t, [api + '/pgc/view/web/season?ep_id=22', controller => {
    controller.abort()
    return Response.json(season)
  }])
  await assert.rejects(readBiliDanmu(candidate, signal), { name: 'AbortError' })
  await assert.rejects(searchBili(candidate, signal), { name: 'AbortError' })
})

test('无弹幕时返回空列表，无法检索时不尝试其他登录接口', async t => {
  const signal = routes(t, [api + '/pgc/view/web/season?ep_id=22', season],
    [api + '/x/v1/dm/list.so?oid=200', '<i><chatid>200</chatid></i>'], [search, '<title>安全验证</title>'])
  assert.deepEqual(await readBiliDanmu(candidate, signal), [])
  await assert.rejects(searchBili(candidate, signal), /搜索暂不可用/)
})
