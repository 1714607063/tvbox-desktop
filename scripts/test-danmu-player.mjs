// 独立的隐藏 Electron 窗口，使用实际点播页、preload、弹幕存储和一段静音 WAV。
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
  import { app, BrowserWindow, dialog, ipcMain } from 'electron'
  import { writeFileSync } from 'node:fs'
  import { join } from 'node:path'
  import { pathToFileURL } from 'node:url'
  import { IPC } from '@shared/ipc'
  import { registerDanmuIpc } from './src/main/danmuIpc'
  app.setPath('userData', __dirname)
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
  const errors = []
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [join(__dirname, 'demo.xml')] })
  ipcMain.handle(IPC.parseResolve, (_, url) => ({
    ok: true, direct: true, url: pathToFileURL(join(__dirname, 'silence.wav')).href,
    danmu: url.includes('ep1') ? [{ text: '片源弹幕', time: 0, mode: 1, color: '#ffffff' }] : []
  }))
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
    for (const step of ['view', 'settings', 'fullscreen', 'switchEpisode']) {
      await wc.executeJavaScript('window.steps.' + step + '()')
      if (process.argv.includes('--screenshots')) {
        await win.capturePage()
        wc.invalidate()
        await new Promise(resolve => setTimeout(resolve, 300))
        writeFileSync(join(__dirname, step + '.png'), (await win.capturePage()).toPNG())
      }
    }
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
  import { danmuTrackKey } from '@/utils/media'
  import '@/styles/pages.css'
  import '@/styles/tokens.css'
  import '@/styles/global.css'

  const detail = {
    siteKey: 'local', siteName: '测试站', vod_id: '1', vod_name: '风吹麦田', vod_year: '2026',
    lines: [{ name: '测试线路', episodes: [1, 2].map(n => ({
      index: n - 1, name: '第' + n + '集', url: 'ep' + n + '.mp4'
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
  const combined = () => count('片源 1 条 · 导入 4 条')
  const readOnly = () => {
    check(Object.keys(window.api.danmu).sort().join(',') === 'clear,get,importFile', '只公开读取、导入和移除接口')
    check(!$('.danmu-row input, .danmu-fullscreen input, .danmu-bar textarea'), '仅观看时不应有编辑框')
    check(!$('.danmu-bar').textContent.includes('发送'), '仅观看时不应有发送入口')
  }
  const visible = text => $('.tvbox-danmu')?.textContent.includes(text)
  const row = '.danmu-row '
  const video = () => $('video')
  window.steps = {
    async view() {
      const key = danmuTrackKey(detail, 0, 0)
      const other = structuredClone(detail)
      other.lines[0].episodes[0].name = 'EP01'
      other.lines[0].episodes[0].url = 'new.mp4'
      check(key === danmuTrackKey(other, 0, 0), '同集换源')
      other.vod_year = '2025'
      check(key !== danmuTrackKey(other, 0, 0), '同名不同年份')
      await wait(() => video()?.readyState >= 2 && visible('片源弹幕') && !$(row + '[title^="导入 XML"]').disabled, '载入点播')
      video().pause()
      video().currentTime = 1
      await wait(() => !video().seeking, '定位')
      readOnly()
      check(count('片源 1 条'), '应显示片源弹幕数量')
      $(row + '.switch').click()
      await wait(() => !visible('片源弹幕'), '隐藏')
      $(row + '.switch').click()
      await wait(() => visible('片源弹幕'), '恢复显示')
      $(row + 'button[title^="导入 XML"]').click()
      await wait(() => combined() && visible('开场这一幕'), '导入文件')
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
      $('.episode[title="第2集"]').click()
      await wait(() => count('本集暂无弹幕') && video()?.readyState >= 2, '换集隔离')
      check(!visible('片源弹幕') && !visible('开场这一幕'), '第二集不能有上集弹幕')
      $('.episode[title="第1集"]').click()
      await wait(() => combined() && video()?.readyState >= 2, '本集重新打开')
      video().pause()
      video().currentTime = 1
      await wait(() => visible('开场这一幕') && visible('片源弹幕'), '从磁盘恢复')
      check(document.querySelectorAll('.tvbox-danmu').length === 1, '重复渲染')
      window.confirm = () => true
      $(row + '[aria-expanded]').click()
      await wait(() => $('.danmu-sources .btn'), '清除入口')
      $('.danmu-sources .btn').click()
      await wait(() => count('片源 1 条') && visible('片源弹幕') && !visible('开场这一幕'), '移除导入时保留片源弹幕')
      readOnly()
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
  await writeFile(join(dir, 'demo.xml'), await readFile(join(root, 'samples/danmu-demo.xml')))
  await writeFile(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><link href="test.css" rel="stylesheet"><div id="root" style="width:900px;margin:auto"></div><script src="test.js"></script>')
  const capture = process.argv.includes('--screenshots')
  const run = spawnSync(electron, [join(dir, 'main.cjs'), ...(capture ? ['--screenshots'] : [])], {
    windowsHide: true, timeout: 45000, encoding: 'utf8'
  })
  if (capture) {
    const shots = join(root, 'dist', 'danmu-test')
    await mkdir(shots, { recursive: true })
    for (const name of ['view', 'settings', 'fullscreen', 'switchEpisode']) {
      const png = await readFile(join(dir, name + '.png')).catch(() => null)
      if (png) await writeFile(join(shots, 'danmu-' + name + '.png'), png)
    }
  }
  const report = await readFile(join(dir, 'report.txt'), 'utf8').catch(() => '未收到检查结果')
  assert.equal(run.status, 0, [report, run.error, run.stderr, run.stdout].filter(Boolean).join('\n'))
  assert.equal(report, 'OK')
  console.log('点播弹幕仅观看、导入、开关、时间偏移、跳转、网页全屏、换集、恢复与移除测试通过，全程无网络请求。')
} finally {
  assert.equal(dirname(await realpath(dir)), parent)
  assert.match(basename(dir), /^tvbox-danmu-player-[a-z0-9]+$/i)
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
