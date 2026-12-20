export const MAX_CLI_WRITE_JSON_BYTES = 1024 * 1024 // 1 MiB
export const MAX_TITLE_LENGTH = 200
export const MAX_TAG_NAME_LENGTH = 64
export const MAX_TOPIC_NAME_LENGTH = 80
export const MAX_TOPIC_DESCRIPTION_LENGTH = 500
export const MAX_SUMMARY_LENGTH = 200_000
export const MAX_MINDMAP_MARKDOWN_LENGTH = 200_000
export const MAX_CHAPTERS_COUNT = 50
export const MAX_ACTION_ITEMS_COUNT = 50
export const MAX_KEYWORDS_COUNT = 30
export const MAX_TAG_SUGGESTIONS_COUNT = 20
export const MAX_IMAGE_CAPTION_LENGTH = 1000

export const ACCEPTED_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'] as const
export const VALID_TAG_COLORS = ['blue', 'green', 'purple', 'orange', 'pink', 'cyan', 'yellow', 'red'] as const
export type ValidTagColor = typeof VALID_TAG_COLORS[number]

export type CliWriteErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_FILE'
  | 'FILE_UNREADABLE'
  | 'UNSUPPORTED_FORMAT'
  | 'FILE_TOO_LARGE'
  | 'INVALID_MINDMAP'
  | 'APP_NOT_RUNNING'
  | 'LIBRARY_UNAVAILABLE'
  | 'SESSION_NOT_FOUND'
  | 'TAG_NOT_FOUND'
  | 'TOPIC_NOT_FOUND'
  | 'IMAGE_NOT_FOUND'
  | 'MINDMAP_NOT_FOUND'
  | 'STALE_INPUT'
  | 'DRAFT_CONFLICT'
  | 'CONFLICT'
  | 'WRITE_RESULT_UNKNOWN'
  | 'SESSION_PERSIST_FAILED'
  | 'INTERNAL_ERROR'

export interface CliWriteErrorDetail {
  code: CliWriteErrorCode
  message: string
  remediation: string
  retryable: boolean
  httpStatus: number
}

export class CliWriteError extends Error {
  readonly code: CliWriteErrorCode
  readonly remediation: string
  readonly retryable: boolean
  readonly httpStatus: number

  constructor(
    code: CliWriteErrorCode,
    message: string,
    options?: { remediation?: string; retryable?: boolean; httpStatus?: number },
  ) {
    super(message)
    this.name = 'CliWriteError'
    this.code = code
    this.remediation = options?.remediation ?? defaultCliWriteRemediation(code)
    this.retryable = options?.retryable ?? false
    this.httpStatus = options?.httpStatus ?? defaultCliWriteHttpStatus(code)
  }

  toDetail(): CliWriteErrorDetail {
    return {
      code: this.code,
      message: this.message,
      remediation: this.remediation,
      retryable: this.retryable,
      httpStatus: this.httpStatus,
    }
  }
}

const CLI_WRITE_ERROR_CODE_SET: ReadonlySet<string> = new Set<CliWriteErrorCode>([
  'INVALID_ARGUMENT',
  'INVALID_FILE',
  'FILE_UNREADABLE',
  'UNSUPPORTED_FORMAT',
  'FILE_TOO_LARGE',
  'INVALID_MINDMAP',
  'APP_NOT_RUNNING',
  'LIBRARY_UNAVAILABLE',
  'SESSION_NOT_FOUND',
  'TAG_NOT_FOUND',
  'TOPIC_NOT_FOUND',
  'IMAGE_NOT_FOUND',
  'MINDMAP_NOT_FOUND',
  'STALE_INPUT',
  'DRAFT_CONFLICT',
  'CONFLICT',
  'WRITE_RESULT_UNKNOWN',
  'SESSION_PERSIST_FAILED',
  'INTERNAL_ERROR',
])

export function defaultCliWriteHttpStatus(code: CliWriteErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
    case 'INVALID_FILE':
    case 'FILE_UNREADABLE':
    case 'UNSUPPORTED_FORMAT':
    case 'INVALID_MINDMAP':
      return 400
    case 'FILE_TOO_LARGE':
      return 413
    case 'SESSION_NOT_FOUND':
    case 'TAG_NOT_FOUND':
    case 'TOPIC_NOT_FOUND':
    case 'IMAGE_NOT_FOUND':
    case 'MINDMAP_NOT_FOUND':
      return 404
    case 'STALE_INPUT':
    case 'DRAFT_CONFLICT':
    case 'CONFLICT':
    case 'WRITE_RESULT_UNKNOWN':
      return 409
    case 'APP_NOT_RUNNING':
    case 'LIBRARY_UNAVAILABLE':
      return 503
    case 'SESSION_PERSIST_FAILED':
    case 'INTERNAL_ERROR':
    default:
      return 500
  }
}

export function defaultCliWriteRemediation(code: CliWriteErrorCode): string {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return '请检查命令参数和 JSON 字段格式，或运行 delive --help 查看用法。'
    case 'INVALID_FILE':
      return '请确认路径指向存在的普通本地文件。'
    case 'FILE_UNREADABLE':
      return '请检查文件权限并确认文件未被删除或占用。'
    case 'UNSUPPORTED_FORMAT':
      return '请提供有效的 PNG、JPEG 或 WebP 图片文件。'
    case 'FILE_TOO_LARGE':
      return '请确认文件未超过限制（图片不超过 20 MiB，JSON 请求体不超过 1 MiB）。'
    case 'INVALID_MINDMAP':
      return '请提供以 # 根标题开头的合法 Markmap Markdown 思维导图内容。'
    case 'APP_NOT_RUNNING':
      return '请在当前系统账号下启动 DeLive SQ 后重试。'
    case 'LIBRARY_UNAVAILABLE':
      return '请等待 DeLive SQ 初始化或备份恢复完成后重试。'
    case 'SESSION_NOT_FOUND':
      return '请核对会议 ID，或运行 delive meetings list 查看已有会议。'
    case 'TAG_NOT_FOUND':
      return '请运行 delive tags 查看已有标签，或去掉 --no-create-tags 以允许自动创建。'
    case 'TOPIC_NOT_FOUND':
      return '请运行 delive topics 查看已有主题，或先用 delive topics create 创建主题。'
    case 'IMAGE_NOT_FOUND':
      return '请运行 delive meetings images <ID> 查看当前会议的图片 ID。'
    case 'MINDMAP_NOT_FOUND':
      return '当前会议尚未生成或写入思维导图，请先使用 delive meetings mindmap set 写入。'
    case 'STALE_INPUT':
      return '会议逐字稿或图片已发生变化，请重新读取最新内容与 currentInputFingerprint 后再写入。'
    case 'DRAFT_CONFLICT':
      return '桌面端存在尚未保存的导图草稿，请先保存/放弃草稿，或传入 --force 强制覆盖。'
    case 'CONFLICT':
      return '存在同名对象或状态冲突，请先查询现状后再操作。'
    case 'WRITE_RESULT_UNKNOWN':
      return '写入请求响应超时，桌面端可能已完成提交；请先运行 delive meetings show / summary / images 回读现状，勿盲目重复执行非幂等写入。'
    case 'SESSION_PERSIST_FAILED':
      return '会议数据写入本地存储失败，请检查磁盘与本地数据库状态后重试。'
    case 'INTERNAL_ERROR':
    default:
      return '请检查 DeLive SQ 运行状态与日志后重试。'
  }
}

export function classifyCliWriteError(error: unknown): CliWriteErrorDetail {
  if (error instanceof CliWriteError) return error.toDetail()
  if (error && typeof error === 'object' && 'code' in error && typeof (error as Record<string, unknown>).code === 'string') {
    const obj = error as Record<string, unknown>
    const rawCode = obj.code as string
    if (CLI_WRITE_ERROR_CODE_SET.has(rawCode)) {
      const code = rawCode as CliWriteErrorCode
      const message = error instanceof Error ? error.message : String(obj.message ?? code)
      const remediation = typeof obj.remediation === 'string' ? obj.remediation : defaultCliWriteRemediation(code)
      const retryable = typeof obj.retryable === 'boolean' ? obj.retryable : false
      const httpStatus = typeof obj.httpStatus === 'number' ? obj.httpStatus : defaultCliWriteHttpStatus(code)
      return { code, message, remediation, retryable, httpStatus }
    }
  }
  const rawMessage = error instanceof Error ? error.message : String(error ?? '未知错误')
  const message = rawMessage.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim() || '未知错误'
  if (/正在恢复备份|资料库|Meeting library is unavailable/.test(message)) {
    return new CliWriteError('LIBRARY_UNAVAILABLE', message).toDetail()
  }
  if (/会话不存在/.test(message)) {
    return new CliWriteError('SESSION_NOT_FOUND', message).toDetail()
  }
  if (/20 MiB|4000 万像素/.test(message)) {
    return new CliWriteError('FILE_TOO_LARGE', message).toDetail()
  }
  if (/仅支持 PNG、JPEG、WebP|损坏或无法解码/.test(message)) {
    return new CliWriteError('UNSUPPORTED_FORMAT', message).toDetail()
  }
  return new CliWriteError('INTERNAL_ERROR', message).toDetail()
}

export function isAcceptedImageExtension(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot < 0) return false
  const ext = filePath.slice(dot).toLowerCase()
  return (ACCEPTED_IMAGE_EXTENSIONS as readonly string[]).includes(ext)
}

export interface CliMeetingUpdatePayload {
  title?: string
  topic?: string | null
  tags?: string[]
  addTags?: string[]
  removeTags?: string[]
  createMissingTags?: boolean
}

export interface CliChapterInput {
  title: string
  summary?: string
  startMs?: number
  endMs?: number
}

export interface CliSummarySetPayload {
  summary?: string
  actionItems?: string[]
  completedActionItems?: string[]
  keywords?: string[]
  chapters?: CliChapterInput[]
  titleSuggestion?: string
  tagSuggestions?: string[]
  imageIds?: string[]
  model?: string
  merge?: boolean
  ifMatchFingerprint?: string
}

export interface CliMindMapSetPayload {
  markdown: string
  title?: string
  imageIds?: string[]
  model?: string
  force?: boolean
  ifMatchFingerprint?: string
}

export interface CliClearOptions {
  force?: boolean
  ifMatchFingerprint?: string
}

export type CliMindMapExportFormat = 'md' | 'svg' | 'png'

export interface CliMindMapExportResult {
  sessionId: string
  format: CliMindMapExportFormat
  mimeType: string
  contentBase64: string
  byteLength: number
}

export interface CliImageAddPayload {
  importToken: string
  fileName: string
  sizeBytes: number
  contentSha256: string
  atMs?: number
  caption?: string
}

export interface CliImageUpdatePayload {
  atMs?: number
  caption?: string
}

export interface CliMeetingApplyPayload {
  title?: string
  topic?: string | null
  tags?: string[]
  addTags?: string[]
  removeTags?: string[]
  createMissingTags?: boolean
  postProcess?: Omit<CliSummarySetPayload, 'merge' | 'ifMatchFingerprint'> | null
  mindMap?: Omit<CliMindMapSetPayload, 'force' | 'ifMatchFingerprint'> | null
  mergeSummary?: boolean
  force?: boolean
  ifMatchFingerprint?: string
}

export interface CliCreateTagPayload {
  name: string
  color?: string
}

export interface CliCreateTopicPayload {
  name: string
  emoji?: string
  description?: string
}

export type CliSessionAction =
  | { type: 'update-meeting'; sessionId: string; payload: CliMeetingUpdatePayload }
  | { type: 'set-summary'; sessionId: string; payload: CliSummarySetPayload }
  | { type: 'clear-summary'; sessionId: string; payload?: CliClearOptions }
  | { type: 'set-mindmap'; sessionId: string; payload: CliMindMapSetPayload }
  | { type: 'clear-mindmap'; sessionId: string; payload?: CliClearOptions }
  | { type: 'export-mindmap'; sessionId: string; format: CliMindMapExportFormat }
  | { type: 'add-image'; sessionId: string; payload: CliImageAddPayload }
  | { type: 'update-image'; sessionId: string; imageId: string; payload: CliImageUpdatePayload }
  | { type: 'remove-image'; sessionId: string; imageId: string }
  | { type: 'apply-meeting'; sessionId: string; payload: CliMeetingApplyPayload }
  | { type: 'create-tag'; payload: CliCreateTagPayload }
  | { type: 'create-topic'; payload: CliCreateTopicPayload }

export type CliActionResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: CliWriteErrorDetail }
