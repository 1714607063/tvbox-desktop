import { app, dialog, ipcMain, session, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { existsSync } from 'node:fs'
import { IPC } from '@shared/ipc'
import type { UpdateAsset, UpdateInfo } from '@shared/update'
import { checkUpdate, downloadUpdate } from './services/update'
import { planInstall, prepareInstall } from './services/updateInstaller'
import { flushForUpdate } from './services/store'

export function registerUpdateIpc(mainWindow: () => BrowserWindow | null): void {
  let checked: UpdateInfo | undefined
  let checking = false
  let active: AbortController | undefined
  let downloaded: { asset: UpdateAsset, file: string } | undefined
  let quitting = false

  function owner({ sender, senderFrame }: IpcMainInvokeEvent): BrowserWindow {
    const win = mainWindow()
    if (!win || win.webContents !== sender || sender.mainFrame !== senderFrame) {
      throw new Error('请从主窗口检查更新')
    }
    return win
  }

  app.on('before-quit', (event) => {
    if (!active) return
    event.preventDefault()
    quitting = true
    active.abort()
  })

  ipcMain.handle(IPC.updateCheck, async (event) => {
    owner(event)
    if (active || checking || quitting) throw new Error('正在检查或下载更新')
    checking = true
    checked = undefined
    downloaded = undefined
    try {
      checked = await checkUpdate(app.getVersion())
      return checked
    } finally {
      checking = false
    }
  })

  // 下载地址、包类型、校验值和安装目标均由主进程确定。渲染进程不能传入待执行的路径。
  async function run(event: IpcMainInvokeEvent, version: string, action: 'install' | 'download', kind?: UpdateAsset['kind']) {
    const win = owner(event)
    const info = checked
    if (active || checking || quitting) throw new Error('已有更新任务正在进行')
    if (!info?.available || info.latestVersion !== version) throw new Error('请重新检查更新')
    const controller = new AbortController()
    active = controller
    const { sender } = event
    const cancel = (): void => controller.abort()
    sender.once('destroyed', cancel)
    sender.once('did-navigate', cancel)
    const progress = (percent: number, bytesPerSecond?: number, route?: string): void => {
      if (!sender.isDestroyed()) sender.send(IPC.updateProgress, percent, bytesPerSecond, route)
    }
    try {
      const plan = action === 'install' ? planInstall(info, app.isPackaged, app.getPath('exe')) : undefined
      // 只复用本次检查中由主进程下载的同一附件。交接时仍会核对摘要、产品和版本。
      const existing = plan && downloaded?.asset === plan.asset && existsSync(downloaded.file)
        ? downloaded.file : undefined
      if (action === 'install') {
        const alternate = plan && plan.asset === info.fallbackInstaller
        let detail: string
        if (plan) {
          const label = alternate
            ? `实际下载 v${plan.version} EXE 安装包${plan.version === info.currentVersion ? '（与当前版本相同）' : ''}，无法升级到 v${version}。`
            : existing ? `当前版本 v${info.currentVersion}，将重新校验并使用已下载的 EXE 安装包。`
              : `当前版本 v${info.currentVersion}，需下载 ${Math.ceil(plan.asset.size / 1024 / 1024)} MB 的 EXE 安装包。`
          detail = `${label}\n${plan.description}`
        } else {
          detail = info.packageVersion
            ? `发布页上的安装包仍为 v${info.packageVersion}，与新版不匹配。请等待发布者上传对应的更新包。`
            : '发布页暂无与当前系统和新版匹配、可校验的 EXE 安装包。请稍后重新检查。'
        }
        const answer = await dialog.showMessageBox(win, {
          type: 'info', title: 'TVBox Desktop 更新',
          message: `发现新版本 v${version}${plan && !alternate ? '，是否立即更新？' : ''}`,
          detail, buttons: [alternate ? '下载' : plan ? '立即更新' : '查看发布页', '稍后再说'],
          defaultId: 0, cancelId: 1, noLink: true
        })
        if (answer.response !== 0 || controller.signal.aborted) return false
        if (!plan) {
          await shell.openExternal(info.releaseUrl)
          return false
        }
      }
      const asset = plan?.asset ?? info.assets.find((a) => a.kind === kind)
      if (!asset) throw new Error('请重新检查更新')
      if (!existing) progress(0, undefined, '测速中')
      // 使用独立的内存会话走 Chromium 系统代理，避免复用播放页的请求头和 Cookie。
      const file = existing ?? await downloadUpdate(asset, app.getPath('downloads'), controller.signal, progress,
        (url, options) => session.fromPartition('update-proxies', { cache: false }).fetch(url.href, options))
      controller.signal.throwIfAborted()
      if (!plan) {
        downloaded = { asset, file }
        shell.showItemInFolder(file)
        return true
      }
      if (existing) downloaded = undefined
      progress(100)
      await prepareInstall(plan, file, controller.signal, flushForUpdate)
      // 只有更新进程准备成功后才退出。先解除 active，避免 before-quit 把本次安装当成取消。
      quitting = true
      return true
    } catch (err) {
      if (controller.signal.aborted) return false
      throw err
    } finally {
      sender.removeListener('destroyed', cancel)
      sender.removeListener('did-navigate', cancel)
      active = undefined
      if (quitting) app.quit()
    }
  }

  ipcMain.handle(IPC.updateInstall, (event, version: string) => run(event, version, 'install'))
  ipcMain.handle(IPC.updateDownload, (event, version: string, kind: UpdateAsset['kind']) =>
    run(event, version, 'download', kind))
  ipcMain.handle(IPC.updateCancel, (event) => {
    owner(event)
    active?.abort()
  })
  ipcMain.handle(IPC.updateReveal, (event) => {
    owner(event)
    if (!downloaded || !existsSync(downloaded.file)) throw new Error('未找到已下载的更新包')
    shell.showItemInFolder(downloaded.file)
  })
  ipcMain.handle(IPC.updateOpenData, async (event) => {
    owner(event)
    if (await shell.openPath(app.getPath('userData'))) throw new Error('无法打开数据目录')
  })
}
