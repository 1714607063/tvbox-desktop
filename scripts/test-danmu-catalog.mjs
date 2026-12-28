// 只使用模拟目录响应。HTTP 模块在打包时替换，测试不会联网。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)), contents: `
    export { searchCatalog } from './src/main/services/danmuCatalog'
    export { setHandler } from './danmuHttp'
  ` },
  platform: 'node', format: 'esm', bundle: true, write: false,
  plugins: [{
    name: 'offline',
    setup(ctx) {
      ctx.onResolve({ filter: /^\.\/danmuHttp$/ }, () => ({ path: 'http', namespace: 'fixture' }))
      ctx.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        let handler
        export const setHandler = fn => handler = fn
        export const getJson = async (url, signal) => handler(new URL(url), signal)
      ` }))
    }
  }]
})
const { searchCatalog, setHandler } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'))
const search = (query) => searchCatalog(query, new AbortController().signal)
const results = (...rows) => ({ code: 0, data: { longData: { rows } } })
const tv = {
  cat_id: '2', en_id: 'tv', titleTxt: '同名作品', year: '2025', seriesSite: 'qiyi',
  playlinks: { qiyi: 'http://www.iqiyi.com/v_last.html', qq: 'https://v.qq.com/x/page/last.html' },
  seriesPlaylinks: [{ url: 'invalid' }, { url: 'http://www.iqiyi.com/v_two.html?vfm=abc' }]
}
const cartoon = {
  cat_id: '4', en_id: 'cartoon', title: '<b>同名作品</b>', year: 2020,
  playlinks: { bilibili1: 'https://www.bilibili.com/bangumi/play/ep80' }
}

test('同名异年作品按指定年份排序，批量补全其他平台，不把默认链接当成第一集', async () => {
  const calls = []
  setHandler(({ hostname, pathname, searchParams }) => {
    assert.equal(hostname, 'api.so.360kan.com')
    calls.push(pathname)
    if (pathname === '/index') {
      assert.equal(searchParams.get('kw'), '同名作品')
      return results(tv, cartoon)
    }
    assert.deepEqual(JSON.parse(searchParams.get('s')), [
      { cat_id: '4', ent_id: 'cartoon', site: 'bilibili1' },
      { cat_id: '2', ent_id: 'tv', site: 'qq' }
    ])
    return { data: [
      { cat_id: 2, ent_id: 'tv', site: 'qq', seriesHTML: {
        seriesPlaylinks: [{ url: 'https://v.qq.com/x/page/two.html?traceid=x', c: 'cont_out_2_42_2' }]
      } },
      { cat_id: 4, ent_id: 'cartoon', site: 'bilibili1', seriesHTML: {
        seriesPlaylinks: [{ url: '//www.bilibili.com/bangumi/play/ep1' }, { url: '//www.bilibili.com/bangumi/play/ep2' }]
      } }
    ] }
  })
  const rows = await search({ title: ' 同名作品 ', year: '2020', episode: 'EP02' })
  assert.deepEqual(calls, ['/index', '/episodesv2'])
  assert.deepEqual(rows.map(r => [r.platform, r.episode, r.year]), [
    ['bilibili', '第2集', '2020'], ['qq', '第2集', '2025'], ['iqiyi', '第2集', '2025'], ['bilibili', '第1集', '2020']
  ])
  assert.equal(rows[2].url, 'https://www.iqiyi.com/v_two.html')
})

test('批量分集不可用时只请求指定单集，查询失败仍保留已有结果', async () => {
  setHandler(({ pathname, searchParams }) => {
    if (pathname === '/index') return results(tv, cartoon)
    if (pathname === '/episodesv2') throw new Error('目录暂时不可用')
    if (searchParams.get('site') !== 'qq') throw new Error('该平台不可用')
    assert.equal(searchParams.get('start'), '41')
    assert.equal(searchParams.get('end'), '41')
    return { data: { allepidetail: { qq: [{ playlink_num: '41', url: 'http://v.qq.com/x/page/41.html' }] } } }
  })
  const rows = await search({ title: '同名作品', episode: '第041集' })
  assert.deepEqual(rows.map(r => r.episode), ['第41集', '第2集'])
})

test('电影正片支持五个平台，保留视频 ID，忽略其他域名、用户信息和无关参数', async () => {
  setHandler(() => results(
    { cat_id: 1, titleTxt: '电影', playlinks: {
      qiyi: 'http://www.iqiyi.com/v_one.html', qq: 'https://v.qq.com/x/page/one.html',
      imgo: 'https://www.mgtv.com/b/1/2.html', bilibili1: 'https://www.bilibili.com/bangumi/play/ep10',
      youku: 'https://v.youku.com/video?vid=xyz==&refer=abc'
    } },
    { cat_id: 1, titleTxt: '电影', playlinks: {
      qq: 'https://v.qq.com.invalid/x/page/one.html', qiyi: 'https://name@www.iqiyi.com/v_bad.html',
      imgo: 'file:///a.html', bilibili1: 'https://www.bilibili.com:8080/ep1', youku: 'javascript:alert(1)'
    } }
  ))
  const rows = await search({ title: '电影', episode: '正片' })
  assert.deepEqual(rows.map(r => r.platform), ['qq', 'iqiyi', 'mgtv', 'bilibili', 'youku'])
  assert.ok(rows.every(r => r.episode === '正片'))
  assert.equal(new URL(rows.at(-1).url).searchParams.get('vid'), 'xyz==')
  assert.ok(!rows.at(-1).url.includes('refer'))
})

test('综艺补全年份分期，保留真实标题和日期，避免按预告和加更的条目序号误配', async () => {
  const bonus = { name: '加更版', pubdate: '2025-06-08', playlink_num: '54', url: 'http://www.mgtv.com/b/1/54.html' }
  setHandler(({ pathname, searchParams }) => {
    if (pathname === '/index') return results({
      cat_id: '3', titleTxt: '综艺', en_id: 'abc', year: '2024', playlinks: { imgo: [bonus] }
    })
    assert.equal(searchParams.get('year'), '2025')
    return { data: { defaultepisode: [
      bonus, { name: '第12期：总决选', pubdate: '2025-06-07', playlink_num: '53', url: 'http://www.mgtv.com/b/1/53.html' }
    ] } }
  })
  const rows = await search({ title: '综艺', episode: '2025-06-07' })
  assert.deepEqual(rows.map(r => r.episode), ['加更版 2025-06-08', '第12期：总决选 2025-06-07'])
})

test('手动搜索时空集号返回可选项，超长动画仍能找到当前集', async () => {
  setHandler(() => results({
    ...cartoon, seriesSite: 'bilibili1',
    seriesPlaylinks: Array.from({ length: 1100 }, (_, i) => ({ url: 'https://www.bilibili.com/bangumi/play/ep' + (i + 1) }))
  }))
  const rows = await search({ title: '同名', episode: '' })
  assert.equal(rows.length, 1000)
  assert.equal(rows[0].episode, '第1集')
  assert.equal((await search({ title: '同名作品', episode: '第1099集' }))[0].episode, '第1099集')
})

test('无结果、服务错误和主动取消分别处理', async () => {
  setHandler(() => ({ code: 0, data: { longData: [] } }))
  assert.deepEqual(await search({ title: '无结果', episode: '' }), [])
  setHandler(() => ({ code: 1 }))
  await assert.rejects(search({ title: '目录错误', episode: '' }), /搜索暂不可用/)
  const controller = new AbortController()
  setHandler(({ pathname }, signal) => {
    if (pathname === '/index') return results(tv)
    controller.abort()
    signal.throwIfAborted()
  })
  await assert.rejects(searchCatalog({ title: '同名作品', episode: '2' }, controller.signal), { name: 'AbortError' })
})
