import { app, type BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import type { DanmuQuery } from '@shared/danmu'
import { createDanmuOnline } from './services/danmuOnline'
import { getSettings } from './services/settings'

export function registerDanmuIpc(getWindow: () => BrowserWindow | null): void {
  const online = createDanmuOnline(join(app.getPath('userData'), 'danmu', 'cache'))
  let pending = ''
  let owner: BrowserWindow | null = null
  function danmuOwner({ sender, senderFrame }: IpcMainInvokeEvent): BrowserWindow {
    const mainWindow = getWindow()
    if (!mainWindow || mainWindow.webContents !== sender || sender.mainFrame !== senderFrame) {
      throw new Error('请从主窗口操作弹幕')
    }
    return mainWindow
  }
  ipcMain.handle(IPC.danmuSearch, async (event, id: string, query: DanmuQuery) => {
    const win = danmuOwner(event)
    if (owner !== win) {
      owner = win
      win.once('closed', () => {
        if (owner === win) {
          online.cancel()
          owner = null
          pending = ''
        }
      })
    }
    pending = id
    const settings = await getSettings()
    if (pending !== id) return { choices: [], recommended: [], warnings: [] }
    return online.search(id, query, settings.danmuApi ?? '')
  })
  ipcMain.handle(IPC.danmuLoad, (event, id: string, ids: string[], merge: boolean) => {
    danmuOwner(event)
    pending = ''
    return online.load(id, ids, merge === true)
  })
  ipcMain.handle(IPC.danmuCancel, (event, id: string) => {
    danmuOwner(event)
    if (pending === id) pending = ''
    online.cancel(id)
  })
}
