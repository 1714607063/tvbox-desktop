import { create } from 'zustand'
import { RELEASES_URL, type UpdateAsset, type UpdateInfo } from '@shared/update'
import { Icon } from './icons'

interface UpdateState {
  checking: boolean
  installing?: boolean
  info?: UpdateInfo
  progress?: number
  bytesPerSecond?: number
  route?: string
  downloaded?: UpdateAsset['kind']
  error?: string
}

// 切换页面时保留本次检查结果和下载进度。
const useUpdate = create<UpdateState>(() => ({ checking: false }))

function reportProgress(progress: number, bytesPerSecond?: number, route?: string): void {
  useUpdate.setState({ progress, bytesPerSecond, route })
}

function formatSpeed(bytesPerSecond?: number): string {
  if (bytesPerSecond === undefined || !Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return ''
  const kb = bytesPerSecond / 1024
  return kb >= 1024 ? ` · ${(kb / 1024).toFixed(1)} MB/s` : ` · ${kb.toFixed(kb < 10 ? 1 : 0)} KB/s`
}

function showError(err: unknown): void {
  const message = String(err).replace(/^.*?Error invoking remote method '[^']+': /, '').replace(/^\w*Error: /, '')
  let error = '更新失败，请稍后重试'
  if (/fetch failed|terminated|network/i.test(message)) error = '无法连接 GitHub，请检查网络后重试'
  else if (message.includes('ENOSPC')) error = '下载目录空间不足'
  else if (/EACCES|EPERM|ENOENT/.test(message)) error = '无法写入下载目录，请检查目录和权限'
  else if (/[\u4e00-\u9fff]/.test(message)) error = message
  useUpdate.setState({ error })
}

async function check(): Promise<void> {
  const state = useUpdate.getState()
  if (state.checking || state.installing || state.progress !== undefined) return
  useUpdate.setState({ checking: true, info: undefined, downloaded: undefined, error: undefined })
  try {
    if (!window.api.update) throw new Error('请重启应用后再检查更新')
    const info = await window.api.update.check()
    useUpdate.setState({ info, checking: false })
    if (info.available) await install(info.latestVersion)
  } catch (err) {
    showError(err)
  } finally {
    useUpdate.setState({ checking: false })
  }
}

async function install(version: string): Promise<void> {
  if (useUpdate.getState().installing) return
  useUpdate.setState({ installing: true, error: undefined, bytesPerSecond: undefined, route: undefined })
  try {
    const started = await window.api.update.install(version, reportProgress)
    if (started) return // 主进程已将更新交给安装程序，正在退出
  } catch (err) {
    if (useUpdate.getState().downloaded === 'exe') useUpdate.setState({ downloaded: undefined })
    showError(err)
  }
  useUpdate.setState({ installing: false, progress: undefined, bytesPerSecond: undefined, route: undefined })
}

async function download(version: string, kind: UpdateAsset['kind']): Promise<void> {
  useUpdate.setState({ progress: 0, error: undefined, bytesPerSecond: undefined, route: '测速中' })
  try {
    const done = await window.api.update.download(version, kind, reportProgress)
    if (done) useUpdate.setState({ downloaded: kind })
  } catch (err) {
    showError(err)
  } finally {
    useUpdate.setState({ progress: undefined, bytesPerSecond: undefined, route: undefined })
  }
}

export function AppVersion({ version }: { version?: string }): JSX.Element {
  const { checking, info, progress, bytesPerSecond, route, downloaded, error, installing } = useUpdate()
  const downloading = progress !== undefined
  const hasInstaller = info?.assets.some(asset => asset.kind === 'exe')
  const releaseUrl = info?.releaseUrl ?? `${RELEASES_URL}/latest`

  return (
    <div className="kv app-version">
      <div className="kv-key">版本</div>
      <div className="kv-value vstack">
        <div className="hstack update-actions" aria-live="polite">
          <span className="mono">v{version ?? '—'}</span>
          <button className="btn btn-sm" disabled={checking || downloading || installing} onClick={check}>
            {checking ? <span className="spin" /> : <Icon name="refresh" size={13} />}
            {checking ? '正在检查…' : '检查更新'}
          </button>
          {info && !info.available && (
            <span className="text-2 fs-12">
              {info.latestVersion === info.currentVersion ? '已是最新版本' : `暂无新版，最新公开版为 v${info.latestVersion}`}
            </span>
          )}
          {info?.available && (
            <>
              <span className="tag tag-success">发现新版 v{info.latestVersion}</span>
              {installing && (progress === undefined || progress === 100) ? (
                <span className="fs-12">{progress === 100 ? '正在校验安装包并准备安装…' : '等待确认…'}</span>
              ) : downloading ? (
                <>
                  <span className="fs-12">
                    {route === '测速中' ? '正在测速…' : <>正在下载 {progress}%{formatSpeed(bytesPerSecond)}{route === 'GitHub 官方' && ' · GitHub 官方'}</>}
                  </span>
                  <button className="btn btn-sm" onClick={() => window.api.update.cancel().catch(showError)}>取消下载</button>
                </>
              ) : hasInstaller ? (
                <button className="btn btn-sm btn-primary" onClick={() => void install(info.latestVersion)}>
                  <Icon name="download" size={13} />立即更新
                </button>
              ) : (
                <span className="fs-12 text-2">
                  {info.packageVersion ? `发布包为 v${info.packageVersion}，版本不匹配，暂不能更新` : '暂无可校验的新版 EXE 安装包'}
                </span>
              )}
              {!installing && !downloading && (downloaded ? (
                <>
                  <span className="fs-12">已下载并通过校验</span>
                  <button className="btn btn-sm" onClick={() => window.api.update.reveal().catch(showError)}>
                    <Icon name="folder" size={13} />查看文件
                  </button>
                </>
              ) : info.assets.map((asset) => (
                <button key={asset.kind} className="btn btn-sm" onClick={() => download(info.latestVersion, asset.kind)}>
                  {asset.kind === 'exe' ? '仅下载安装包' : '仅下载免安装版'}
                </button>
              )))}
            </>
          )}
          {(info?.available || error) && (
            <button className="btn btn-sm btn-ghost" onClick={() => window.api.openExternal(releaseUrl).catch(showError)}>
              查看发布页 <Icon name="external" size={13} />
            </button>
          )}
        </div>
        {error && <div role="alert" className="fs-12" style={{ color: 'var(--danger)' }}>{error}</div>}
        {info?.available && !!info.assets.length && (
          <div className="hstack update-actions fs-12 text-2">
            <span>
              {downloaded === 'exe' ? '点击「立即更新」即可校验并运行已下载的 EXE 安装包。'
                : downloaded === 'zip' ? '手动解压前请退出应用并备份 data 目录。'
                : hasInstaller ? '确认更新后将下载并校验 EXE 安装包，安装时应用会退出。' : '免安装版 ZIP 仅供手动下载和解压。'}
            </span>
            <button className="btn btn-sm btn-ghost" onClick={() => window.api.update.openData().catch(showError)}>
              <Icon name="folder" size={13} />打开数据目录
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
