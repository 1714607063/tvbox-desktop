export interface DanmuItem {
  /** 视频时间，单位为秒 */
  time: number
  text: string
  color: string
  /** 滚动、顶部、底部 */
  mode: 0 | 1 | 2
}

export interface DanmuTrack {
  imported: DanmuItem[]
  /** 损坏的导入副本会保留到用户清除或重新导入。 */
  damaged?: boolean
  /** 只显示文件名，不保存导入文件的完整路径 */
  fileName?: string
}
