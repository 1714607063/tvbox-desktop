// node scripts/test-update-flow.mjs。只在内存中调用实际的 IPC 处理器，不启动 Electron 或安装程序。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../src/', import.meta.url))
const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    contents: `
      import './preload/index'
      export { registerUpdateIpc } from './main/updateIpc'
      export { AppVersion } from './renderer/src/components/AppVersion'
      export { IPC } from './shared/ipc'
      export { app, ipcMain, ipcRenderer, dialog, session, shell, services } from 'electron'
    `
  },
  alias: { '@shared': root + 'shared' },
  platform: 'node', format: 'esm', jsx: 'automatic', bundle: true, write: false,
  loader: { '.ps1': 'text' }, define: { 'process.platform': '"win32"', 'process.arch': '"x64"' },
  plugins: [{
    name: 'offline-update',
    setup(ctx) {
      ctx.onResolve({ filter: /^(electron|node:fs|zustand|\.\/icons|\.\/services\/(store|update|updateInstaller))$/ },
        () => ({ path: 'mock', namespace: 'test' }))
      ctx.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ resolveDir: root, contents: `
        import { EventEmitter } from 'node:events'
        export const app = {}, ipcMain = {}, dialog = {}, shell = {}, session = {}, services = {}
        export const ipcRenderer = new EventEmitter()
        export const contextBridge = { exposeInMainWorld: (key, value) => { services[key] = value } }
        export const existsSync = path => services.files.has(path)
        export const checkUpdate = v => services.check(v)
        export const downloadUpdate = (...args) => services.download(...args)
        export { planInstall } from './main/services/updateInstaller'
        export const flushForUpdate = () => services.flush()
        export const prepareInstall = (...args) => services.prepare(...args)
        export const Icon = () => null
        export function create(init) {
          const state = init()
          return Object.assign(() => state, { getState: () => state, setState: patch => Object.assign(state, patch) })
        }
      ` }))
    }
  }]
})
const { registerUpdateIpc, IPC, app, ipcMain, ipcRenderer, dialog, session, shell, services, AppVersion } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const exe = { kind: 'exe', name: 'TVBox.Desktop-0.2.2-x64.exe', size: 2048 }
const zip = { kind: 'zip', name: 'TVBox.Desktop-0.2.2-x64.zip', size: 4096 }

function setup(overrides = {}, response = 0) {
  const calls = [], handlers = {}, progress = []
  const info = {
    available: true, currentVersion: '0.2.1', latestVersion: '0.2.2', releaseUrl: 'https://example.invalid/release',
    assets: [exe], ...overrides
  }
  const expectedInstaller = info.assets.find(a => a.kind === 'exe') ?? info.fallbackInstaller
  services.files = new Set()
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false, send: (channel, n, speed, route) => {
      assert.equal(channel, IPC.updateProgress)
      progress.push(n)
      ipcRenderer.emit(channel, {}, n, speed, route)
    }
  })
  const event = { sender, senderFrame: sender.mainFrame }
  const win = { webContents: sender }
  const events = new EventEmitter()
  Object.assign(app, {
    isPackaged: true, getPath: k => '/mock/' + k, getVersion: () => info.currentVersion,
    on: events.on.bind(events), quit() {
      events.emit('before-quit', { preventDefault: () => assert.fail('更新交接后不应阻止退出') })
      calls.push('quit')
    }
  })
  ipcMain.handle = (channel, fn) => { handlers[channel] = fn }
  ipcRenderer.invoke = async (channel, ...args) => handlers[channel](event, ...args)
  dialog.showMessageBox = async (owner, options) => {
    assert.equal(owner, win)
    assert.ok(options.message.includes(info.latestVersion))
    assert.equal(options.cancelId, 1)
    if (!info.assets.length && info.fallbackInstaller) {
      assert.equal(options.buttons[0], '下载')
      assert.ok(options.detail.includes('v' + info.packageVersion))
      assert.ok(options.detail.includes('无法升级到 v' + info.latestVersion))
    }
    calls.push('ask')
    return { response }
  }
  shell.openExternal = url => calls.push(url)
  shell.showItemInFolder = path => calls.push('reveal ' + path)
  services.check = async () => { calls.push('check'); return info }
  services.download = async (asset, dir, signal, send) => {
    assert.ok(info.assets.includes(asset) || asset === info.fallbackInstaller)
    calls.push('download ' + asset.kind)
    send(45)
    const file = '/mock/package.' + asset.kind
    services.files.add(file)
    return file
  }
  services.flush = async () => { calls.push('flush') }
  services.prepare = async (plan, path, signal, flush) => {
    assert.equal(plan.asset, expectedInstaller)
    assert.equal(path, '/mock/package.exe')
    if (info.fallbackInstaller) {
      assert.equal(plan.mode, 'setup')
      assert.equal(plan.version, info.packageVersion)
    }
    signal.throwIfAborted()
    await flush()
    calls.push('handoff')
  }
  registerUpdateIpc(() => win)
  const invoke = async (name, ...args) => handlers[IPC[name]](event, ...args)
  const check = () => invoke('updateCheck')
  const install = (v = info.latestVersion) => invoke('updateInstall', v)
  return { check, install, invoke, sender, calls, progress, event }
}

function buttons(node) {
  if (Array.isArray(node)) return node.flatMap(buttons)
  if (!node?.props) return []
  if (node.type === 'button') return [node.props]
  return buttons(node.props.children)
}

test('设置页点击检查更新，仅发现新版时询问，选择稍后不下载', async t => {
  t.after(() => { delete globalThis.window })
  for (const available of [false, true]) {
    const { check, install, calls } = setup({ available }, 1)
    globalThis.window = { api: { update: { check, install } } }
    const tree = AppVersion({ version: '0.2.1' })
    await buttons(tree).find(btn => btn.children.includes('检查更新')).onClick()
    assert.deepEqual(calls, available ? ['check', 'ask'] : ['check'])
  }
})

test('代理使用独立 Chromium 会话，设置页隐藏代理域名，保留测速、网速和官方回退提示', async t => {
  t.after(() => { delete globalThis.window })
  const { calls } = setup()
  globalThis.window = { api: services.api }
  const screen = () => AppVersion({ version: '0.2.1' })
  const label = node => {
    if (Array.isArray(node)) return node.map(label).join('')
    if (node?.props) return label(node.props.children)
    return typeof node === 'string' || typeof node === 'number' ? String(node) : ''
  }
  const url = new URL('https://gh.acmsz.top/https://github.com/owner/repo/releases/download/prod/setup.exe')
  const options = { credentials: 'omit', redirect: 'manual' }
  session.fromPartition = (name, settings) => {
    assert.equal(name, 'update-proxies')
    assert.deepEqual(settings, { cache: false })
    return { fetch: async (target, init) => {
      assert.equal(target, url.href)
      assert.equal(init, options)
      return new Response(null, { status: 200 })
    } }
  }
  let checked = false
  services.download = async (_asset, _dir, signal, send, fetchProxy) => {
    assert.match(label(screen()), /正在测速/)
    assert.match(label(screen()), /取消下载/)
    assert.equal((await fetchProxy(url, options)).status, 200)
    send(10, undefined, 'gh.qfmc0721.cc.cd')
    assert.match(label(screen()), /正在下载 10%取消下载/)
    assert.doesNotMatch(label(screen()), /gh\.qfmc0721\.cc\.cd/)
    send(12, 2 * 1024 * 1024, url.host)
    assert.match(label(screen()), /正在下载 12% · 2\.0 MB\/s取消下载/)
    assert.doesNotMatch(label(screen()), /gh\.acmsz\.top/)
    send(13, 512 * 1024, 'GitHub 官方')
    assert.match(label(screen()), /13% · 512 KB\/s · GitHub 官方/)
    assert.doesNotMatch(label(screen()), /gh\.acmsz\.top/)
    await buttons(screen()).find(btn => btn.children === '取消下载').onClick()
    assert.equal(signal.aborted, true)
    checked = true
    signal.throwIfAborted()
  }
  await buttons(screen()).find(btn => btn.children.includes('检查更新')).onClick()
  assert.equal(checked, true, label(screen()))
  assert.deepEqual(calls, ['check', 'ask'])
  assert.doesNotMatch(label(screen()), /正在测速|gh\.acmsz\.top|GitHub 官方|取消下载/)
  assert.equal(ipcRenderer.listenerCount(IPC.updateProgress), 0)
})

test('即使 ZIP 排在前面，确认更新也只下载 EXE，保存成功且安装程序接手后退出', async () => {
  const { check, install, calls, progress } = setup({ assets: [zip, exe] })
  await check()
  assert.equal(await install(), true)
  assert.deepEqual(calls, ['check', 'ask', 'download exe', 'flush', 'handoff', 'quit'])
  assert.deepEqual(progress, [0, 45, 100])
})

test('仅下载 EXE 后确认更新，直接交给安装程序复核，不重复下载', async () => {
  const { check, invoke, install, calls, progress } = setup()
  const info = await check()
  await invoke('updateDownload', info.latestVersion, 'exe')
  assert.equal(await install(), true)
  assert.deepEqual(calls, ['check', 'download exe', 'reveal /mock/package.exe', 'ask', 'flush', 'handoff', 'quit'])
  assert.deepEqual(progress, [0, 45, 100])
})

test('已下载的 EXE 复核失败时不退出，下一次确认更新会重新下载', async () => {
  const { check, invoke, install, calls } = setup()
  const info = await check()
  await invoke('updateDownload', info.latestVersion, 'exe')
  const prepare = services.prepare
  services.prepare = async () => { throw new Error('更新包校验失败') }
  await assert.rejects(install(), /校验失败/)
  assert.deepEqual(calls, ['check', 'download exe', 'reveal /mock/package.exe', 'ask'])
  services.prepare = prepare
  assert.equal(await install(), true)
  assert.deepEqual(calls.slice(4), ['ask', 'download exe', 'flush', 'handoff', 'quit'])
})

for (const kind of ['exe', 'zip']) {
  test((kind === 'exe' ? '手动下载的 EXE 已被移走' : '手动下载的是 ZIP') + '时更新会下载 EXE', async () => {
    const { check, invoke, install, calls } = setup({ assets: [zip, exe] })
    const info = await check()
    await invoke('updateDownload', info.latestVersion, kind)
    if (kind === 'exe') services.files.clear()
    assert.equal(await install(), true)
    assert.deepEqual(calls.slice(3), ['ask', 'download exe', 'flush', 'handoff', 'quit'])
  })
}

test('只有 ZIP 时确认弹窗不会自动下载文件或安装', async () => {
  const { check, install, calls, progress } = setup({ assets: [zip] })
  const info = await check()
  assert.equal(await install(), false)
  assert.deepEqual(calls, ['check', 'ask', info.releaseUrl])
  assert.deepEqual(progress, [])
})

test('只有 ZIP 时设置页不显示立即更新，手动仅下载后定位文件且不退出', async t => {
  t.after(() => { delete globalThis.window })
  const { check, install, invoke, calls } = setup({ assets: [zip] }, 1)
  const download = (version, kind) => invoke('updateDownload', version, kind)
  globalThis.window = { api: { update: { check, install, download } } }
  const findButton = label => buttons(AppVersion({ version: '0.2.1' })).find(btn => btn.children.includes(label))
  await findButton('检查更新').onClick()
  assert.equal(findButton('立即更新'), undefined)
  assert.deepEqual(calls, ['check', 'ask'])
  await findButton('仅下载免安装版').onClick()
  assert.deepEqual(calls, ['check', 'ask', 'download zip', 'reveal /mock/package.zip'])
})

const fallback = {
  assets: [], packageVersion: '0.2.1',
  fallbackInstaller: { kind: 'exe', name: 'TVBox.Desktop-0.2.1-x64.exe', size: 2048 }
}

test('弹窗明确实际安装包版本，确认下载仅交接一次并退出，不打开浏览器', async () => {
  const { check, install, calls } = setup(fallback)
  await check()
  assert.equal(await install(), true)
  assert.deepEqual(calls, ['check', 'ask', 'download exe', 'flush', 'handoff', 'quit'])
})

test('备用安装包弹窗选择稍后时不下载、不打开浏览器、不退出', async () => {
  const { check, install, calls } = setup(fallback, 1)
  await check()
  assert.equal(await install(), false)
  assert.deepEqual(calls, ['check', 'ask'])
})

test('安装包版本不匹配且无可信备用安装包时只允许查看发布页', async () => {
  const { check, install, calls } = setup({ assets: [], packageVersion: '0.2.1' })
  const info = await check()
  assert.equal(await install(), false)
  assert.deepEqual(calls, ['check', 'ask', info.releaseUrl])
})

for (const [step, reason] of [['download', '校验失败'], ['flush', '保存失败']]) {
  test(reason + '时不安装或退出，允许重新检查', async () => {
    const { check, install, calls } = setup()
    services[step] = async () => { throw new Error(reason) }
    await check()
    await assert.rejects(install(), new RegExp(reason))
    await check()
    assert.ok(!calls.includes('handoff') && !calls.includes('quit'))
  })
}

test('阻止未检查、冒用版本、非主窗口或子框架发起更新', async () => {
  const { check, install, event, calls } = setup()
  await assert.rejects(install(), /重新检查/)
  await check()
  await assert.rejects(install('9.9.9'), /重新检查/)
  event.senderFrame = {}
  await assert.rejects(install(), /主窗口/)
  event.sender = { mainFrame: event.senderFrame }
  await assert.rejects(check(), /主窗口/)
  await assert.rejects(install(), /主窗口/)
  assert.deepEqual(calls, ['check'])
})

test('下载中拒绝重复任务，取消后即使下载返回也不交接', async () => {
  const { check, install, invoke, calls, sender } = setup()
  const started = Promise.withResolvers(), done = Promise.withResolvers()
  services.download = async (asset, dir, signal) => { started.resolve(signal); return done.promise }
  await check()
  const pending = install()
  const signal = await started.promise
  await assert.rejects(install(), /正在进行/)
  await assert.rejects(check(), /正在检查或下载/)
  await invoke('updateCancel')
  assert.equal(signal.aborted, true)
  done.resolve('/mock/package.exe')
  assert.equal(await pending, false)
  assert.deepEqual(calls, ['check', 'ask'])
  assert.equal(sender.listenerCount('destroyed'), 0)
  assert.equal(sender.listenerCount('did-navigate'), 0)
})
