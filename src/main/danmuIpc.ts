import { app, type BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import { createDanmuStore } from './services/danmu'

export function registerDanmuIpc(getWindow: () => BrowserWindow | null): void {
  const danmu = createDanmuStore(join(app.getPath('userData'), 'danmu'))
  function danmuOwner({ sender, senderFrame }: IpcMainInvokeEvent): BrowserWindow {
    const mainWindow = getWindow()
    if (!mainWindow || mainWindow.webContents !== sender || sender.mainFrame !== senderFrame) {
      throw new Error('请从主窗口操作弹幕')
    }
    return mainWindow
  }
  ipcMain.handle(IPC.danmuGet, (event, key: string) => {
    danmuOwner(event)
    return danmu.get(key)
  })
  ipcMain.handle(IPC.danmuImportFile, async (event, key: string) => {
    // 仅打开经用户选择的文件，不接收渲染进程传入的路径。
    const result = await dialog.showOpenDialog(danmuOwner(event), {
      title: '导入本集弹幕',
      filters: [{ name: '弹幕文件', extensions: ['xml', 'json'] }],
      properties: ['openFile']
    })
    if (result.canceled || !result.filePaths[0]) return null
    return danmu.importFile(key, result.filePaths[0])
  })
  ipcMain.handle(IPC.danmuClear, (event, key: string) => {
    danmuOwner(event)
    return danmu.clear(key)
  })
}
