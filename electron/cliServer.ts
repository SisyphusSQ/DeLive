// The CLI listener shares read-only meeting handlers and mounts private
// transcription write routes that are never exposed on the Open API TCP port.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { lstat, mkdir, realpath, rename, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { ListenOptions } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  TranscribeError,
  classifyThrownError,
  defaultRemediation,
  type TranscribeErrorDetail,
} from '../shared/transcribeContract'
import {
  CliWriteError,
  MAX_CLI_WRITE_JSON_BYTES,
  classifyCliWriteError,
  defaultCliWriteRemediation,
  type CliMindMapExportFormat,
  type CliMindMapExportResult,
  type CliSessionAction,
  type CliWriteErrorDetail,
} from '../shared/cliWriteContract'
import {
  LibraryUnavailable,
  RendererRequestTimeout,
  requestCliSessionAction,
  requestCliTranscribeList,
  requestCliTranscribeRetry,
  requestCliTranscribeStatus,
  requestCliTranscribeSubmit,
} from './apiIpc'
import { handleMeetingRequest } from './apiServer'
import {
  releaseCliImportToken,
  validateAndStageCliAudioPath,
  validateAndStageCliImagePath,
} from './cliFileImport'

const MAX_CLI_JSON_BYTES = 64 * 1024

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  })
  res.end(json)
}

function errorResponse(res: ServerResponse, detail: TranscribeErrorDetail | CliWriteErrorDetail): void {
  jsonResponse(res, detail.httpStatus, {
    code: detail.code,
    error: detail.message,
    remediation: detail.remediation,
    retryable: detail.retryable,
  })
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_CLI_JSON_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      throw maxBytes > MAX_CLI_JSON_BYTES
        ? new CliWriteError('FILE_TOO_LARGE', `请求体超过 ${Math.round(maxBytes / 1024)} KiB 限制`)
        : new TranscribeError('INVALID_ARGUMENT', '请求体过大')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw maxBytes > MAX_CLI_JSON_BYTES
      ? new CliWriteError('INVALID_ARGUMENT', '请求体不是有效的 JSON')
      : new TranscribeError('INVALID_ARGUMENT', '请求体不是有效的 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw maxBytes > MAX_CLI_JSON_BYTES
      ? new CliWriteError('INVALID_ARGUMENT', '请求体必须是 JSON 对象')
      : new TranscribeError('INVALID_ARGUMENT', '请求体必须是 JSON 对象')
  }
  return parsed as Record<string, unknown>
}

function decodePathParam(raw: string, label: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw).trim()
  } catch {
    throw new CliWriteError('INVALID_ARGUMENT', `${label} 编码无效`)
  }
  if (!decoded) {
    throw new CliWriteError('INVALID_ARGUMENT', `${label} 不能为空`)
  }
  return decoded
}

async function dispatchCliSessionAction<T = unknown>(
  res: ServerResponse,
  action: CliSessionAction,
  timeoutMs?: number,
): Promise<void> {
  const result = await requestCliSessionAction<T>(action, timeoutMs)
  if (!result.ok) {
    errorResponse(res, result.error)
    return
  }
  jsonResponse(res, 200, result.data)
}

async function handleCliWriteRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  searchParams: URLSearchParams,
): Promise<void> {
  try {
    if (pathname === '/api/v1/cli/tags' && req.method === 'POST') {
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      await dispatchCliSessionAction(res, {
        type: 'create-tag',
        payload: {
          name: body.name as string,
          color: body.color as string | undefined,
        },
      })
      return
    }

    if (pathname === '/api/v1/cli/topics' && req.method === 'POST') {
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      await dispatchCliSessionAction(res, {
        type: 'create-topic',
        payload: {
          name: body.name as string,
          emoji: body.emoji as string | undefined,
          description: body.description as string | undefined,
        },
      })
      return
    }

    const sessionMatch = pathname.match(/^\/api\/v1\/cli\/sessions\/([^/]+)$/)
    if (sessionMatch && req.method === 'PATCH') {
      const sessionId = decodePathParam(sessionMatch[1], '会议 ID')
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      await dispatchCliSessionAction(res, {
        type: 'update-meeting',
        sessionId,
        payload: body as Extract<CliSessionAction, { type: 'update-meeting' }>['payload'],
      })
      return
    }

    const applyMatch = pathname.match(/^\/api\/v1\/cli\/sessions\/([^/]+)\/apply$/)
    if (applyMatch && req.method === 'POST') {
      const sessionId = decodePathParam(applyMatch[1], '会议 ID')
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      await dispatchCliSessionAction(res, {
        type: 'apply-meeting',
        sessionId,
        payload: body as Extract<CliSessionAction, { type: 'apply-meeting' }>['payload'],
      })
      return
    }

    const summaryMatch = pathname.match(/^\/api\/v1\/cli\/sessions\/([^/]+)\/summary$/)
    if (summaryMatch && req.method === 'PUT') {
      const sessionId = decodePathParam(summaryMatch[1], '会议 ID')
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      await dispatchCliSessionAction(res, {
        type: 'set-summary',
        sessionId,
        payload: body as Extract<CliSessionAction, { type: 'set-summary' }>['payload'],
      })
      return
    }
    if (summaryMatch && req.method === 'DELETE') {
      const sessionId = decodePathParam(summaryMatch[1], '会议 ID')
      let ifMatchFingerprint: string | undefined
      if (searchParams.has('ifMatchFingerprint')) {
        ifMatchFingerprint = searchParams.get('ifMatchFingerprint') ?? ''
        if (!ifMatchFingerprint.trim()) {
          throw new CliWriteError('INVALID_ARGUMENT', 'ifMatchFingerprint 不能为空')
        }
      }
      await dispatchCliSessionAction(res, {
        type: 'clear-summary',
        sessionId,
        payload: ifMatchFingerprint !== undefined ? { ifMatchFingerprint } : undefined,
      })
      return
    }

    const mindmapMatch = pathname.match(/^\/api\/v1\/cli\/sessions\/([^/]+)\/mindmap$/)
    if (mindmapMatch && req.method === 'PUT') {
      const sessionId = decodePathParam(mindmapMatch[1], '会议 ID')
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      await dispatchCliSessionAction(res, {
        type: 'set-mindmap',
        sessionId,
        payload: body as unknown as Extract<CliSessionAction, { type: 'set-mindmap' }>['payload'],
      })
      return
    }
    if (mindmapMatch && req.method === 'DELETE') {
      const sessionId = decodePathParam(mindmapMatch[1], '会议 ID')
      let force = false
      if (searchParams.has('force')) {
        const rawForce = searchParams.get('force')
        if (rawForce === 'true') force = true
        else if (rawForce === 'false') force = false
        else throw new CliWriteError('INVALID_ARGUMENT', 'force 必须是 true 或 false')
      }
      let ifMatchFingerprint: string | undefined
      if (searchParams.has('ifMatchFingerprint')) {
        ifMatchFingerprint = searchParams.get('ifMatchFingerprint') ?? ''
        if (!ifMatchFingerprint.trim()) {
          throw new CliWriteError('INVALID_ARGUMENT', 'ifMatchFingerprint 不能为空')
        }
      }
      await dispatchCliSessionAction(res, {
        type: 'clear-mindmap',
        sessionId,
        payload: { force, ...(ifMatchFingerprint !== undefined ? { ifMatchFingerprint } : {}) },
      })
      return
    }

    const mindmapExportMatch = pathname.match(/^\/api\/v1\/cli\/sessions\/([^/]+)\/mindmap\/export$/)
    if (mindmapExportMatch && req.method === 'GET') {
      const sessionId = decodePathParam(mindmapExportMatch[1], '会议 ID')
      const format = (searchParams.get('format') || 'md').trim().toLowerCase()
      if (format !== 'md' && format !== 'svg' && format !== 'png') {
        throw new CliWriteError('INVALID_ARGUMENT', '导图导出格式仅支持 md、svg 或 png')
      }
      const result = await requestCliSessionAction<CliMindMapExportResult>({
        type: 'export-mindmap',
        sessionId,
        format: format as CliMindMapExportFormat,
      }, 45_000)
      if (!result.ok) {
        errorResponse(res, result.error)
        return
      }
      const buffer = Buffer.from(result.data.contentBase64, 'base64')
      res.writeHead(200, {
        'Content-Type': result.data.mimeType,
        'Content-Length': buffer.byteLength,
      })
      res.end(buffer)
      return
    }

    const imagesCollectionMatch = pathname.match(/^\/api\/v1\/cli\/sessions\/([^/]+)\/images$/)
    if (imagesCollectionMatch && req.method === 'POST') {
      const sessionId = decodePathParam(imagesCollectionMatch[1], '会议 ID')
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      const filePath = typeof body.filePath === 'string' ? body.filePath : ''
      const staged = await validateAndStageCliImagePath(filePath)
      try {
        await dispatchCliSessionAction(res, {
          type: 'add-image',
          sessionId,
          payload: {
            importToken: staged.token,
            fileName: staged.fileName,
            sizeBytes: staged.sizeBytes,
            contentSha256: staged.contentSha256,
            atMs: body.atMs as number | undefined,
            caption: body.caption as string | undefined,
          },
        }, 45_000)
        return
      } finally {
        releaseCliImportToken(staged.token)
      }
    }

    const imageItemMatch = pathname.match(/^\/api\/v1\/cli\/sessions\/([^/]+)\/images\/([^/]+)$/)
    if (imageItemMatch && req.method === 'PATCH') {
      const sessionId = decodePathParam(imageItemMatch[1], '会议 ID')
      const imageId = decodePathParam(imageItemMatch[2], '图片 ID')
      const body = await readJsonBody(req, MAX_CLI_WRITE_JSON_BYTES)
      await dispatchCliSessionAction(res, {
        type: 'update-image',
        sessionId,
        imageId,
        payload: {
          atMs: body.atMs as number | undefined,
          caption: body.caption as string | undefined,
        },
      })
      return
    }
    if (imageItemMatch && req.method === 'DELETE') {
      const sessionId = decodePathParam(imageItemMatch[1], '会议 ID')
      const imageId = decodePathParam(imageItemMatch[2], '图片 ID')
      await dispatchCliSessionAction(res, {
        type: 'remove-image',
        sessionId,
        imageId,
      })
      return
    }

    errorResponse(res, {
      code: 'INVALID_ARGUMENT',
      message: 'Not found',
      remediation: defaultCliWriteRemediation('INVALID_ARGUMENT'),
      retryable: false,
      httpStatus: 404,
    })
  } catch (error) {
    if (error instanceof LibraryUnavailable) {
      errorResponse(res, new CliWriteError(
        'LIBRARY_UNAVAILABLE',
        '会议资料库正在初始化或暂不可用，请稍后重试',
      ).toDetail())
      return
    }
    if (error instanceof RendererRequestTimeout) {
      const isMutation = req.method !== 'GET' && req.method !== 'HEAD'
      errorResponse(res, new CliWriteError(
        isMutation ? 'WRITE_RESULT_UNKNOWN' : 'LIBRARY_UNAVAILABLE',
        isMutation
          ? '写入请求等待响应超时，桌面端可能已完成提交'
          : '会议资料库响应超时，请稍后重试',
      ).toDetail())
      return
    }
    if (error instanceof CliWriteError) {
      errorResponse(res, error.toDetail())
      return
    }
    console.error('[CLI] Write request error:', error instanceof Error ? error.message : 'unknown')
    errorResponse(res, classifyCliWriteError(error))
  }
}

export async function handleCliRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = new URL(req.url ?? '/', `http://${req.headers.host || 'localhost'}`)
  const { pathname, searchParams } = parsed

  if (pathname.startsWith('/api/v1/cli/')) {
    await handleCliWriteRequest(req, res, pathname, searchParams)
    return
  }

  if (!pathname.startsWith('/api/v1/transcribe')) {
    await handleMeetingRequest(req, res)
    return
  }

  try {
    if (pathname === '/api/v1/transcribe/submit' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const filePath = typeof body.filePath === 'string' ? body.filePath : ''
      const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : undefined
      let idempotencyKey: string | undefined
      if (Object.prototype.hasOwnProperty.call(body, 'idempotencyKey') && body.idempotencyKey !== undefined) {
        if (typeof body.idempotencyKey !== 'string') {
          throw new TranscribeError('INVALID_ARGUMENT', 'idempotencyKey 必须是非空字符串')
        }
        const trimmedKey = body.idempotencyKey.trim()
        if (!trimmedKey || trimmedKey.length > 128 || /[\r\n\0]/.test(trimmedKey)) {
          throw new TranscribeError('INVALID_ARGUMENT', 'idempotencyKey 不能为空，且不能超过 128 个字符')
        }
        idempotencyKey = trimmedKey
      }
      const staged = await validateAndStageCliAudioPath(filePath)
      try {
        const result = await requestCliTranscribeSubmit({
          importToken: staged.token,
          fileName: staged.fileName,
          sizeBytes: staged.sizeBytes,
          contentSha256: staged.contentSha256,
          title,
          idempotencyKey,
          idempotencyKeyAuto: body.idempotencyKeyAuto === true,
        })
        if (!result.ok) {
          errorResponse(res, result.error)
          return
        }
        jsonResponse(res, 200, result.data)
        return
      } catch (error) {
        if (error instanceof RendererRequestTimeout) {
          const hint = idempotencyKey
            ? `请先运行 delive transcribe list 确认状态，或携带相同 --idempotency-key ${idempotencyKey} 查询，勿直接新建提交。`
            : '请先运行 delive transcribe list 确认桌面端是否已创建任务，勿直接重复提交。'
          throw new TranscribeError('SUBMISSION_UNKNOWN', '提交等待响应超时，桌面端可能已受理该任务', { remediation: hint })
        }
        throw error
      } finally {
        releaseCliImportToken(staged.token)
      }
    }

    if (pathname === '/api/v1/transcribe/tasks' && req.method === 'GET') {
      const rawLimit = searchParams.get('limit')
      let limit: number | undefined
      if (rawLimit !== null) {
        const parsedLimit = Number(rawLimit)
        if (!Number.isInteger(parsedLimit) || parsedLimit <= 0 || parsedLimit > 200) {
          throw new TranscribeError('INVALID_ARGUMENT', 'limit 必须是 1 到 200 的整数')
        }
        limit = parsedLimit
      }
      const result = await requestCliTranscribeList(limit)
      if (!result.ok) {
        errorResponse(res, result.error)
        return
      }
      jsonResponse(res, 200, { tasks: result.data.tasks, total: result.data.total })
      return
    }

    const statusMatch = pathname.match(/^\/api\/v1\/transcribe\/tasks\/([^/]+)$/)
    if (statusMatch && req.method === 'GET') {
      let taskId: string
      try { taskId = decodeURIComponent(statusMatch[1]).trim() } catch { throw new TranscribeError('INVALID_ARGUMENT', '任务 ID 编码无效') }
      if (!taskId) throw new TranscribeError('INVALID_ARGUMENT', '任务 ID 不能为空')
      const result = await requestCliTranscribeStatus(taskId)
      if (!result.ok) {
        errorResponse(res, result.error)
        return
      }
      jsonResponse(res, 200, result.data)
      return
    }

    const retryMatch = pathname.match(/^\/api\/v1\/transcribe\/tasks\/([^/]+)\/retry$/)
    if (retryMatch && req.method === 'POST') {
      let taskId: string
      try { taskId = decodeURIComponent(retryMatch[1]).trim() } catch { throw new TranscribeError('INVALID_ARGUMENT', '任务 ID 编码无效') }
      if (!taskId) throw new TranscribeError('INVALID_ARGUMENT', '任务 ID 不能为空')
      try {
        const result = await requestCliTranscribeRetry(taskId)
        if (!result.ok) {
          errorResponse(res, result.error)
          return
        }
        jsonResponse(res, 200, result.data)
        return
      } catch (error) {
        if (error instanceof RendererRequestTimeout) {
          throw new TranscribeError(
            'SUBMISSION_UNKNOWN',
            '重试请求等待响应超时，桌面端可能已开始新一轮转写',
            { remediation: `请先运行 delive transcribe status ${taskId} 查询任务状态，勿直接重复提交。` },
          )
        }
        throw error
      }
    }

    errorResponse(res, {
      code: 'INVALID_ARGUMENT',
      message: 'Not found',
      remediation: defaultRemediation('INVALID_ARGUMENT'),
      retryable: false,
      httpStatus: 404,
    })
  } catch (error) {
    if (error instanceof LibraryUnavailable) {
      errorResponse(res, new TranscribeError(
        'LIBRARY_UNAVAILABLE',
        '会议资料库正在初始化或暂不可用，请稍后重试',
        { remediation: '请等待 DeLive SQ 桌面应用完成启动和会议库初始化后重试（本次请求尚未进入提交）。' },
      ).toDetail())
      return
    }
    if (error instanceof RendererRequestTimeout) {
      errorResponse(res, new TranscribeError('LIBRARY_UNAVAILABLE', '会议资料库响应超时，请稍后重试').toDetail())
      return
    }
    if (error instanceof TranscribeError) {
      errorResponse(res, error.toDetail())
      return
    }
    console.error('[CLI] Transcribe request error:', error instanceof Error ? error.message : 'unknown')
    errorResponse(res, classifyThrownError(error))
  }
}

async function listen(server: Server, options: ListenOptions): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

async function unixListener(profile: string): Promise<() => void> {
  // A short path also works for deeply nested profiles on macOS.
  const uid = process.getuid!()
  const dir = join('/tmp', 'delive-cli-' + uid)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error('CLI socket directory must be private and owned by the current user')
  }
  const name = createHash('sha256').update(await realpath(profile)).digest('hex').slice(0, 32)
  const path = join(dir, name + '.sock')
  // The desktop process already holds the single-instance lock for this profile.
  await rm(path, { force: true })
  const server = createServer((req, res) => { void handleCliRequest(req, res) })
  await listen(server, { path })
  return () => { server.close() }
}

// File.Create installs this DACL at creation, before the endpoint is written.
// Both the name and content are supplied as data, outside the command line.
const createPrivateFile = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object System.Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
$file = [System.IO.File]::Create($env:DELIVE_ENDPOINT_TEMP,4096,[System.IO.FileOptions]::None,$acl)
try {
  $data = [System.Text.Encoding]::UTF8.GetBytes($env:DELIVE_ENDPOINT_DATA)
  $file.Write($data,0,$data.Length)
} finally { $file.Dispose() }
`

async function windowsListener(profile: string): Promise<() => void> {
  const secret = randomBytes(32).toString('hex')
  const expected = Buffer.from('Bearer ' + secret)
  const server = createServer((req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      res.writeHead(403).end()
      return
    }
    void handleCliRequest(req, res)
  })
  await listen(server, { host: '127.0.0.1', port: 0 })
  const file = join(profile, 'cli-endpoint.json')
  const temporary = file + '.' + randomBytes(12).toString('hex')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('CLI port unavailable')
    const payload = JSON.stringify({ port: address.port, secret })
    const powershell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', createPrivateFile], {
      windowsHide: true, env: { ...process.env, DELIVE_ENDPOINT_TEMP: temporary, DELIVE_ENDPOINT_DATA: payload },
    })
    await rename(temporary, file)
    return () => {
      server.close()
      try { rmSync(file, { force: true }) } catch (error) { console.warn('[CLI] Endpoint cleanup failed', error) }
    }
  } catch (error) {
    server.close()
    throw error
  } finally {
    await rm(temporary, { force: true })
  }
}

export function startCliServer(profile: string): Promise<() => void> {
  return process.platform === 'win32' ? windowsListener(profile) : unixListener(profile)
}
