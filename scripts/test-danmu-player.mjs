// 独立的隐藏 Electron 窗口，使用实际点播页、preload、在线弹幕接口与模拟的 HTTP 响应和一段静音 WAV。
// 无需站点、服务器或已有播放记录。加 --screenshots 可在 dist/danmu-test/ 中保留检查图。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const parent = await realpath(tmpdir())
const dir = await mkdtemp(join(parent, 'tvbox-danmu-player-'))
const shared = { bundle: true, alias: { '@': join(root, 'src/renderer/src'), '@shared': join(root, 'src/shared') } }
const nodeBuild = { ...shared, platform: 'node', external: ['electron'] }

const main = `
  import { app, BrowserWindow, ipcMain } from 'electron'
  import { writeFileSync } from 'node:fs'
  import { join } from 'node:path'
  import { pathToFileURL } from 'node:url'
  import { IPC } from '@shared/ipc'
  import { registerDanmuIpc } from './src/main/danmuIpc'
  app.setPath('userData', __dirname)
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
  const errors = []
  delete process.env.DANDANPLAY_APP_ID
  delete process.env.DANDANPLAY_APP_SECRET
  const json = data => new Response(JSON.stringify(data))
  globalThis.fetch = async url => {
    const u = new URL(url)
    if (u.hostname === 'search.bilibili.com') {
      return new Response('<div class="media-card"><a class="text_ellipsis">风吹麦田</a>' +
        '<div class="media-card-content-head-label">2026</div>' +
        '<a href="//www.bilibili.com/bangumi/play/ep11"><button>1</button></a></div>')
    }
    if (u.pathname === '/pgc/view/web/season') return json({ code: 0, result: { episodes: [{ id: 11, title: '1', cid: 100 }] } })
    if (u.pathname === '/x/v1/dm/list.so') return new Response('<i><d p="0,1,25,65535">哔哩弹幕</d><d p="0.625,1,25,123">重复项</d></i>')
    if (u.hostname === 'api.so.360kan.com' && u.pathname === '/index') {
      return json({ code: 0, data: { longData: { rows: [{
        titleTxt: '风吹麦田', year: 2026, cat_id: 2, seriesSite: 'qq',
        seriesPlaylinks: [1, 2].map(n => ({ url: 'https://v.qq.com/x/cover/album/v00000000' + n + '.html' }))
      }] } } })
    }
    if (u.pathname.includes('/barrage/base/')) return json({ segment_index: { s: { segment_name: 'part' } } })
    if (u.pathname.includes('/barrage/segment/')) return json({ barrage_list: [
      { content: u.pathname.includes('2/part') ? '第二集弹幕' : '开场这一幕', time_offset: '625',
        content_style: JSON.stringify({ color: 'ffffff', gradient_colors: ['FDA742', 'FBF076'] }) },
      { content: '重复项', time_offset: '625' }
    ] })
    errors.push('意外请求 ' + u.hostname + u.pathname)
    throw new Error('禁止联网')
  }
  ipcMain.handle(IPC.parseResolve, (_, url) => ({
    ok: true, direct: true, url: pathToFileURL(join(__dirname, 'silence.wav')).href,
    danmu: url.includes('ep1') ? [{ text: '片源弹幕', time: 0, mode: 1, color: '#ffffff' }] : []
  }))
  let lookups = 0
  ipcMain.handle(IPC.searchRun, async (event, wd, options) => {
    const id = options?.playerRequestId
    if (!id || !['远山：归途', '河边来信'].includes(wd) || options.sites.join(',') !== 'backup') {
      errors.push('自动查找的范围或关键词有误')
    }
    const index = ++lookups
    const vod = { siteKey: 'backup', siteName: '备用站', vod_id: '2', vod_name: wd, vod_year: '2026' }
    const list = [
      { ...vod, vod_id: '3', vod_year: '2000' }, { ...vod, vod_id: '4', type_name: '电影解说' },
      { ...vod, vod_id: '5', vod_name: wd + '第二季' }
    ]
    if (index >= 2) list.push(vod)
    const result = { siteKey: 'backup', siteName: '备用站', ok: true, list }
    const progress = { wd, result, total: 1, done: 1 }
    event.sender.send(IPC.searchProgress, { ...progress, playerRequestId: id })
    await new Promise(resolve => setTimeout(resolve, 60))
    return { wd, results: [result], total: 1, ms: 60 }
  })
  ipcMain.handle(IPC.searchCancel, () => {})
  async function test() {
    await app.whenReady()
    const win = new BrowserWindow({
      width: 1120, height: 840, show: false, useContentSize: true,
      webPreferences: { preload: join(__dirname, 'preload.cjs'), backgroundThrottling: false }
    })
    registerDanmuIpc(() => win)
    const wc = win.webContents
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, cb) => {
      errors.push('意外的网络访问 ' + details.url)
      cb({ cancel: true })
    })
    wc.on('console-message', (_, details) => {
      if (details.level === 'error') errors.push(details.message)
    })
    await win.loadFile(join(__dirname, 'index.html'))
    for (const step of ['view', 'settings', 'fullscreen', 'switchEpisode', 'sources']) {
      await wc.executeJavaScript('window.steps.' + step + '()')
      if (process.argv.includes('--screenshots')) {
        await win.capturePage()
        wc.invalidate()
        await new Promise(resolve => setTimeout(resolve, 300))
        writeFileSync(join(__dirname, step + '.png'), (await win.capturePage()).toPNG())
      }
    }
    if (lookups !== 3) errors.push('两部影片应各自动查找一次，另有一次手动重试，实际共 ' + lookups + ' 次')
    if (errors.length) throw new Error(errors.join(' / '))
    writeFileSync(join(__dirname, 'report.txt'), 'OK')
    app.exit(0)
  }
  test().catch(error => {
    writeFileSync(join(__dirname, 'report.txt'), String(error.stack || error) + ' ' + errors.join(' / '))
    app.exit(1)
  })
`

const renderer = `
  import { StrictMode } from 'react'
  import { createRoot } from 'react-dom/client'
  import { MemoryRouter, Routes, Route } from 'react-router-dom'
  import Artplayer from 'artplayer'
  import { Player } from '@/pages/Player'
  import { useApp } from '@/store/useApp'
  import '@/styles/pages.css'
  import '@/styles/tokens.css'
  import '@/styles/global.css'

  const detail = {
    siteKey: 'local', siteName: '测试站', vod_id: '1', vod_name: '风吹麦田', vod_year: '2026',
    lines: [{ name: '测试线路', episodes: [1, 2].map(n => ({
      index: n - 1, name: '第0' + n + '集', url: 'ep' + n + '.mp4'
    })) }]
  }
  useApp.setState({
    details: { 'local::1': detail }, loadDetail: async () => detail, recordHistory: async () => {}
  })
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <MemoryRouter initialEntries={['/play/local/1/0/0']}>
        <Routes><Route path="/play/:siteKey/:vodId/:lineIndex/:epIndex" element={<Player />} /></Routes>
      </MemoryRouter>
    </StrictMode>
  )
  const $ = selector => document.querySelector(selector)
  const check = (ok, msg) => { if (!ok) throw new Error(msg) }
  const wait = async (test, msg) => {
    for (let i = 0; i < 200; i++) {
      if (test()) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(msg + ' ' + document.body.innerText.slice(0, 500))
  }
  const type = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const count = text => $('.danmu-count')?.textContent === text
  const combined = () => count('片源 1 条 · 腾讯视频、哔哩哔哩 3 条')
  const readOnly = () => {
    check(Object.keys(window.api.danmu).sort().join(',') === 'cancel,load,search', '只公开在线搜索、读取和取消接口')
    check(!$('.danmu-row input, .danmu-fullscreen input, .danmu-bar textarea'), '仅观看时不应有编辑框')
    check(!/发送|导入/.test($('.danmu-bar').textContent), '不能有发送或导入入口')
  }
  const visible = text => $('.tvbox-danmu')?.textContent.includes(text)
  const danmuNode = text => [...document.querySelectorAll('.tvbox-danmu span')].find(node => node.textContent === text)
  const danmuStyle = text => getComputedStyle(danmuNode(text))
  const checkEpisodes = (episode, total) => {
    const input = $('.danmu-form input:nth-child(2)')
    check(input?.readOnly && input.value === '第0' + episode + '集', '集号应跟随播放器')
    const rows = [...document.querySelectorAll('.danmu-candidates .danmu-episode')]
    check(rows.length === total && rows.every(row => row.textContent === '第' + episode + '集'), '只展示本集的弹幕来源')
  }
  const row = '.danmu-row '
  const video = () => $('video')
  window.steps = {
    async view() {
      await wait(() => video()?.readyState >= 2 && visible('片源弹幕'), '载入点播')
      video().pause()
      video().currentTime = 1
      await wait(() => !video().seeking, '定位')
      readOnly()
      check(count('片源 1 条'), '应显示片源弹幕数量')
      $(row + '.switch').click()
      await wait(() => !visible('片源弹幕'), '隐藏')
      $(row + '.switch').click()
      await wait(() => visible('片源弹幕'), '恢复显示')
      $('.danmu-search-toggle').click()
      await wait(() => $('.danmu-form'), '手动搜索')
      check($('.danmu-form input').value === '风吹麦田', '自动填入片名')
      $('.danmu-form button').click()
      await wait(() => $('.danmu-candidates label:nth-child(2) input'), '展示匹配候选')
      checkEpisodes(1, 2)
      $('.danmu-candidates label:nth-child(2) input').click()
      await wait(() => $('.danmu-line .btn-primary')?.textContent.includes('合并'), '多选')
      $('.danmu-line .btn-primary').click()
      await wait(() => combined() && visible('开场这一幕') && visible('哔哩弹幕'), '合并去重')
      check(danmuStyle('哔哩弹幕').color === 'rgb(0, 255, 255)', '哔哩弹幕应保留原色')
      const gradient = danmuStyle('开场这一幕')
      check(gradient.backgroundClip === 'text' && gradient.backgroundImage.includes('rgb(253, 167, 66)') &&
        gradient.backgroundImage.includes('rgb(251, 240, 118)'), '腾讯弹幕应保留原渐变色')
      check($('.tvbox-danmu').textContent.split('重复项').length === 2, '相同弹幕仅显示一次')
      video().currentTime = 0.624
      await wait(() => !video().seeking && !visible('开场这一幕') && visible('哔哩弹幕'), '不能提前显示 625 毫秒的弹幕')
      video().currentTime = 0.625
      await wait(() => !video().seeking && visible('开场这一幕'), '在 625 毫秒显示弹幕')
      video().currentTime = 3
      await wait(() => !video().seeking && visible('重复项'), '同一时刻的长短弹幕')
      const long = danmuNode('开场这一幕').getBoundingClientRect()
      const short = danmuNode('重复项').getBoundingClientRect()
      check(Math.abs(long.right - short.right) > 12 && long.top !== short.top, '同秒弹幕不强制右对齐且不重叠')
      readOnly()
      check($(row).scrollWidth <= $(row).clientWidth + 1, '窄窗口不应横向滚动')
    },
    async settings() {
      $(row + '[aria-expanded]').click()
      await wait(() => $('.danmu-options'), '设置')
      type($('.danmu-options input[type=number]'), '4')
      await wait(() => !visible('片源弹幕') && !visible('开场这一幕'), '延后显示弹幕')
      type($('.danmu-options input[type=number]'), '0')
      await wait(() => visible('开场这一幕'), '重置时间偏移')
      video().currentTime = 10
      await wait(() => !video().seeking && !visible('片源弹幕'), '向后跳转')
      video().currentTime = 1
      await wait(() => !video().seeking && visible('片源弹幕'), '向前跳转')
      check($('.danmu-settings').scrollWidth <= $('.danmu-settings').clientWidth + 1, '设置溢出')
    },
    async fullscreen() {
      const art = Artplayer.instances[0]
      art.fullscreenWeb = true
      art.controls.show = true
      const toggle = $('.danmu-fullscreen .switch')
      await wait(() => toggle.offsetWidth > 0 && $('.tvbox-danmu').offsetWidth > 1000, '网页全屏')
      readOnly()
      toggle.click()
      await wait(() => !visible('片源弹幕') && !visible('开场这一幕'), '全屏关闭弹幕')
      toggle.click()
      await wait(() => visible('片源弹幕') && visible('开场这一幕'), '全屏开启弹幕')
    },
    async switchEpisode() {
      Artplayer.instances[0].fullscreenWeb = false
      $('.episode[title="第02集"]').click()
      await wait(() => count('腾讯视频 2 条') && video()?.readyState >= 2 && visible('第二集弹幕'), '换集隔离')
      check(!visible('片源弹幕') && !visible('开场这一幕'), '第二集不能有上集弹幕')
      $('.danmu-search-toggle').click()
      await wait(() => $('.danmu-candidates label'), '换集后展示当前集')
      checkEpisodes(2, 1)
      $('.episode[title="第01集"]').click()
      await wait(() => count('片源 1 条') && video()?.readyState >= 2 && visible('片源弹幕'), '片源优先')
      check(!visible('第二集弹幕') && !visible('开场这一幕'), '换集不残留旧弹幕')
      check(document.querySelectorAll('.tvbox-danmu').length === 1, '重复渲染')
      $('.danmu-search-toggle').click()
      await wait(() => $('.danmu-line input[type=checkbox]'), '自动匹配开关')
      $('.danmu-line input[type=checkbox]').click()
      $('.episode[title="第02集"]').click()
      await wait(() => count('本集暂无弹幕') && video()?.readyState >= 2, '关闭自动匹配后换集')
      await new Promise(resolve => setTimeout(resolve, 500))
      check(!visible('第二集弹幕') && count('本集暂无弹幕'), '已关闭自动匹配')
      readOnly()
    },
    async sources() {
      const currentVideo = video()
      const previousSearch = useApp.getState().search
      let unrelatedProgress = 0
      const off = window.api.search.onProgress(() => unrelatedProgress++)
      const site = { enabled: true, searchable: true }
      useApp.setState({
        sites: [
          { ...site, key: 'local' }, { ...site, key: 'backup' },
          { ...site, key: 'off', enabled: false }, { ...site, key: 'closed', searchable: false },
          { ...site, key: 'unsupported', unsupported: '不可用' }
        ],
        details: { 'local::1': { ...detail, vod_name: '远山：归途加长版中英字幕' } }
      })
      await wait(() => $('.player-sources-empty button')?.disabled, '单源自动查找')
      await wait(() => $('.player-sources-empty button')?.disabled === false, '无匹配时允许重试')
      check(!$('.chip-source'), '过滤不同年份、不同季和解说')
      $('.player-sources-empty button').click()
      await wait(() => document.querySelectorAll('.chip-source').length === 2, '手动重试添加片源')
      await new Promise(resolve => setTimeout(resolve, 300))
      off()
      check(previousSearch === useApp.getState().search && !unrelatedProgress, '不影响原搜索')
      check($('.chip-source.active').textContent.includes('测试站') && video() === currentVideo, '不打断当前播放')
      $('.episode[title="第01集"]').click()
      await wait(() => visible('片源弹幕'), '换集')
      await new Promise(resolve => setTimeout(resolve, 300))
      check(document.querySelectorAll('.chip-source').length === 2, '同一影片换集沿用已找到的片源')
      const next = { ...detail, vod_name: '河边来信' }
      useApp.setState({ details: { 'local::1': next } })
      await wait(() => $('.detail-title-inline').textContent === next.vod_name && !$('.chip-source'), '切换影片清理旧候选')
      await wait(() => document.querySelectorAll('.chip-source').length === 2, '新影片无须点击即可找到备用站')
      check($('.chip-source.active').textContent.includes('测试站'), '查找成功后保持原站播放')
    }
  }
`

try {
  await Promise.all([
    build({ ...nodeBuild, stdin: { contents: main, resolveDir: root }, outfile: join(dir, 'main.cjs') }),
    build({ ...nodeBuild, entryPoints: [join(root, 'src/preload/index.ts')], outfile: join(dir, 'preload.cjs') }),
    build({
      ...shared, stdin: { contents: renderer, loader: 'tsx', resolveDir: root }, jsx: 'automatic',
      outfile: join(dir, 'test.js'), platform: 'browser'
    })
  ])
  const wav = Buffer.alloc(44 + 8000 * 16, 128)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34)
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40)
  await writeFile(join(dir, 'silence.wav'), wav)
  await writeFile(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><link href="test.css" rel="stylesheet"><div id="root" style="width:900px;margin:auto"></div><script src="test.js"></script>')
  const capture = process.argv.includes('--screenshots')
  const run = spawnSync(electron, [join(dir, 'main.cjs'), ...(capture ? ['--screenshots'] : [])], {
    windowsHide: true, timeout: 45000, encoding: 'utf8'
  })
  if (capture) {
    const shots = join(root, 'dist', 'danmu-test')
    await mkdir(shots, { recursive: true })
    for (const name of ['view', 'settings', 'fullscreen', 'switchEpisode', 'sources']) {
      const png = await readFile(join(dir, name + '.png')).catch(() => null)
      if (png) await writeFile(join(shots, 'danmu-' + name + '.png'), png)
    }
  }
  const report = await readFile(join(dir, 'report.txt'), 'utf8').catch(() => '未收到检查结果')
  assert.equal(run.status, 0, [report, run.error, run.stderr, run.stdout].filter(Boolean).join('\n'))
  assert.equal(report, 'OK')
  console.log('点播弹幕、自动查找片源、手动重试、搜索隔离和换集复用检查通过。')
} finally {
  assert.equal(dirname(await realpath(dir)), parent)
  assert.match(basename(dir), /^tvbox-danmu-player-[a-z0-9]+$/i)
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
