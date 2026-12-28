// 仅模拟 HTTP 响应，不访问第三方平台。
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { deflateSync, gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/main/services/danmuVideo.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')'
  },
  footer: { js: '//# sourceURL=danmu-video-test.bundle.mjs' }
})
const { readVideoDanmu } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)

const pages = {
  qq: 'http://v.qq.com/x/cover/rjae621myqca41h/i0032qxbi2v.html?source=demo',
  iqiyi: 'https://www.iqiyi.com/v_19rroc615w.html',
  mgtv: 'https://www.mgtv.com/b/342994/9574658.html'
}
const read = (platform, signal = new AbortController().signal, url = pages[platform]) =>
  readVideoDanmu({ platform, url, title: '测试剧集', episode: '第1集' }, signal)

function http(t, respond) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push(url)
    assert.equal(new URL(url).protocol, 'https:')
    assert.equal(opts.headers.Cookie, undefined)
    const data = await respond(url, opts.signal)
    return data instanceof Response ? data : Response.json(data)
  })
  return calls
}

test('仅解析对应平台播放页，拒绝错误协议、端口、凭证与相似主机名', async t => {
  const calls = http(t, () => ({}))
  for (const url of [
    'file://v.qq.com/x/page/i0032qxbi2v.html', 'https://v.qq.com:3000/x/page/i0032qxbi2v.html',
    'https://abc@v.qq.com/x/page/i0032qxbi2v.html', 'https://v.qq.com.example/x/page/i0032qxbi2v.html',
    'https://v.qq.com/?vid=../../test', pages.iqiyi, pages.mgtv
  ]) await assert.rejects(read('qq', undefined, url))
  await assert.rejects(read('iqiyi', undefined, pages.qq))
  await assert.rejects(read('mgtv', undefined, pages.qq))
  assert.deepEqual(calls, [])
})

test('腾讯去重校验分段路径，忽略单段失败，按毫秒排序并限定样式', async t => {
  const calls = http(t, url => {
    if (url.includes('/base/')) return { segment_index: [
      { segment_start: 30000, segment_name: 't/v1/30000/60000' },
      { segment_start: 0, segment_name: 't/v1/0/30000' },
      { segment_name: 't/v1/0/30000' }, { segment_name: 'wrong' },
      { segment_name: 'https://example.org/foo' }, { segment_name: '../../escape' }
    ] }
    if (url.endsWith('/wrong')) return new Response('', { status: 503 })
    if (url.endsWith('/60000')) return { barrage_list: [
      { time_offset: '31150', content: '后', content_style: { color: 'ff0000', position: 3 } },
      { time_offset: null, content: '无效' }
    ] }
    return { barrage_list: [
      { time_offset: '1500', content: ' 前 ', content_style: '{"gradient_colors":["#ABCDEF"],"position":2}' },
      { time_offset: 10, content: '首', content_style: '非法' }
    ] }
  })
  assert.deepEqual(await read('qq'), [
    { time: 0.01, text: '首', mode: 0, color: '#ffffff' },
    { time: 1.5, text: '前', mode: 1, color: '#abcdef' },
    { time: 31.15, text: '后', mode: 2, color: '#ff0000' }
  ])
  assert.equal(calls.length, 4)
  assert.equal(calls[0], 'https://dm.video.qq.com/barrage/base/i0032qxbi2v')
  assert.ok(calls.slice(1).every(url => url.startsWith('https://dm.video.qq.com/barrage/segment/i0032qxbi2v/')))
})

test('腾讯分段使用全片毫秒数，兼容渐变色、相同双色、无效色回退及数值色', async t => {
  http(t, url => url.includes('/base/') ? { segment_index: [{ segment_start: 450000, segment_name: 'part' }] } : {
    barrage_list: [
      { time_offset: '450123', content: '渐变', content_style: JSON.stringify({ color: 'ffffff', gradient_colors: ['FDA742', 'FBF076'] }) },
      { time_offset: 450456, content: '单色', content_style: { gradient_colors: ['FF1964', '#ff1964'] } },
      { time_offset: 452000, content: '回退', content_style: { gradient_colors: ['url(x)'], color: '123456' } },
      { time_offset: 453000, content: '备用', content_style: { gradient_colors: ['', '00ffff'] } },
      { time_offset: 454000, content: '整数', color: 65280 }
    ]
  })
  assert.deepEqual(await read('qq'), [
    { time: 450.123, text: '渐变', mode: 0, color: '#fda742', endColor: '#fbf076' },
    { time: 450.456, text: '单色', mode: 0, color: '#ff1964' },
    { time: 452, text: '回退', mode: 0, color: '#123456' },
    { time: 453, text: '备用', mode: 0, color: '#00ffff' },
    { time: 454, text: '整数', mode: 0, color: '#00ff00' }
  ])
})

test('爱奇艺播放页编号、五分钟桶、zlib/gzip、实体与 CDATA', async t => {
  const calls = http(t, url => {
    if (url.includes('/baseinfo/')) return { data: { durationSec: 600, displayBarrage: true } }
    const first = url.endsWith('_1.z')
    const xml = '<danmu><data><bulletInfo><content>' + (first ? 'A &amp; B' : '<![CDATA[示例]]>') +
      '</content><showTime>' + (first ? '0.5' : '320') + '</showTime><color>FF00cc</color>' +
      '<position>1</position></bulletInfo></data></danmu>'
    return new Response(first ? deflateSync(xml) : gzipSync(xml))
  })
  assert.deepEqual(await read('iqiyi'), [
    { time: 0.5, text: 'A & B', mode: 1, color: '#ff00cc' },
    { time: 320, text: '示例', mode: 1, color: '#ff00cc' }
  ])
  assert.deepEqual(calls, [
    'https://pcw-api.iqiyi.com/video/video/baseinfo/399163400',
    'https://cmts.iqiyi.com/bullet/34/00/399163400_300_1.z',
    'https://cmts.iqiyi.com/bullet/34/00/399163400_300_2.z'
  ])
})

test('爱奇艺关闭弹幕时停止，拒绝超出解压上限的分段', async t => {
  let enabled = false
  const calls = http(t, url => url.includes('/baseinfo/')
    ? { data: { durationSec: 1, displayBarrage: enabled } }
    : new Response(deflateSync(Buffer.alloc(8 * 1024 * 1024 + 1))))
  assert.deepEqual(await read('iqiyi'), [])
  assert.equal(calls.length, 1)
  enabled = true
  await assert.rejects(read('iqiyi'), /未能读取弹幕分段/)
})

test('芒果 TV 按分钟加载官方 CDN，非官方地址只回退到固定平台接口', async t => {
  let cdn = 'bullet-ws.hitv.com'
  const calls = http(t, url => {
    if (url.includes('/video/info')) return { data: { info: { time: '01:01' } } }
    if (url.includes('/getctlbarrage')) return { data: { cdn_list: cdn, cdn_version: 'bullet/tx/2026/9574658' } }
    const time = url.endsWith('0.json') || url.endsWith('time=0') ? 2000 : 62000
    return { data: { items: [{ time, content: '测试', v2_position: 2, v2_color: { color_left: { r: 10, g: 20, b: 30 } } }] } }
  })
  const expected = [2, 62].map(time => ({ time, text: '测试', mode: 2, color: '#0a141e' }))
  assert.deepEqual(await read('mgtv'), expected)
  assert.equal(calls[2], 'https://bullet-ws.hitv.com/bullet/tx/2026/9574658/0.json')
  cdn = 'bullet-ws.hitv.com.example'
  assert.deepEqual(await read('mgtv'), expected)
  assert.equal(calls.at(-1), 'https://galaxy.bz.mgtv.com/rdbarrage?vid=9574658&cid=342994&time=60000')
  assert.ok(!calls.some(url => url.includes('.example')))
})

test('芒果保留时间精度和左右双色，缺色时用白色', async t => {
  http(t, url => {
    if (url.includes('/video/info')) return { data: { info: { time: '00:10' } } }
    if (url.includes('/getctlbarrage')) return {}
    return { data: { items: [
      { time: 4123, content: '渐变', v2_color: { color_left: { r: 255, g: 0, b: 1 }, color_right: { r: 0, g: 2, b: 255 } } },
      { time: 5123, content: '默认' }
    ] } }
  })
  assert.deepEqual(await read('mgtv'), [
    { time: 4.123, text: '渐变', mode: 0, color: '#ff0001', endColor: '#0002ff' },
    { time: 5.123, text: '默认', mode: 0, color: '#ffffff' }
  ])
})

test('控制并发和总分段数，超量弹幕均匀保留首尾时间', async t => {
  let count = 0, max = 0
  const calls = http(t, async url => {
    if (url.includes('/base/')) return { segment_index: Array.from({ length: 300 }, (_, i) =>
      ({ segment_start: i * 30000, segment_name: 't/v1/' + i })) }
    max = Math.max(max, ++count)
    await setImmediate()
    count--
    const start = Number(url.split('/').at(-1)) * 30000
    return { barrage_list: Array.from({ length: 210 }, (_, i) => ({ time_offset: start + i, content: '测试' })) }
  })
  const items = await read('qq')
  assert.equal(calls.length, 241)
  assert.equal(max, 4)
  assert.equal(items.length, 50000)
  assert.equal(items[0].time, 0)
  assert.equal(items.at(-1).time, 8970.209)
})

test('切集取消时停止分段下载，不返回上一集结果', async t => {
  const cancel = new AbortController()
  const calls = http(t, url => {
    if (url.includes('/base/')) return { segment_index: Array.from({ length: 80 }, (_, i) => ({ segment_name: 'seg' + i })) }
    cancel.abort()
    return { barrage_list: [{ time_offset: 1, content: '旧集' }] }
  })
  await assert.rejects(read('qq', cancel.signal), { name: 'AbortError' })
  await assert.rejects(read('mgtv', cancel.signal), { name: 'AbortError' })
  assert.equal(calls.length, 2)
})

test('平台拒绝访问或限流后停止，不重试其他接口', async t => {
  const calls = http(t, url => {
    if (url.includes('/video/info')) return { data: { info: { time: '10:00' } } }
    if (url.includes('/getctlbarrage')) return new Response('', { status: 403 })
    if (url.includes('/base/')) return { segment_index: Array.from({ length: 80 }, (_, i) => ({ segment_name: 'seg' + i })) }
    return new Response('', { status: 429 })
  })
  await assert.rejects(read('mgtv'), /403/)
  assert.equal(calls.length, 2)
  await assert.rejects(read('qq'), /429/)
  assert.equal(calls.length, 7)
})

test('内部总时限到达时保留成功的部分', async t => {
  const timeout = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  http(t, async url => {
    if (url.includes('/base/')) return { segment_index: [{ segment_name: 'one' }, { segment_name: 'two' }] }
    if (url.endsWith('/one')) return { barrage_list: [{ time_offset: 1000, content: '已收到' }] }
    await setImmediate()
    timeout.abort()
    throw new Error('超时')
  })
  assert.deepEqual(await read('qq'), [{ time: 1, text: '已收到', color: '#ffffff', mode: 0 }])
})
