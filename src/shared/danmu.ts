export interface DanmuItem {
  /** 视频时间，单位为秒 */
  time: number
  text: string
  color: string
  /** 滚动、顶部、底部 */
  mode: 0 | 1 | 2
}

export const DANMU_PLATFORMS = {
  qq: '腾讯视频',
  iqiyi: '爱奇艺',
  mgtv: '芒果 TV',
  bilibili: '哔哩哔哩',
  youku: '优酷',
  dandan: '弹弹play'
} as const

export type DanmuPlatform = keyof typeof DANMU_PLATFORMS

export interface DanmuQuery {
  title: string
  episode: string
  year?: string
}

/** 仅主进程使用播放页地址。界面选择的是一次搜索返回的候选编号。 */
export interface DanmuCandidate extends DanmuQuery {
  platform: DanmuPlatform
  url: string
}

export interface DanmuChoice extends DanmuQuery {
  id: string
  platform: DanmuPlatform
}

export interface DanmuSearchResult {
  choices: DanmuChoice[]
  recommended: string[]
  warnings: string[]
}

export interface DanmuOnlineTrack {
  items: DanmuItem[]
  loaded: string[]
  warnings: string[]
}
