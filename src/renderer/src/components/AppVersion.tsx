import { create } from 'zustand'
import { RELEASES_URL, type UpdateAsset, type UpdateInfo } from '@shared/update'
import { Icon } from './icons'

interface UpdateState {
  checking: boolean
  info?: UpdateInfo
  progress?: number
  downloaded?: UpdateAsset['kind']
  error?: string
}

// 切换页面时保留本次检查结果和下载进度。
const useUpdate = create<UpdateState>(() => ({ checking: false }))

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
  useUpdate.setState({ checking: true, info: undefined, downloaded: undefined, error: undefined })
  try {
    if (!window.api.update) throw new Error('请重启应用后再检查更新')
    useUpdate.setState({ info: await window.api.update.check() })
  } catch (err) {
    showError(err)
  } finally {
    useUpdate.setState({ checking: false })
  }
}

async function download(version: string, kind: UpdateAsset['kind']): Promise<void> {
  useUpdate.setState({ progress: 0, error: undefined })
  try {
    const done = await window.api.update.download(version, kind, (progress) => useUpdate.setState({ progress }))
    if (done) useUpdate.setState({ downloaded: kind })
  } catch (err) {
    showError(err)
  } finally {
    useUpdate.setState({ progress: undefined })
  }
}

export function AppVersion({ version }: { version?: string }): JSX.Element {
  const { checking, info, progress, downloaded, error } = useUpdate()
  const downloading = progress !== undefined
  const releaseUrl = info?.releaseUrl ?? `${RELEASES_URL}/latest`

  return (
    <div className="kv app-version">
      <div className="kv-key">版本</div>
      <div className="kv-value vstack">
        <div className="hstack update-actions" aria-live="polite">
          <span className="mono">v{version ?? '—'}</span>
          <button className="btn btn-sm" disabled={checking || downloading} onClick={check}>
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
              {downloading ? (
                <>
                  <span className="fs-12">正在下载 {progress}%</span>
                  <button className="btn btn-sm" onClick={() => window.api.update.cancel().catch(showError)}>取消下载</button>
                </>
              ) : downloaded ? (
                <>
                  <span className="fs-12">已下载并通过校验</span>
                  <button className="btn btn-sm" onClick={() => window.api.update.reveal().catch(showError)}>
                    <Icon name="folder" size={13} />查看文件
                  </button>
                </>
              ) : info.assets.map((asset) => (
                <button key={asset.kind} className="btn btn-sm btn-primary" onClick={() => download(info.latestVersion, asset.kind)}>
                  <Icon name="download" size={13} />
                  {asset.kind === 'exe' ? '下载安装包' : '下载免安装版'} · {Math.ceil(asset.size / 1024 / 1024)} MB
                </button>
              ))}
            </>
          )}
          {(info?.available || error) && (
            <button className="btn btn-sm btn-ghost" onClick={() => window.api.openExternal(releaseUrl).catch(showError)}>
              {info?.available && !info.assets.length ? '前往发布页下载' : '查看发布页'} <Icon name="external" size={13} />
            </button>
          )}
        </div>
        {error && <div role="alert" className="fs-12" style={{ color: 'var(--danger)' }}>{error}</div>}
        {info?.available && (
          <div className="hstack update-actions fs-12 text-2">
            <span>
              更新前请退出应用，备份 data 目录。{downloaded === 'exe' ? '备份后再运行安装包。' : '免安装版请解压到新目录。'}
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
