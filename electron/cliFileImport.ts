import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream } from 'node:fs'
import { access, open, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { IpcMain } from 'electron'
import { MAX_FILE_BYTES } from '../shared/volcFileContract'
import { MAX_IMAGE_BYTES } from '../shared/sessionImages'
import { CliWriteError, isAcceptedImageExtension } from '../shared/cliWriteContract'
import { TranscribeError, isAcceptedAudioExtension, wrapStructuredIpc } from '../shared/transcribeContract'
import { assertTrustedSender } from './ipcSecurity'

export interface StagedCliAudio {
  token: string
  fileName: string
  sizeBytes: number
  contentSha256: string
  resolvedPath: string
}

export type StagedCliImage = StagedCliAudio

interface PendingImportEntry {
  kind: 'audio' | 'image'
  maxBytes: number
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
    kind: 'audio',
    maxBytes: MAX_FILE_BYTES - 1,
    resolvedPath,
    fileName,
    sizeBytes: info.size,
    contentSha256,
    expiresAt: Date.now() + IMPORT_TOKEN_TTL_MS,
  })
  return { token, fileName, sizeBytes: info.size, contentSha256, resolvedPath }
}

async function detectImageHeader(filePath: string): Promise<'png' | 'jpg' | 'webp' | null> {
  const handle = await open(filePath, 'r')
  try {
    const header = Buffer.alloc(12)
    const { bytesRead } = await handle.read(header, 0, 12, 0)
    if (bytesRead >= 8 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      return 'png'
    }
    if (bytesRead >= 3 && header[0] === 255 && header[1] === 216 && header[2] === 255) {
      return 'jpg'
    }
    if (bytesRead >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
      return 'webp'
    }
    return null
  } finally {
    await handle.close()
  }
}

export async function validateAndStageCliImagePath(rawPath: string): Promise<StagedCliImage> {
  purgeExpiredTokens()
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new CliWriteError('INVALID_FILE', '请提供有效的本地图片文件路径')
  }
  const exactPath = rawPath
  if (!path.isAbsolute(exactPath)) {
    throw new CliWriteError('INVALID_FILE', '图片路径必须为绝对路径')
  }

  let resolvedPath: string
  try {
    resolvedPath = await realpath(exactPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new CliWriteError('FILE_UNREADABLE', '无权限读取指定图片文件')
    }
    throw new CliWriteError('INVALID_FILE', '找不到指定图片文件')
  }

  let info
  try {
    info = await stat(resolvedPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new CliWriteError('FILE_UNREADABLE', '无权限读取指定图片文件')
    }
    throw new CliWriteError('INVALID_FILE', '无法访问指定图片文件')
  }

  if (!info.isFile()) {
    throw new CliWriteError('INVALID_FILE', '目标路径不是普通文件')
  }

  try {
    await access(resolvedPath, fsConstants.R_OK)
  } catch {
    throw new CliWriteError('FILE_UNREADABLE', '图片文件不可读，请检查文件权限')
  }

  if (info.size <= 0) {
    throw new CliWriteError('INVALID_FILE', '图片文件为空')
  }
  if (info.size > MAX_IMAGE_BYTES) {
    throw new CliWriteError('FILE_TOO_LARGE', '图片超过 20 MiB 限制')
  }

  let headerKind: 'png' | 'jpg' | 'webp' | null
  try {
    headerKind = await detectImageHeader(resolvedPath)
  } catch {
    throw new CliWriteError('FILE_UNREADABLE', '读取图片文件头失败，请检查文件权限')
  }
  if (!headerKind) {
    throw new CliWriteError('UNSUPPORTED_FORMAT', '仅支持 PNG、JPEG、WebP 图片')
  }

  let contentSha256: string
  try {
    contentSha256 = await hashFileSha256(resolvedPath)
  } catch {
    throw new CliWriteError('FILE_UNREADABLE', '读取图片文件摘要失败，请检查文件权限')
  }

  const fileName = isAcceptedImageExtension(exactPath)
    ? path.basename(exactPath)
    : path.basename(resolvedPath)
  const token = randomUUID()
  stagedImports.set(token, {
    kind: 'image',
    maxBytes: MAX_IMAGE_BYTES,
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
    if (!info.isFile()) {
      throw entry.kind === 'image'
        ? new CliWriteError('INVALID_FILE', '目标路径不是普通文件')
        : new TranscribeError('INVALID_FILE', '目标路径不是普通文件')
    }
    if (info.size <= 0) {
      throw entry.kind === 'image'
        ? new CliWriteError('INVALID_FILE', '图片文件为空')
        : new TranscribeError('DURATION_EXCEEDED', '音频文件为空，未提交')
    }
    if (info.size > entry.maxBytes) {
      throw entry.kind === 'image'
        ? new CliWriteError('FILE_TOO_LARGE', '图片超过 20 MiB 限制')
        : new TranscribeError('FILE_TOO_LARGE', '文件达到 512 MB 限制，未上传')
    }
    const data = await readFile(entry.resolvedPath)
    const actualSha256 = createHash('sha256').update(data).digest('hex')
    if (actualSha256 !== entry.contentSha256) {
      throw entry.kind === 'image'
        ? new CliWriteError('FILE_UNREADABLE', '图片文件在读取期间发生变化，未导入；请重试')
        : new TranscribeError('FILE_UNREADABLE', '音频文件在读取期间发生变化，未上传；请重试')
    }
    return {
      fileName: entry.fileName,
      sizeBytes: data.byteLength,
      contentSha256: actualSha256,
      bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    }
  } catch (error) {
    if (error instanceof TranscribeError || error instanceof CliWriteError) throw error
    throw entry.kind === 'image'
      ? new CliWriteError('FILE_UNREADABLE', '读取图片文件失败，请确认文件存在且可读')
      : new TranscribeError('FILE_UNREADABLE', '读取音频文件失败，请确认文件存在且可读')
  }
}

export function registerCliFileImportIpc(ipc: IpcMain): void {
  ipc.handle('cli-transcribe:read-import', (event, token: string) => {
    assertTrustedSender(event, 'cli-transcribe:read-import')
    return wrapStructuredIpc(() => consumeCliImportToken(token))
  })
}
