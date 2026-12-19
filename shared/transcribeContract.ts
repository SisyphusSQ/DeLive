import type { FileTask, FileTaskStatus } from './fileTranscription'

export const ACCEPTED_AUDIO_EXTENSIONS = [
  '.mp3', '.wav', '.m4a', '.flac', '.ogg', '.webm', '.opus',
  '.mp4', '.mpeg', '.mpga', '.aac', '.wma',
] as const

export type FileTaskSource = 'home' | 'file' | 'cli' | 'recording'

export type TranscribeStage =
  | 'preparing'
  | 'uploading'
  | 'submitting'
  | 'submission-unknown'
  | 'queued'
  | 'processing'
  | 'saving'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type TranscribeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_FILE'
  | 'FILE_UNREADABLE'
  | 'UNSUPPORTED_FORMAT'
  | 'FILE_TOO_LARGE'
  | 'DURATION_EXCEEDED'
  | 'APP_NOT_RUNNING'
  | 'LIBRARY_UNAVAILABLE'
  | 'MISSING_VOLC_CREDENTIALS'
  | 'MISSING_STORAGE_CONFIG'
  | 'TASK_NOT_FOUND'
  | 'TASK_IN_PROGRESS'
  | 'TASK_ALREADY_COMPLETED'
  | 'TASK_NOT_RETRYABLE'
  | 'SUBMISSION_UNKNOWN'
  | 'UPLOAD_FAILED'
  | 'SERVICE_REJECTED'
  | 'SESSION_PERSIST_FAILED'
  | 'SAVE_PENDING'
  | 'INTERNAL_ERROR'

export interface TranscribeErrorDetail {
  code: TranscribeErrorCode
  message: string
  remediation: string
  retryable: boolean
  httpStatus: number
}

export interface TranscribeTaskView {
  taskId: string
  providerTaskId: string
  sessionId: string
  recordingId: string
  source: FileTaskSource
  fileName: string
  provider: 'volc'
  stage: TranscribeStage
  status: FileTaskStatus
  saved: boolean
  sessionDeleted: boolean
  attempt: number
  durationMs: number
  sizeBytes: number
  uploadedBytes: number
  cleanup: FileTask['cleanup']
  cleanupError?: string
  retryable: boolean
  errorCode?: string
  errorMessage?: string
  remediation?: string
  createdAt: number
  updatedAt: number
  versionId?: string
  adoptedVersionId?: string
}

export class TranscribeError extends Error {
  readonly code: TranscribeErrorCode
  readonly remediation: string
  readonly retryable: boolean
  readonly httpStatus: number

  constructor(code: TranscribeErrorCode, message: string, options?: { remediation?: string; retryable?: boolean; httpStatus?: number }) {
    super(message)
    this.name = 'TranscribeError'
    this.code = code
    this.remediation = options?.remediation ?? defaultRemediation(code)
    this.retryable = options?.retryable ?? false
    this.httpStatus = options?.httpStatus ?? defaultHttpStatus(code)
  }

  toDetail(): TranscribeErrorDetail {
    return {
      code: this.code,
      message: this.message,
      remediation: this.remediation,
      retryable: this.retryable,
      httpStatus: this.httpStatus,
    }
  }
}

export type StructuredIpcResult<T> =
  | { __deliveOk: true; value: T }
  | { __deliveOk: false; error: TranscribeErrorDetail }

export async function wrapStructuredIpc<T>(fn: () => T | Promise<T>): Promise<StructuredIpcResult<T>> {
  try {
    return { __deliveOk: true, value: await fn() }
  } catch (error) {
    return { __deliveOk: false, error: classifyThrownError(error) }
  }
}

export function defaultHttpStatus(code: TranscribeErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
    case 'INVALID_FILE':
    case 'FILE_UNREADABLE':
    case 'UNSUPPORTED_FORMAT':
    case 'DURATION_EXCEEDED':
      return 400
    case 'FILE_TOO_LARGE':
      return 413
    case 'MISSING_VOLC_CREDENTIALS':
    case 'MISSING_STORAGE_CONFIG':
      return 412
    case 'TASK_NOT_FOUND':
      return 404
    case 'TASK_IN_PROGRESS':
    case 'TASK_ALREADY_COMPLETED':
    case 'TASK_NOT_RETRYABLE':
    case 'SUBMISSION_UNKNOWN':
      return 409
    case 'LIBRARY_UNAVAILABLE':
    case 'APP_NOT_RUNNING':
      return 503
    case 'UPLOAD_FAILED':
    case 'SERVICE_REJECTED':
      return 502
    case 'SESSION_PERSIST_FAILED':
    case 'SAVE_PENDING':
    case 'INTERNAL_ERROR':
    default:
      return 500
  }
}

export function defaultRemediation(code: TranscribeErrorCode): string {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return '检查命令参数并运行 delive transcribe --help 查看用法。'
    case 'INVALID_FILE':
      return '确认路径存在且指向可读的普通音频文件。'
    case 'FILE_UNREADABLE':
      return '检查文件访问权限，并确认文件未被删除或占用。'
    case 'UNSUPPORTED_FORMAT':
      return '请选择有效的 MP3、WAV、M4A、FLAC、OGG、Opus、AAC、WMA、MP4、WebM 或 MPEG 音频文件。'
    case 'FILE_TOO_LARGE':
      return '请提供转换后小于 512 MB 的音频文件（16 kHz 单声道 WAV 约 4 小时 39 分钟）。'
    case 'DURATION_EXCEEDED':
      return '请确认音频非空且时长小于 5 小时。'
    case 'APP_NOT_RUNNING':
      return '请在当前系统账号下启动 DeLive SQ 后重试。'
    case 'LIBRARY_UNAVAILABLE':
      return '请等待 DeLive SQ 初始化完成或保持桌面窗口可用后重试。'
    case 'MISSING_VOLC_CREDENTIALS':
      return '请在 DeLive SQ「设置 → 服务商 → 火山引擎」配置 API Key，或 APP ID 与 Access Token。'
    case 'MISSING_STORAGE_CONFIG':
      return '请在 DeLive SQ「设置 → 火山文件存储」配置私有 S3 兼容临时存储。'
    case 'TASK_NOT_FOUND':
      return '核对任务 ID，或运行 delive transcribe list 查看已有任务。'
    case 'TASK_IN_PROGRESS':
      return '任务仍在进行中，请查看当前任务状态，不要重复提交。'
    case 'TASK_ALREADY_COMPLETED':
      return '任务已完成并保存，可直接打开会议回顾或用 CLI 读取逐字稿。'
    case 'TASK_NOT_RETRYABLE':
      return '当前故障或状态不可直接重试；如需重新识别，请更换有效音频后新建提交。'
    case 'SUBMISSION_UNKNOWN':
      return '提交响应尚未确认，请先查询原任务状态；确认服务端未受理后再决定是否重试。'
    case 'UPLOAD_FAILED':
      return '请检查磁盘空间、网络连接及私有对象存储权限后重试。'
    case 'SERVICE_REJECTED':
      return '请检查火山识别凭据、标准文件转写权限与配额后重试。'
    case 'SESSION_PERSIST_FAILED':
      return '会议元数据写入本地数据库失败，尚未发起云端上传或计费；请恢复本地存储访问后重试。'
    case 'SAVE_PENDING':
      return '云端转写已完成；请恢复本地存储访问或先保存/放弃校对草稿，再重试保存（不会重复计费）。'
    case 'INTERNAL_ERROR':
    default:
      return '请检查 DeLive SQ 运行状态与日志后重试。'
  }
}

export const CONFIRMED_RETRYABLE_REJECTION_CODES = new Set(['HTTP_401', 'HTTP_403', 'HTTP_429', '45000131'])
export const CONFIRMED_NON_RETRYABLE_REJECTION_CODES = new Set(['HTTP_413', '45000002', '45000132', '45000151'])
export const CONFIRMED_REJECTION_CODES = new Set([
  ...CONFIRMED_RETRYABLE_REJECTION_CODES,
  ...CONFIRMED_NON_RETRYABLE_REJECTION_CODES,
])

const RETRYABLE_FAILURE_CODES = new Set([
  'PREPARE_OR_UPLOAD_FAILED',
  'INTERRUPTED_UPLOAD',
  ...CONFIRMED_RETRYABLE_REJECTION_CODES,
])

export function isRetryableFailureCode(code?: string): boolean {
  if (!code) return false
  return RETRYABLE_FAILURE_CODES.has(code)
}

export function isRetryableFileTask(job: FileTask, options?: { saved?: boolean; sessionExists?: boolean; audioAvailable?: boolean }): boolean {
  if (options?.sessionExists === false) return false
  if (job.status === 'completed') {
    return options?.saved === false
  }
  const hasAudio = options?.audioAvailable ?? job.audioAvailable
  if (hasAudio === false) return false
  if (job.status === 'failed') {
    return isRetryableFailureCode(job.error?.code)
  }
  if (job.status === 'cancelled') {
    return job.submitAttempted === false
  }
  return false
}

export function remediationForJobError(job: FileTask, saved: boolean, sessionExists: boolean, ingestionError?: string): {
  errorCode?: string
  errorMessage?: string
  remediation?: string
} {
  if (!sessionExists && (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')) {
    return {
      errorCode: 'SESSION_DELETED',
      errorMessage: job.status === 'completed'
        ? '转写已完成，但对应会议已删除'
        : '来源会议已删除，无法继续重试此任务',
      remediation: job.status === 'completed'
        ? '来源会议已从本地移除，无法补写逐字稿。'
        : '来源会议已从本地移除；如需重新转写该录音，请重新提交。',
    }
  }

  if ((job.status === 'failed' || job.status === 'cancelled') && job.audioAvailable === false) {
    return {
      errorCode: 'AUDIO_MISSING',
      errorMessage: '本地原音已删除，无法重新提交转写',
      remediation: '原音已从本机移除；如需转写该录音，请重新导入原音频文件。',
    }
  }

  if (job.status === 'completed' && !saved) {
    return {
      errorCode: 'SAVE_PENDING',
      errorMessage: ingestionError || '转写已完成，会后稿尚未写入会议',
      remediation: defaultRemediation('SAVE_PENDING'),
    }
  }

  if (ingestionError) {
    return {
      errorCode: 'SAVE_PENDING',
      errorMessage: ingestionError,
      remediation: defaultRemediation('SAVE_PENDING'),
    }
  }

  const code = job.error?.code
  const message = job.error?.message
  if (!code && !message) return {}

  const audioNote = job.audioAvailable === false
    ? '（注：本地原音已移除，但原任务可继续查询获取结果，请勿重复提交。）'
    : ''

  if (job.status === 'submission-unknown') {
    return { errorCode: code ?? 'SUBMISSION_UNKNOWN', errorMessage: message, remediation: defaultRemediation('SUBMISSION_UNKNOWN') + audioNote }
  }
  if (job.status === 'queued' || job.status === 'processing' || job.status === 'preparing' || job.status === 'uploading' || job.status === 'submitting') {
    return {
      errorCode: code ?? 'QUERY_FAILED',
      errorMessage: message,
      remediation: '原任务已保留，可继续查询状态，请勿重复创建新任务。' + audioNote,
    }
  }
  if (code === 'PREPARE_OR_UPLOAD_FAILED' || code === 'INTERRUPTED_UPLOAD') {
    return { errorCode: 'UPLOAD_FAILED', errorMessage: message, remediation: defaultRemediation('UPLOAD_FAILED') }
  }
  if (code === 'HTTP_401' || code === 'HTTP_403') {
    return { errorCode: 'MISSING_VOLC_CREDENTIALS', errorMessage: message, remediation: defaultRemediation('MISSING_VOLC_CREDENTIALS') }
  }
  if (code === 'HTTP_429' || code === '45000131') {
    return { errorCode: 'SERVICE_REJECTED', errorMessage: message, remediation: '服务额度或请求频率受限，请检查账号配额并稍后重试。' }
  }
  if (code === 'HTTP_413' || code === '45000132') {
    return { errorCode: 'FILE_TOO_LARGE', errorMessage: message, remediation: defaultRemediation('FILE_TOO_LARGE') }
  }
  if (code === '45000151') {
    return { errorCode: 'UNSUPPORTED_FORMAT', errorMessage: message, remediation: defaultRemediation('UNSUPPORTED_FORMAT') }
  }
  if (code === '45000002') {
    return { errorCode: 'DURATION_EXCEEDED', errorMessage: message, remediation: '音频内容为空，请确认录音文件包含有效人声后重新提交。' }
  }
  if (code === 'QUERY_FAILED' || code === 'POLL_PAUSED' || code === 'URL_EXPIRED') {
    return { errorCode: code, errorMessage: message, remediation: '原任务已保留，可继续查询状态，请勿重复创建新任务。' + audioNote }
  }
  if (code === 'CANCELLED_LOCALLY') {
    return {
      errorCode: code,
      errorMessage: message,
      remediation: job.submitAttempted === false
        ? '任务在提交服务端前已停止，可以直接重试。'
        : '任务已停止，因取消前可能已提交服务端，请勿直接重试；如需再次转写请重新提交。',
    }
  }
  return {
    errorCode: code ?? 'SERVICE_REJECTED',
    errorMessage: message,
    remediation: isRetryableFailureCode(code) ? defaultRemediation('SERVICE_REJECTED') : defaultRemediation('TASK_NOT_RETRYABLE'),
  }
}

export function resolveTranscribeStage(job: FileTask, saved: boolean, sessionExists: boolean): TranscribeStage {
  if (job.status === 'completed') {
    if (saved) return 'completed'
    return sessionExists ? 'saving' : 'completed'
  }
  return job.status
}

export function classifyThrownError(error: unknown): TranscribeErrorDetail {
  if (error instanceof TranscribeError) return error.toDetail()
  if (error && typeof error === 'object' && 'code' in error && typeof (error as Record<string, unknown>).code === 'string') {
    const obj = error as Record<string, unknown>
    const rawCode = obj.code as TranscribeErrorCode
    if (rawCode in {
      INVALID_ARGUMENT: 1, INVALID_FILE: 1, FILE_UNREADABLE: 1, UNSUPPORTED_FORMAT: 1,
      FILE_TOO_LARGE: 1, DURATION_EXCEEDED: 1, APP_NOT_RUNNING: 1, LIBRARY_UNAVAILABLE: 1,
      MISSING_VOLC_CREDENTIALS: 1, MISSING_STORAGE_CONFIG: 1, TASK_NOT_FOUND: 1,
      TASK_IN_PROGRESS: 1, TASK_ALREADY_COMPLETED: 1, TASK_NOT_RETRYABLE: 1,
      SUBMISSION_UNKNOWN: 1, UPLOAD_FAILED: 1, SERVICE_REJECTED: 1, SESSION_PERSIST_FAILED: 1, SAVE_PENDING: 1, INTERNAL_ERROR: 1,
    }) {
      const msg = error instanceof Error ? error.message : String(obj.message ?? rawCode)
      const remediation = typeof obj.remediation === 'string'
        ? obj.remediation
        : defaultRemediation(rawCode)
      const retryable = typeof obj.retryable === 'boolean'
        ? obj.retryable
        : false
      const httpStatus = typeof obj.httpStatus === 'number'
        ? obj.httpStatus
        : defaultHttpStatus(rawCode)
      return { code: rawCode, message: msg, remediation, retryable, httpStatus }
    }
  }

  const rawMessage = error instanceof Error ? error.message : String(error ?? '未知错误')
  // Strip Electron IPC remote error prefix if present: "Error invoking remote method '...': Error: ..."
  const message = rawMessage.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim() || '未知错误'

  if (/请先配置火山|火山 API Key|APP ID.*Access Token/.test(message)) {
    return new TranscribeError('MISSING_VOLC_CREDENTIALS', message).toDetail()
  }
  if (/私有对象存储|存储 endpoint|私有桶|对象存储访问凭据|系统安全存储不可用/.test(message)) {
    return new TranscribeError('MISSING_STORAGE_CONFIG', message).toDetail()
  }
  if (/512\s*MB/.test(message)) {
    return new TranscribeError('FILE_TOO_LARGE', message).toDetail()
  }
  if (/5\s*小时|时长为空|无法读取音频时长/.test(message)) {
    return new TranscribeError('DURATION_EXCEEDED', message).toDetail()
  }
  if (/格式无法解码|音频格式|不支持.*格式/.test(message)) {
    return new TranscribeError('UNSUPPORTED_FORMAT', message).toDetail()
  }
  if (/文件任务不存在/.test(message)) {
    return new TranscribeError('TASK_NOT_FOUND', message).toDetail()
  }
  if (/已有未结束任务|仍在进行中|请先停止录音/.test(message)) {
    return new TranscribeError('TASK_IN_PROGRESS', message).toDetail()
  }
  if (/提交结果未知|尚未确认|先查询/.test(message)) {
    return new TranscribeError('SUBMISSION_UNKNOWN', message).toDetail()
  }
  if (/不支持重试|不可重试/.test(message)) {
    return new TranscribeError('TASK_NOT_RETRYABLE', message).toDetail()
  }
  if (/Meeting library is unavailable|资料库/.test(message)) {
    return new TranscribeError('LIBRARY_UNAVAILABLE', message).toDetail()
  }
  if (/上传|磁盘空间|临时副本|清理/.test(message)) {
    return new TranscribeError('UPLOAD_FAILED', message, { retryable: true }).toDetail()
  }
  if (error instanceof SyntaxError || /Unexpected token|is not valid JSON|JSON at position/i.test(message)) {
    return new TranscribeError('INTERNAL_ERROR', '本地持久化数据解析失败，请检查本地数据目录后重试').toDetail()
  }
  return new TranscribeError('INTERNAL_ERROR', message).toDetail()
}

export function isAcceptedAudioExtension(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot < 0) return false
  const ext = filePath.slice(dot).toLowerCase()
  return (ACCEPTED_AUDIO_EXTENSIONS as readonly string[]).includes(ext)
}

export function formatDurationCompact(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0 秒'
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours} 小时 ${minutes} 分 ${seconds} 秒`
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`
  return `${seconds} 秒`
}
