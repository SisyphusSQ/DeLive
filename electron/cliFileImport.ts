import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { IpcMain } from 'electron'
import { MAX_FILE_BYTES } from '../shared/volcFileContract'
import { TranscribeError, isAcceptedAudioExtension, wrapStructuredIpc } from '../shared/transcribeContract'
import { assertTrustedSender } from './ipcSecurity'

export interface StagedCliAudio {
  token: string
  fileName: string
  sizeBytes: number
  contentSha256: string
  resolvedPath: string
}

interface PendingImportEntry {
  resolvedPath: string
  fileName: string
  sizeBytes: number
  contentSha256: string
  expiresAt: number
}

const IMPORT_TOKEN_TTL_MS = 60_000
const stagedImports = new Map<string, PendingImportEntry>()

function purgeExpiredTokens(now = Date.now()): void {
  for (const [token, entry] of stagedImports.entries()) {
    if (entry.expiresAt <= now) stagedImports.delete(token)
  }
}

async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

export async function validateAndStageCliAudioPath(rawPath: string): Promise<StagedCliAudio> {
  purgeExpiredTokens()
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new TranscribeError('INVALID_FILE', '请提供有效的本地音频文件路径')
  }
  // Preserve exact characters (including trailing spaces) so CLI-validated path and
  // main-process read path always refer to the exact same file.
  const exactPath = rawPath
  if (!path.isAbsolute(exactPath)) {
    throw new TranscribeError('INVALID_FILE', '音频路径必须为绝对路径')
  }

  let resolvedPath: string
  try {
    resolvedPath = await realpath(exactPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new TranscribeError('FILE_UNREADABLE', '无权限读取指定音频文件')
    }
    throw new TranscribeError('INVALID_FILE', '找不到指定音频文件')
  }

  let info
  try {
    info = await stat(resolvedPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new TranscribeError('FILE_UNREADABLE', '无权限读取指定音频文件')
    }
    throw new TranscribeError('INVALID_FILE', '无法访问指定音频文件')
  }

  if (!info.isFile()) {
    throw new TranscribeError('INVALID_FILE', '目标路径不是普通文件')
  }

  try {
    await access(resolvedPath, fsConstants.R_OK)
  } catch {
    throw new TranscribeError('FILE_UNREADABLE', '音频文件不可读，请检查文件权限')
  }

  if (!isAcceptedAudioExtension(exactPath) && !isAcceptedAudioExtension(resolvedPath)) {
    throw new TranscribeError('UNSUPPORTED_FORMAT', '不支持的音频文件格式，未上传')
  }

  if (info.size <= 0) {
    throw new TranscribeError('DURATION_EXCEEDED', '音频文件为空，未提交')
  }
  if (info.size >= MAX_FILE_BYTES) {
    throw new TranscribeError('FILE_TOO_LARGE', '文件达到 512 MB 限制，未上传')
  }

  let contentSha256: string
  try {
    contentSha256 = await hashFileSha256(resolvedPath)
  } catch {
    throw new TranscribeError('FILE_UNREADABLE', '读取音频文件摘要失败，请检查文件权限')
  }

  const fileName = isAcceptedAudioExtension(exactPath)
    ? path.basename(exactPath)
    : path.basename(resolvedPath)
  const token = randomUUID()
  stagedImports.set(token, {
    resolvedPath,
    fileName,
    sizeBytes: info.size,
    contentSha256,
    expiresAt: Date.now() + IMPORT_TOKEN_TTL_MS,
  })
  return { token, fileName, sizeBytes: info.size, contentSha256, resolvedPath }
}

export function releaseCliImportToken(token: string): void {
  stagedImports.delete(token)
}

export async function consumeCliImportToken(token: string): Promise<{ fileName: string; sizeBytes: number; contentSha256: string; bytes: Uint8Array }> {
  purgeExpiredTokens()
  if (typeof token !== 'string' || !token) {
    throw new TranscribeError('INVALID_ARGUMENT', '无效的导入令牌')
  }
  const entry = stagedImports.get(token)
  if (!entry) {
    throw new TranscribeError('INVALID_FILE', '导入令牌不存在或已过期')
  }
  // One-time consumption: delete before reading so it can never be reused.
  stagedImports.delete(token)
  try {
    const info = await stat(entry.resolvedPath)
    if (!info.isFile()) throw new TranscribeError('INVALID_FILE', '目标路径不是普通文件')
    if (info.size <= 0) throw new TranscribeError('DURATION_EXCEEDED', '音频文件为空，未提交')
    if (info.size >= MAX_FILE_BYTES) throw new TranscribeError('FILE_TOO_LARGE', '文件达到 512 MB 限制，未上传')
    const data = await readFile(entry.resolvedPath)
    const actualSha256 = createHash('sha256').update(data).digest('hex')
    if (actualSha256 !== entry.contentSha256) {
      throw new TranscribeError('FILE_UNREADABLE', '音频文件在读取期间发生变化，未上传；请重试')
    }
    return {
      fileName: entry.fileName,
      sizeBytes: data.byteLength,
      contentSha256: actualSha256,
      bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    }
  } catch (error) {
    if (error instanceof TranscribeError) throw error
    throw new TranscribeError('FILE_UNREADABLE', '读取音频文件失败，请确认文件存在且可读')
  }
}

export function registerCliFileImportIpc(ipc: IpcMain): void {
  ipc.handle('cli-transcribe:read-import', (event, token: string) => {
    assertTrustedSender(event, 'cli-transcribe:read-import')
    return wrapStructuredIpc(() => consumeCliImportToken(token))
  })
}
