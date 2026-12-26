export const RELEASE_REPO = '1714607063/tvbox-desktop'
export const RELEASES_URL = `https://github.com/${RELEASE_REPO}/releases`

export interface UpdateAsset {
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
}
