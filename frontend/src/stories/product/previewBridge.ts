import type { FileTask } from '../../../../shared/fileTranscription'
import { job, manifest, silentBlock } from '../review/fixtures'

const blocked = async () => { throw new Error('设计预览不连接真实服务，也不修改桌面数据') }
const subscribe = () => () => {}

export function installPreviewBridge({
  desktop = false,
  updates = false,
  jobs = [job],
  recording = manifest,
  storageConfigured = true,
  volcConfigured = false,
  allowRetry = false,
}: {
  desktop?: boolean
  updates?: boolean
  jobs?: FileTask[]
  recording?: typeof manifest
  storageConfigured?: boolean
  volcConfigured?: boolean
  allowRetry?: boolean
} = {}) {
  const previous = window.electronAPI
  if (previous?.isElectron) throw new Error('请在独立浏览器 Storybook 中打开设计预览')
  const listeners = new Set<(info: { version: string }) => void>()
  const taskListeners = new Set<(job: FileTask) => void>()
  const secrets = new Map<string, string>()
  if (volcConfigured) secrets.set('provider_secret_volc', 'storybook-example-key')
  let liveJobs = jobs.map(item => structuredClone(item))
  const version = __APP_VERSION__
  window.electronAPI = {
    isElectron: desktop, platform: 'darwin',
    recording: {
      read: async () => recording, readBlock: async () => silentBlock(),
      settings: async () => ({ directory: '合成原音目录', quotaBytes: 8 * 1024 ** 3, bytes: 146 * 1024 ** 2 }),
      list: async () => [recording], configure: blocked, remove: blocked,
    },
    fileTasks: {
      settings: async () => ({ configured: storageConfigured }),
      list: async () => liveJobs.map(item => structuredClone(item)),
      listSummary: async (limit?: number) => {
        const sliced = typeof limit === 'number' && limit > 0 ? liveJobs.slice(0, limit) : liveJobs
        return { tasks: sliced.map(item => structuredClone(item)), total: liveJobs.length }
      },
      get: async (id: string) => {
        const found = liveJobs.find(item => item.id === id || item.taskId === id)
        return found ? structuredClone(found) : null
      },
      findByIdempotencyKey: async (key: string) => liveJobs.find(item => item.idempotencyKey === key) ?? null,
      findPendingReservation: async () => null,
      reserveImport: async (_key: string, _fp: string, sessionId: string) => ({ sessionId }),
      releaseImportReservation: async () => {},
      start: blocked,
      query: async (id: string) => {
        const found = liveJobs.find(item => item.id === id)
        if (!found) throw new Error('文件任务不存在')
        return structuredClone(found)
      },
      retry: async (id: string) => {
        if (!allowRetry) return blocked()
        const idx = liveJobs.findIndex(item => item.id === id)
        if (idx < 0) throw new Error('文件任务不存在')
        const target = liveJobs[idx]
        if (liveJobs.some(other => other.id !== target.id && other.recordingId === target.recordingId && !['completed', 'failed', 'cancelled'].includes(other.status))) {
          throw new Error('该录音已有未结束任务，请查询现有任务，勿重复计费提交')
        }
        const next: FileTask = {
          ...target,
          status: 'queued',
          attempt: (target.attempt ?? 1) + 1,
          error: undefined,
          updatedAt: Date.now(),
        }
        liveJobs = liveJobs.map((item, i) => (i === idx ? next : item))
        taskListeners.forEach(cb => cb(structuredClone(next)))
        return structuredClone(next)
      },
      configure: blocked,
      cleanup: blocked,
      cancel: blocked,
      onChanged: (callback: (job: FileTask) => void) => {
        taskListeners.add(callback)
        return () => taskListeners.delete(callback)
      },
    },
    safeStorageAvailable: async () => true,
    safeStorageGet: async (key: string) => secrets.get(key) ?? null,
    safeStorageSet: async (key: string, value: string) => { secrets.set(key, value); return true },
    safeStorageDelete: async (key: string) => { secrets.delete(key); return true },
    apiNotifyResponderReady: () => {},
    onApiReviewExport: subscribe, onApiGetSessions: subscribe, onApiGetSessionDetail: subscribe, onApiSearchSessions: subscribe,
    onApiGetTopics: subscribe, onApiGetTags: subscribe, onApiGetRecordingStatus: subscribe,
    apiUpdateOpenApiConfig: () => {}, getAppVersion: async () => version, supportsAutoUpdate: updates,
    onCheckingForUpdate: subscribe, onUpdateAvailable: subscribe, onUpdateDownloaded: subscribe,
    onUpdateError: subscribe, onDownloadProgress: subscribe,
    onUpdateNotAvailable: (callback: (info: { version: string }) => void) => {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
    checkForUpdates: async () => {
      listeners.forEach(callback => callback({ version }))
      return { success: true, version }
    },
  } as unknown as typeof window.electronAPI
  return () => { window.electronAPI = previous }
}
