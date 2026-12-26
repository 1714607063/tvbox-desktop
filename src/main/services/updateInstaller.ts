import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { basename, dirname, join } from 'node:path'
import type { UpdateAsset, UpdateInfo } from '@shared/update'
import worker from './applyUpdate.ps1?raw'

export interface InstallPlan {
  asset: UpdateAsset
  mode: 'nsis' | 'setup'
  directory: string
  version: string
  description: string
}

export function planInstall(info: UpdateInfo, packaged: boolean, exe: string): InstallPlan | undefined {
  if (!info.available || process.platform !== 'win32' || process.arch !== 'x64') return
  const fallback = !info.assets.length && info.packageVersion && info.fallbackInstaller?.kind === 'exe'
    ? info.fallbackInstaller : undefined
  const installer = info.assets.find(a => a.kind === 'exe') ?? fallback
  if (!installer) return
  const directory = dirname(exe)
  const inPlace = packaged && basename(exe).toLowerCase() === 'tvbox desktop.exe'
  const version = fallback && info.packageVersion ? info.packageVersion : info.latestVersion
  if (inPlace && existsSync(join(directory, 'Uninstall TVBox Desktop.exe'))) {
    return { mode: 'nsis', directory, version, asset: installer,
      description: '校验通过后将退出应用，在原目录运行安装程序并重新启动。你的 data 目录将保留。' }
  }
  // 免安装版和源码目录没有卸载程序，交给安装向导选择安装位置。
  return { mode: 'setup', directory, version, asset: installer,
    description: '校验通过后，应用将退出并打开安装向导，请选择独立目录安装。' }
}

/** 固定的 Windows 更新脚本从构建产物加载。路径经环境变量传入，绝不拼进命令。 */
export async function prepareInstall(
  plan: InstallPlan, file: string, signal: AbortSignal, flush: () => Promise<void>
): Promise<void> {
  signal.throwIfAborted()
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const channel = await mkdtemp(join(tmpdir(), 'TVBox-Update-'))
  // PowerShell 在 Windows 的 DETACHED_PROCESS 下无法执行命令。让它自己启动独立的
  // 隐藏窗口并通过本次更新的私有文件夹交接，保证 Electron 退出后还能替换文件。
  const launch = [
    "$ErrorActionPreference = 'Stop'",
    "$script = @'", worker, "'@",
    String.raw`$arguments = '-NoLogo -NoProfile -NonInteractive -Command "' + $script.Replace('"', '\"') + '"'`,
    String.raw`$helper = Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList $arguments -WindowStyle Hidden -PassThru`,
    '$helper.WaitForExit()'
  ].join('\n')
  try {
    const child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', launch], {
      cwd: dirname(file), windowsHide: true, stdio: 'ignore',
      env: { ...process.env, PSModulePath: join(dirname(shell), 'Modules'), TVBOX_CHANNEL: channel,
        TVBOX_PARENT: String(process.pid), TVBOX_PACKAGE: file, TVBOX_ROOT: plan.directory,
        TVBOX_MODE: plan.mode, TVBOX_SHA256: plan.asset.sha256, TVBOX_VERSION: plan.version }
    })
    let failed = false
    child.once('error', () => { failed = true })
    child.once('exit', () => { failed = true })
    child.unref()
    const wait = async (name: string): Promise<void> => {
      const deadline = Date.now() + 120_000
      while (!existsSync(join(channel, name))) {
        signal.throwIfAborted()
        if (failed) {
          const reason = await readFile(join(channel, 'error'), 'utf8').catch(() => '')
          throw new Error(reason || '无法启动更新程序，请检查目录权限或尝试手动安装')
        }
        if (Date.now() > deadline) throw new Error('准备更新超时，请重试')
        await delay(100)
      }
    }
    await wait('ready')
    signal.throwIfAborted()
    await flush()
    signal.throwIfAborted()
    await writeFile(join(channel, 'apply'), '', { flag: 'wx' })
    await wait('waiting')
  } finally {
    // 此处只清理本次由 mkdtemp 创建的通信文件夹，绝不删除下载包或数据目录。
    await rm(channel, { recursive: true, force: true }).catch(() => {})
  }
}
