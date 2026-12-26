export const RELEASE_REPO = '1714607063/tvbox-desktop'
export const RELEASES_URL = `https://github.com/${RELEASE_REPO}/releases`

export interface UpdateAsset {
  /** GitHub 返回的附件编号，供主站连接较慢时通过同一仓库的 API 获取。 */
  id?: number
  kind: 'exe' | 'zip'
  name: string
  size: number
  url: string
  sha256: string
}

export interface UpdateInfo {
  currentVersion: string
  latestVersion: string
  available: boolean
  releaseUrl: string
  assets: UpdateAsset[]
  /** 只有发布标题比所附 Windows 包更新时才显示，避免把旧安装包当作新版。 */
  packageVersion?: string
  /** 与发布标题不同的可校验 EXE，单独展示实际版本，仅在用户明确点击下载后运行。 */
  fallbackInstaller?: UpdateAsset
}
