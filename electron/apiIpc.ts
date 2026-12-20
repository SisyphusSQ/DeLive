import type { BrowserWindow, IpcMain } from 'electron'
import type {
  CliTranscribeListData,
  CliTranscribeResult,
  CliTranscribeSubmitRequest,
  ReviewExportOptions,
  ReviewExportResult,
  ApiRecordingStatus,
  ApiTagData,
  ApiTopicData,
  SessionDetail,
  SessionSummary,
} from '../shared/electronApi'
import type { TranscribeTaskView } from '../shared/transcribeContract'
import type { CliActionResult, CliSessionAction } from '../shared/cliWriteContract'
import { createPendingRequests } from '../shared/pendingRequests'
import { broadcastSessionEvent } from './apiBroadcast'
import { isTrustedSender } from './ipcSecurity'

interface RegisterApiIpcOptions {
  ipcMain: IpcMain
  getMainWindow: () => BrowserWindow | null
}

let _getMainWindow: () => BrowserWindow | null = () => null
let readyWebContentsId: number | null = null
let attachedWebContentsId: number | null = null

const IPC_TIMEOUT_MS = 5000
const CLI_TRANSCRIBE_SUBMIT_TIMEOUT_MS = 300_000
const CLI_TRANSCRIBE_ACTION_TIMEOUT_MS = 45_000
const CLI_TRANSCRIBE_LIST_TIMEOUT_MS = 15_000
const CLI_SESSION_ACTION_TIMEOUT_MS = 30_000

// Every request carries an id that the renderer echoes back, so concurrent
// API calls of the same kind each receive their own reply.
const pendingRequests = createPendingRequests(IPC_TIMEOUT_MS)

export class LibraryUnavailable extends Error {}
export class RendererRequestTimeout extends Error {}

function attachWindowLifecycleReset(win: BrowserWindow): void {
  const wcId = win.webContents.id
  if (attachedWebContentsId === wcId) return
  attachedWebContentsId = wcId
  const clearIfSame = () => {
    if (readyWebContentsId === wcId) readyWebContentsId = null
  }
  win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) clearIfSame()
  })
  win.webContents.on('render-process-gone', clearIfSame)
  win.webContents.on('destroyed', () => {
    clearIfSame()
    if (attachedWebContentsId === wcId) attachedWebContentsId = null
  })
}

async function requestFromRenderer<T>(
  channel: string,
  responseChannel: string,
  timeoutMs?: number,
  ...args: unknown[]
): Promise<T> {
  const win = _getMainWindow()
  if (!win || win.isDestroyed()) throw new LibraryUnavailable('Meeting library is unavailable')
  if (readyWebContentsId !== win.webContents.id) {
    throw new LibraryUnavailable('Meeting library is still initializing')
  }

  const { id, promise } = pendingRequests.create<T | undefined>(responseChannel, undefined, timeoutMs)
  win.webContents.send(channel, id, ...args)
  const result = await promise
  if (result === undefined) throw new RendererRequestTimeout('Renderer did not respond in time')
  return result
}

export function requestSessions(): Promise<SessionSummary[]> {
  return requestFromRenderer<SessionSummary[]>('api-get-sessions', 'api-respond-sessions')
}

export function requestSessionDetail(sessionId: string): Promise<SessionDetail | null> {
  return requestFromRenderer<SessionDetail | null>('api-get-session-detail', 'api-respond-session-detail', undefined, sessionId)
}

export function requestReviewExport(sessionId: string, options: ReviewExportOptions): Promise<ReviewExportResult> {
  return requestFromRenderer<ReviewExportResult>('api-review-export', 'api-respond-review-export',
    undefined, sessionId, options)
}

export function requestSearchSessions(query: string): Promise<SessionSummary[]> {
  return requestFromRenderer<SessionSummary[]>('api-search-sessions', 'api-respond-search-sessions', undefined, query)
}

export function requestTopics(): Promise<ApiTopicData[]> {
  return requestFromRenderer<ApiTopicData[]>('api-get-topics', 'api-respond-topics')
}

export function requestTags(): Promise<ApiTagData[]> {
  return requestFromRenderer<ApiTagData[]>('api-get-tags', 'api-respond-tags')
}

export function requestRecordingStatus(): Promise<ApiRecordingStatus> {
  return requestFromRenderer<ApiRecordingStatus>('api-get-recording-status', 'api-respond-recording-status')
}

export function requestCliTranscribeSubmit(payload: CliTranscribeSubmitRequest): Promise<CliTranscribeResult<TranscribeTaskView>> {
  return requestFromRenderer<CliTranscribeResult<TranscribeTaskView>>(
    'cli-transcribe-submit',
    'cli-respond-transcribe-submit',
    CLI_TRANSCRIBE_SUBMIT_TIMEOUT_MS,
    payload,
  )
}

export function requestCliTranscribeList(limit?: number): Promise<CliTranscribeResult<CliTranscribeListData>> {
  return requestFromRenderer<CliTranscribeResult<CliTranscribeListData>>(
    'cli-transcribe-list',
    'cli-respond-transcribe-list',
    CLI_TRANSCRIBE_LIST_TIMEOUT_MS,
    limit,
  )
}

export function requestCliTranscribeStatus(taskId: string): Promise<CliTranscribeResult<TranscribeTaskView>> {
  return requestFromRenderer<CliTranscribeResult<TranscribeTaskView>>(
    'cli-transcribe-status',
    'cli-respond-transcribe-status',
    CLI_TRANSCRIBE_ACTION_TIMEOUT_MS,
    taskId,
  )
}

export function requestCliTranscribeRetry(taskId: string): Promise<CliTranscribeResult<TranscribeTaskView>> {
  return requestFromRenderer<CliTranscribeResult<TranscribeTaskView>>(
    'cli-transcribe-retry',
    'cli-respond-transcribe-retry',
    CLI_TRANSCRIBE_ACTION_TIMEOUT_MS,
    taskId,
  )
}

export function requestCliSessionAction<T = unknown>(
  action: CliSessionAction,
  timeoutMs = CLI_SESSION_ACTION_TIMEOUT_MS,
): Promise<CliActionResult<T>> {
  return requestFromRenderer<CliActionResult<T>>(
    'cli-session-action',
    'cli-respond-session-action',
    timeoutMs,
    action,
  )
}

const RESPONSE_CHANNELS = [
  'api-respond-review-export',
  'api-respond-sessions',
  'api-respond-session-detail',
  'api-respond-search-sessions',
  'api-respond-topics',
  'api-respond-tags',
  'api-respond-recording-status',
  'cli-respond-transcribe-submit',
  'cli-respond-transcribe-list',
  'cli-respond-transcribe-status',
  'cli-respond-transcribe-retry',
  'cli-respond-session-action',
]

export function registerApiIpc({ ipcMain, getMainWindow }: RegisterApiIpcOptions): void {
  _getMainWindow = getMainWindow
  readyWebContentsId = null
  attachedWebContentsId = null

  ipcMain.on('api-responder-ready', (event, ready: boolean) => {
    if (!isTrustedSender(event)) return
    const win = _getMainWindow()
    if (!win || win.isDestroyed() || event.sender.id !== win.webContents.id) return
    if (ready) {
      readyWebContentsId = event.sender.id
      attachWindowLifecycleReset(win)
    } else if (readyWebContentsId === event.sender.id) {
      readyWebContentsId = null
    }
  })

  ipcMain.on('api-notify-session-start', (_event, sessionId: string) => {
    broadcastSessionEvent('session-start', sessionId)
  })

  ipcMain.on('api-notify-session-end', (_event, sessionId: string) => {
    broadcastSessionEvent('session-end', sessionId)
  })

  for (const channel of RESPONSE_CHANNELS) {
    ipcMain.on(channel, (event, requestId: number, value: unknown) => {
      if (!isTrustedSender(event)) return
      pendingRequests.resolve(channel, requestId, value)
    })
  }
}
