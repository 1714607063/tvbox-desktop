import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@shared/ipc'
import type { DanmuOnlineTrack, DanmuQuery, DanmuSearchResult } from '@shared/danmu'
import type { UpdateAsset, UpdateInfo } from '@shared/update'
import type {
  AiFrame,
  AiSummaryInput,
  AiSummaryResult,
  AppInfo,
  AppSettings,
  CategoryBucket,
  CategoryPage,
  ConfigSource,
  SourcePresetInfo,
  FavoriteItem,
  HistoryItem,
  HomeSection,
  LibrarySnapshot,
  LiveResult,
  LiveResolved,
  LiveHealth,
  PlayerInfo,
  ParseInfo,
  ParseResult,
  ParseTestResult,
  SearchOptions,
  SearchProgress,
  SearchResponse,
  Site,
  TestResult,
  VodDetail
} from '@shared/types'

// 分类目录、多个标签和后台预取可以并发。每次调用只接收自己的中间结果。
const categoryListeners = new Map<string, (value: unknown) => void>()
ipcRenderer.on(IPC.categoryProgress, (_event, id: string, value: unknown) => {
  categoryListeners.get(id)?.(value)
})

async function requestCategory<T>(
  channel: typeof IPC.categoryList | typeof IPC.categoryBrowse,
  args: unknown[],
  onProgress?: (partial: T) => void
): Promise<T> {
  if (!onProgress) return ipcRenderer.invoke(channel, ...args)
  const id = crypto.randomUUID()
  categoryListeners.set(id, (value) => onProgress(value as T))
  try {
    return await ipcRenderer.invoke(channel, ...args, id)
  } finally {
    categoryListeners.delete(id)
  }
}

type UpdateProgress = (percent: number, bytesPerSecond?: number, route?: string) => void

async function withUpdateProgress(onProgress: UpdateProgress, run: () => Promise<boolean>): Promise<boolean> {
  const listener = (_e: Electron.IpcRendererEvent, percent: number, bytesPerSecond?: number, route?: string): void =>
    onProgress(percent, bytesPerSecond, route)
  ipcRenderer.on(IPC.updateProgress, listener)
  try {
    return await run()
  } finally {
    ipcRenderer.removeListener(IPC.updateProgress, listener)
  }
}

const api = {
  info: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.appInfo),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.openExternal, url),

  update: {
    check: (): Promise<UpdateInfo> => ipcRenderer.invoke(IPC.updateCheck),
    install: (version: string, onProgress: UpdateProgress) =>
      withUpdateProgress(onProgress, () => ipcRenderer.invoke(IPC.updateInstall, version)),
    download: (
      version: string, kind: UpdateAsset['kind'], onProgress: UpdateProgress
    ) => withUpdateProgress(onProgress, () => ipcRenderer.invoke(IPC.updateDownload, version, kind)),
    cancel: (): Promise<void> => ipcRenderer.invoke(IPC.updateCancel),
    reveal: (): Promise<void> => ipcRenderer.invoke(IPC.updateReveal),
    openData: (): Promise<void> => ipcRenderer.invoke(IPC.updateOpenData)
  },

  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke(IPC.settingsSet, patch)
  },

  sources: {
    list: (): Promise<ConfigSource[]> => ipcRenderer.invoke(IPC.sourcesList),
    add: (input: { name?: string; url: string; kind?: 'url' | 'file' }): Promise<ConfigSource> =>
      ipcRenderer.invoke(IPC.sourcesAdd, input),
    update: (
      id: string,
      patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled' | 'allowJs' | 't4Endpoints'>>
    ): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesUpdate, id, patch),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.sourcesRemove, id),
    sync: (id: string): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesSync, id),
    syncAll: (): Promise<ConfigSource[]> => ipcRenderer.invoke(IPC.sourcesSyncAll),
    pickFile: (): Promise<string | null> => ipcRenderer.invoke(IPC.sourcesPickFile),
    presets: (): Promise<SourcePresetInfo[]> => ipcRenderer.invoke(IPC.sourcesPresets),
    addPreset: (id: string): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesAddPreset, id)
  },

  sites: {
    list: (): Promise<Site[]> => ipcRenderer.invoke(IPC.sitesList),
    setEnabled: (key: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.sitesSetEnabled, key, enabled),
    setAllEnabled: (keys: string[], enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.sitesSetAllEnabled, keys, enabled),
    test: (key: string): Promise<TestResult> => ipcRenderer.invoke(IPC.sitesTest, key)
  },

  search: {
    run: (wd: string, options?: SearchOptions): Promise<SearchResponse> =>
      ipcRenderer.invoke(IPC.searchRun, wd, options),
    cancel: (playerRequestId?: string): Promise<void> => ipcRenderer.invoke(IPC.searchCancel, playerRequestId),
    /** 订阅进度事件，返回取消订阅的函数 */
    onProgress: (cb: (progress: SearchProgress) => void, playerRequestId?: string): (() => void) => {
      const listener = (_e: unknown, progress: SearchProgress): void => {
        if (progress.playerRequestId === playerRequestId) cb(progress)
      }
      ipcRenderer.on(IPC.searchProgress, listener)
      return () => {
        ipcRenderer.removeListener(IPC.searchProgress, listener)
      }
    }
  },

  detail: {
    get: (siteKey: string, vodId: string): Promise<VodDetail> =>
      ipcRenderer.invoke(IPC.detailGet, siteKey, vodId)
  },

  category: {
    list: (onProgress?: (partial: CategoryBucket[]) => void): Promise<CategoryBucket[]> =>
      requestCategory(IPC.categoryList, [], onProgress),
    browse: (bucket: string, sub = '', page = 1, onProgress?: (partial: CategoryPage) => void): Promise<CategoryPage> =>
      requestCategory(IPC.categoryBrowse, [bucket, sub, page], onProgress)
  },

  home: {
    /** 首页内容位。force=true 时忽略 10 分钟缓存重新拉 */
    sections: (force = false): Promise<HomeSection[]> =>
      ipcRenderer.invoke(IPC.homeSections, force)
  },

  live: {
    load: (force = false): Promise<LiveResult> => ipcRenderer.invoke(IPC.liveLoad, force),
    resolve: (url: string): Promise<LiveResolved> => ipcRenderer.invoke(IPC.liveResolve, url),
    health: (): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveHealth),
    probe: (
      urls: string[],
      options?: { timeout?: number; force?: boolean }
    ): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveProbe, urls, options),
    clearHealth: (): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveClearHealth)
  },

  library: {
    get: (): Promise<LibrarySnapshot> => ipcRenderer.invoke(IPC.libraryGet),
    toggleFavorite: (input: Omit<FavoriteItem, 'addedAt'>): Promise<{ favorited: boolean }> =>
      ipcRenderer.invoke(IPC.libraryToggleFavorite, input),
    removeFavorite: (key: string): Promise<void> =>
      ipcRenderer.invoke(IPC.libraryRemoveFavorite, key),
    clearFavorites: (): Promise<void> => ipcRenderer.invoke(IPC.libraryClearFavorites),
    record: (input: Omit<HistoryItem, 'updatedAt'>): Promise<void> =>
      ipcRenderer.invoke(IPC.libraryRecord, input),
    /** key 是归一化片名（HistoryGroup.key），会删掉这部片在所有源上的记录 */
    removeHistory: (key: string): Promise<void> => ipcRenderer.invoke(IPC.libraryRemoveHistory, key),
    clearHistory: (): Promise<void> => ipcRenderer.invoke(IPC.libraryClearHistory)
  },

  player: {
    detect: (): Promise<PlayerInfo[]> => ipcRenderer.invoke(IPC.playerDetect),
    open: (url: string, title: string): Promise<{ player: string; args: string[] }> =>
      ipcRenderer.invoke(IPC.playerOpen, url, title)
  },

  danmu: {
    search: (id: string, query: DanmuQuery): Promise<DanmuSearchResult> =>
      ipcRenderer.invoke(IPC.danmuSearch, id, query),
    load: (id: string, choices: string[], merge: boolean): Promise<DanmuOnlineTrack> =>
      ipcRenderer.invoke(IPC.danmuLoad, id, choices, merge),
    cancel: (id: string): Promise<void> => ipcRenderer.invoke(IPC.danmuCancel, id)
  },

  parse: {
    list: (): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseList),
    /** 网页型地址走解析换直链；直链会原样返回（direct=true） */
    resolve: (url: string, options?: { siteKey?: string; flag?: string; prefer?: string }): Promise<ParseResult> =>
      ipcRenderer.invoke(IPC.parseResolve, url, options ?? {}),
    test: (url: string, target?: string): Promise<ParseTestResult> =>
      ipcRenderer.invoke(IPC.parseTest, url, target),
    add: (input: {
      name?: string
      type?: number
      url: string
      flags?: string[]
    }): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseAdd, input),
    remove: (url: string): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseRemove, url),
    resetStats: (): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseResetStats)
  },

  ai: {
    summarize: (input: AiSummaryInput): Promise<AiSummaryResult> =>
      ipcRenderer.invoke(IPC.aiSummary, input),
    /** frames 是渲染进程从 <video> 抽的帧，走 IPC 传给主进程拼成多模态请求 */
    summarizeVisual: (input: AiSummaryInput, frames: AiFrame[]): Promise<AiSummaryResult> =>
      ipcRenderer.invoke(IPC.aiSummaryVisual, input, frames)
  }
}

export type DesktopApi = typeof api

contextBridge.exposeInMainWorld('api', api)
