import type { FileTask, FileTasksAPI } from '../../../shared/fileTranscription'
import { MAX_FILE_BYTES, validateFileLimits } from '../../../shared/volcFileContract'
import {
  TranscribeError,
  classifyThrownError,
  isAcceptedAudioExtension,
  isRetryableFailureCode,
  isRetryableFileTask,
  remediationForJobError,
  resolveTranscribeStage,
  type FileTaskSource,
  type TranscribeErrorDetail,
  type TranscribeTaskView,
} from '../../../shared/transcribeContract'
import type { RecordingAPI, RecordingManifest } from '../../../shared/recording'
import { isAcceptedAudioFile } from '../types/fileTranscription'
import { decodeFileToMonoWav } from './audioFileToWav'
import { getVolcCredentialIssue, useSettingsStore } from '../stores/settingsStore'
import { useSessionStore } from '../stores/sessionStore'
import {
  useFileTaskStore,
  syncFileTaskIngestion,
  syncSingleFileTask,
  hasCheckedPostMeetingStructure,
} from '../stores/fileTaskStore'
import { needsPostMeetingStructureCheck } from './versionSchema'
import { restoringBackup } from '../services/completeBackup'
import { sessionRepository } from './sessionRepository'
import { createDraftSession } from './sessionLifecycle'
import { addPostMeetingVersion } from './transcriptVersions'
import { addReconciledVersion, reconciliationBase, recoverTranscript } from './transcriptMerge'
import { reviewVersions, selectedReviewVersion } from './reviewVersions'
import { useReviewDraftStore } from '../stores/reviewDraftStore'
import type { TranscriptSession } from '../types'

export function volcFileCredentials() {
  const config = useSettingsStore.getState().settings.providerConfigs?.volc
  return { apiKey: typeof config?.apiKey === 'string' ? config.apiKey : undefined,
    appKey: typeof config?.appKey === 'string' ? config.appKey : undefined,
    accessKey: typeof config?.accessKey === 'string' ? config.accessKey : undefined }
}

function rethrowStructuredTranscribeError(error: unknown): never {
  if (error instanceof TranscribeError) throw error
  const detail = classifyThrownError(error)
  throw new TranscribeError(detail.code, detail.message, {
    remediation: detail.remediation,
    retryable: detail.retryable,
    httpStatus: detail.httpStatus,
  })
}

function wrapApiCall<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
  return async (...args: TArgs) => {
    try {
      return await fn(...args)
    } catch (error) {
      rethrowStructuredTranscribeError(error)
    }
  }
}

export function fileTaskApi(): FileTasksAPI {
  const api = window.electronAPI?.fileTasks
  if (!api) throw new TranscribeError('LIBRARY_UNAVAILABLE', '标准文件转写需要桌面客户端，以保存任务与管理私有音频副本')
  return {
    settings: wrapApiCall(() => api.settings()),
    configure: wrapApiCall(config => api.configure(config)),
    list: wrapApiCall(() => api.list()),
    listSummary: api.listSummary ? wrapApiCall(limit => api.listSummary!(limit)) : undefined,
    get: api.get ? wrapApiCall(id => api.get!(id)) : undefined,
    findByIdempotencyKey: api.findByIdempotencyKey ? wrapApiCall(key => api.findByIdempotencyKey!(key)) : undefined,
    findPendingReservation: api.findPendingReservation
      ? wrapApiCall(fingerprint => api.findPendingReservation!(fingerprint))
      : undefined,
    reserveImport: api.reserveImport
      ? wrapApiCall((key, fingerprint, sessionId, aliasKey, sessionPersisted) =>
        api.reserveImport!(key, fingerprint, sessionId, aliasKey, sessionPersisted))
      : undefined,
    releaseImportReservation: api.releaseImportReservation
      ? wrapApiCall(key => api.releaseImportReservation!(key))
      : undefined,
    start: wrapApiCall((sessionId, recordingId, credentials, enableDdc, reconcileBaseId, options) =>
      api.start(sessionId, recordingId, credentials, enableDdc, reconcileBaseId, options)),
    query: wrapApiCall((id, credentials) => api.query(id, credentials)),
    retry: api.retry ? wrapApiCall((id, credentials) => api.retry!(id, credentials)) : undefined,
    cleanup: wrapApiCall(id => api.cleanup(id)),
    cancel: wrapApiCall(id => api.cancel(id)),
    onChanged: api.onChanged,
  }
}
export async function checkVolcFileReadiness(): Promise<{ ready: true } | { ready: false; error: TranscribeErrorDetail }> {
  const credentialIssue = getVolcCredentialIssue(useSettingsStore.getState())
  if (credentialIssue) {
    return { ready: false, error: new TranscribeError('MISSING_VOLC_CREDENTIALS', credentialIssue).toDetail() }
  }
  try {
    const settings = await fileTaskApi().settings()
    if (!settings.configured) {
      return { ready: false, error: new TranscribeError('MISSING_STORAGE_CONFIG', '请先配置会后转写的私有对象存储').toDetail() }
    }
    return { ready: true }
  } catch (error) {
    return { ready: false, error: classifyThrownError(error) }
  }
}
async function checkFileTaskReady(): Promise<void> {
  const readiness = await checkVolcFileReadiness()
  if (!readiness.ready) {
    throw new TranscribeError(readiness.error.code, readiness.error.message, {
      remediation: readiness.error.remediation,
      retryable: readiness.error.retryable,
      httpStatus: readiness.error.httpStatus,
    })
  }
}

export async function startRecordingFileTask(sessionId: string, recordingId: string, reconcile = false): Promise<FileTask> {
  await checkFileTaskReady()
  let baseId: string | undefined
  if (reconcile) {
    if (useReviewDraftStore.getState().drafts[sessionId]) throw new Error('请先保存或放弃当前校对草稿')
    const sessions = await sessionRepository.mutateDurable(sessionId, current => {
      baseId = reconciliationBase(current).id
      return { versions: reviewVersions(current) }
    })
    useSessionStore.setState({ sessions })
  }
  return fileTaskApi().start(sessionId, recordingId, volcFileCredentials(), useSettingsStore.getState().settings.providerConfigs?.volc?.enableDdc === true, baseId)
}
let ingestion: Promise<Record<string, string>> = Promise.resolve({})
export function ingestFileTasks(jobs: FileTask[]): Promise<Record<string, string>> {
  ingestion = ingestion.catch(() => ({})).then(async () => {
  if (restoringBackup) return {}
  const errors: Record<string, string> = {}
  for (const job of jobs) {
    if (restoringBackup) break
    if (!job.version) continue
    const session = useSessionStore.getState().sessions.find(item => item.id === job.sessionId)
    if (!session) continue // Do not recreate a session the user deleted.
    try {
      if (addPostMeetingVersion(session, job.version) !== session) {
        const sessions = await sessionRepository.mutateDurable(session.id, current => {
          const updated = addPostMeetingVersion(current, job.version!)
          return { versions: updated.versions, selectedVersionId: updated.selectedVersionId, transcript: updated.transcript,
            segments: updated.segments, speakers: updated.speakers }
        })
        useSessionStore.setState({ sessions })
      }
    } catch { errors[job.id] = '会后稿待保存到会议；结果已保留，请恢复存储后重试'; continue }
    if (!job.reconcileBaseId || !job.version.text.trim()) continue
    if (useReviewDraftStore.getState().error) { errors[job.id] = '会后稿已保存；请先恢复校对草稿存储，再重试本地合并'; continue }
    if (useReviewDraftStore.getState().drafts[session.id]) { errors[job.id] = '会后稿已保存；保存或放弃校对草稿后继续自动合并'; continue }
    const latest = useSessionStore.getState().sessions.find(s=>s.id===session.id)
    if (latest?.versions?.some(v=>v.merge?.postVersionId===job.version!.id && v.merge.baseVersionId===job.reconcileBaseId)) continue
    try {
      const sessions = await sessionRepository.mutateDurable(session.id, current => {
        // Recheck at the serialized write boundary, after any intervening manual save.
        if (useReviewDraftStore.getState().drafts[session.id]) throw new Error('校对草稿尚未保存')
        if (current.versions?.some(v=>v.merge?.postVersionId===job.version!.id && v.merge.baseVersionId===job.reconcileBaseId)) return {}
        return { versions: addReconciledVersion(current, job.version!.id, job.reconcileBaseId!).versions }
      })
      useSessionStore.setState({ sessions })
    } catch (e) { errors[job.id] = '会后稿已保存，自动合并未完成：'+(e as Error).message+'；可重试本地合并，无需重新识别' }
  }
  return errors
  })
  return ingestion
}

export async function generateReconciledVersion(sessionId: string, postId: string): Promise<void> {
  const sessions = await sessionRepository.mutateDurable(sessionId, current => {
    if (useReviewDraftStore.getState().drafts[sessionId]) throw new Error('请先保存或放弃当前校对草稿')
    const next = addReconciledVersion(current, postId, reconciliationBase(current).id)
    return { versions: next.versions }
  })
  useSessionStore.setState({ sessions })
}
export async function recoverReconciledVersion(sessionId: string, originalId: string, postId: string): Promise<string> {
  let versionId = ''
  const sessions = await sessionRepository.mutateDurable(sessionId, current => {
    if (useReviewDraftStore.getState().drafts[sessionId]) throw new Error('请先保存或放弃当前校对草稿')
    const restored = recoverTranscript(current, originalId, postId)
    versionId = restored.versionId
    return restored.session === current ? {} : { versions: restored.session.versions }
  })
  useSessionStore.setState({ sessions })
  return versionId
}
async function readDuration(file: File): Promise<number> {
  const url = URL.createObjectURL(file), audio = new Audio()
  try {
    return await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => { audio.removeAttribute('src'); reject(new TranscribeError('DURATION_EXCEEDED', '无法读取音频时长')) }, 15000)
      audio.onloadedmetadata = () => { clearTimeout(timer); resolve(audio.duration * 1000) }
      audio.onerror = () => { clearTimeout(timer); reject(new TranscribeError('UNSUPPORTED_FORMAT', '音频格式无法解码')) }
      audio.preload = 'metadata'; audio.src = url
    })
  } finally { URL.revokeObjectURL(url) }
}

export interface AudioFileMetadata {
  fileName: string
  sizeBytes: number
  durationMs: number
}

export function validateAudioFileBasic(file: File, options?: { allowMimeType?: boolean }): void {
  // Home and CLI enforce the same extension contract; original File page (source === 'file')
  // preserves FileDropZone's existing MIME-type acceptance.
  const accepted = isAcceptedAudioExtension(file.name)
    || Boolean(options?.allowMimeType && isAcceptedAudioFile(file))
  if (!accepted) {
    throw new TranscribeError('UNSUPPORTED_FORMAT', '不支持的音频文件格式，未上传')
  }
  if (file.size <= 0) {
    throw new TranscribeError('DURATION_EXCEEDED', '音频文件为空，未提交')
  }
  if (file.size >= MAX_FILE_BYTES) {
    throw new TranscribeError('FILE_TOO_LARGE', '文件达到 512 MB 限制，未上传')
  }
}

export async function inspectAudioFileMetadata(file: File, options?: { allowMimeType?: boolean }): Promise<AudioFileMetadata> {
  validateAudioFileBasic(file, options)
  const durationMs = await readDuration(file)
  try {
    validateFileLimits(44 + Math.ceil(durationMs * 16) * 2, durationMs)
  } catch (error) {
    const detail = classifyThrownError(error)
    throw new TranscribeError(detail.code, detail.message, { remediation: detail.remediation, httpStatus: detail.httpStatus })
  }
  return { fileName: file.name, sizeBytes: file.size, durationMs: Math.round(durationMs) }
}

interface InFlightEntry {
  fingerprint: string
  promise: Promise<unknown>
}

const inFlightSubmissions = new Map<string, InFlightEntry>()

export function isIdempotencyKeyInFlight(key: string): boolean {
  const normalized = key.trim()
  return normalized.length > 0 && inFlightSubmissions.has(normalized)
}

export async function computeBlobSha256(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  }
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < bytes.byteLength; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (bytes[i] + i), 0x85ebca6b) >>> 0
  }
  return `fallback-${bytes.byteLength}-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

/**
 * Synchronously serializes concurrent submissions sharing an idempotencyKey
 * BEFORE any await, rejecting conflicting source fingerprints immediately.
 */
export function runWithIdempotencyKey<T>(
  key: string | undefined,
  sourceFingerprint: string,
  fn: () => Promise<T>,
): Promise<T> {
  const normalized = key?.trim()
  if (!normalized) return fn()
  const existing = inFlightSubmissions.get(normalized)
  if (existing) {
    if (existing.fingerprint !== sourceFingerprint) {
      return Promise.reject(
        new TranscribeError('TASK_IN_PROGRESS', '该幂等键正被其他录音文件使用，请更换幂等键或查询原任务'),
      )
    }
    return existing.promise as Promise<T>
  }
  const ref: { current?: InFlightEntry } = {}
  const promise: Promise<T> = (async () => {
    try {
      return await fn()
    } finally {
      if (inFlightSubmissions.get(normalized) === ref.current) {
        inFlightSubmissions.delete(normalized)
      }
    }
  })()
  const entry: InFlightEntry = { fingerprint: sourceFingerprint, promise }
  ref.current = entry
  inFlightSubmissions.set(normalized, entry)
  return promise
}

async function verifyCommittedBlocksMatchPcm(
  recording: RecordingAPI,
  sessionId: string,
  manifest: RecordingManifest,
  decodedWavBuffer: ArrayBuffer,
  requireFullMatch: boolean,
): Promise<{ matched: boolean; committedPcmBytes: number }> {
  const totalPcmBytes = decodedWavBuffer.byteLength - 44
  let expectedMs = 0
  let committedPcmBytes = 0
  for (const block of manifest.blocks) {
    const blockPcmBytes = block.frames * 2
    if (block.sampleRate !== 16000 || Math.abs(block.startMs - expectedMs) > 0.5 || committedPcmBytes + blockPcmBytes > totalPcmBytes) {
      return { matched: false, committedPcmBytes }
    }
    const savedWav = await recording.readBlock(sessionId, block.index, 'mix')
    if (savedWav.byteLength !== 44 + blockPcmBytes) {
      return { matched: false, committedPcmBytes }
    }
    const expectedSlice = new Uint8Array(decodedWavBuffer, 44 + committedPcmBytes, blockPcmBytes)
    for (let i = 0; i < blockPcmBytes; i++) {
      if (savedWav[44 + i] !== expectedSlice[i]) {
        return { matched: false, committedPcmBytes }
      }
    }
    committedPcmBytes += blockPcmBytes
    expectedMs += (block.frames / 16000) * 1000
  }
  if (requireFullMatch && committedPcmBytes !== totalPcmBytes) {
    return { matched: false, committedPcmBytes }
  }
  return { matched: true, committedPcmBytes }
}

export async function submitVolcAudioFileUnlocked(
  file: File,
  options?: {
    source?: FileTaskSource
    title?: string
    idempotencyKey?: string
    aliasIdempotencyKey?: string
    contentSha256?: string
  },
): Promise<FileTask> {
  const key = options?.idempotencyKey?.trim()
  const aliasKey = options?.aliasIdempotencyKey?.trim()
  const effectiveAlias = aliasKey && aliasKey !== key ? aliasKey : undefined
  const allowMimeType = options?.source === 'file'
  // Validate lightweight size/format limits BEFORE ever reading full file bytes into memory.
  validateAudioFileBasic(file, { allowMimeType })
  const contentSha256 = options?.contentSha256 ?? ((key || effectiveAlias) ? await computeBlobSha256(file) : undefined)
  const sourceFingerprint = contentSha256 ? `sha256:${contentSha256}` : undefined
  for (const lookupKey of effectiveAlias && key ? [key, effectiveAlias] : key ? [key] : effectiveAlias ? [effectiveAlias] : []) {
    const existing = await fileTaskApi().findByIdempotencyKey?.(lookupKey)
    if (existing) {
      if (!sourceFingerprint || !existing.sourceFingerprint || existing.sourceFingerprint !== sourceFingerprint) {
        throw new TranscribeError('TASK_IN_PROGRESS', '该幂等键已关联其他录音文件，请更换幂等键或查询原任务')
      }
      await syncSingleFileTask(existing)
      return existing
    }
  }

  // Unified preflight order across Home and CLI: inspect audio metadata BEFORE checking service config
  // so an undecodable/oversized file + missing credentials produces the exact same error code on both sides.
  await inspectAudioFileMetadata(file, { allowMimeType })
  await checkFileTaskReady()
  let decoded: { wav: Blob; durationMs: number }
  try {
    decoded = await decodeFileToMonoWav(file)
  } catch {
    throw new TranscribeError('UNSUPPORTED_FORMAT', '音频格式无法解码，未上传')
  }
  const buffer = await decoded.wav.arrayBuffer()
  try {
    validateFileLimits(buffer.byteLength, decoded.durationMs)
  } catch (error) {
    const detail = classifyThrownError(error)
    throw new TranscribeError(detail.code, detail.message, { remediation: detail.remediation, httpStatus: detail.httpStatus })
  }

  const defaultTitle = file.name.replace(/\.[^.]+$/, '') || file.name
  const baseDraft = createDraftSession({
    title: options?.title?.trim() || defaultTitle,
    providerId: 'volc',
    sourceMeta: { captureMode: 'file', providerMode: 'full-session-retranscription', platform: window.electronAPI!.platform },
  })
  let sessionId = baseDraft.id
  let reusedReservation = false
  let reservationActive = false
  if (key && sourceFingerprint && fileTaskApi().reserveImport) {
    const reserved = await fileTaskApi().reserveImport!(key, sourceFingerprint, baseDraft.id, effectiveAlias)
    if (reserved.existingTask) {
      await syncSingleFileTask(reserved.existingTask)
      return reserved.existingTask
    }
    if (reserved.sessionId) {
      reusedReservation = reserved.sessionId !== baseDraft.id
      sessionId = reserved.sessionId
      reservationActive = true
    }
  }
  const draft: TranscriptSession = { ...baseDraft, id: sessionId }

  try {
    const recording = window.electronAPI!.recording
    let recordingSaved = false
    let resumeOffset = 44
    let resumingExisting = false
    let manifestDurationMs = decoded.durationMs
    if (reusedReservation) {
      let existingManifest: RecordingManifest | null = null
      try {
        existingManifest = await recording.read(sessionId)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error ?? '')
        if (!/找不到本地原音|Recording not found|ENOENT/.test(msg)) {
          throw new TranscribeError('UPLOAD_FAILED', `已有本地原音损坏或无法读取，已保留现场并停止上传：${msg || '未知错误'}`)
        }
      }
      if (existingManifest) {
        if (existingManifest.status === 'completed' && existingManifest.blocks.length > 0) {
          let check: { matched: boolean; committedPcmBytes: number }
          try {
            check = await verifyCommittedBlocksMatchPcm(recording, sessionId, existingManifest, buffer, true)
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error ?? '')
            throw new TranscribeError('UPLOAD_FAILED', `校验已有本地原音分片失败，已保留现场并停止上传：${msg || '未知错误'}`)
          }
          if (!check.matched) {
            throw new TranscribeError('UPLOAD_FAILED', '已有本地原音内容与当前音频不一致，已保留现有分片并停止上传；请更换幂等键重新提交或在原音存储中处理')
          }
          manifestDurationMs = existingManifest.durationMs
          recordingSaved = true
        } else if (existingManifest.blocks.length === 0) {
          await recording.remove(sessionId)
        } else if (existingManifest.status === 'interrupted' && recording.resume) {
          // Verify committed PCM blocks byte-for-byte against the decoded stream prefix before resuming in-place.
          let check: { matched: boolean; committedPcmBytes: number }
          try {
            check = await verifyCommittedBlocksMatchPcm(recording, sessionId, existingManifest, buffer, false)
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error ?? '')
            throw new TranscribeError('UPLOAD_FAILED', `校验已保存中断原音分片失败，已保留现场并停止上传：${msg || '未知错误'}`)
          }
          if (check.matched) {
            resumeOffset = 44 + check.committedPcmBytes
            resumingExisting = true
          } else {
            throw new TranscribeError('UPLOAD_FAILED', '该幂等键此前原音写入中断且分片内容与当前文件不一致，已保留已有分片并停止上传；请更换幂等键重新提交或在原音存储中处理')
          }
        } else {
          throw new TranscribeError('UPLOAD_FAILED', '该幂等键此前原音写入中断，已保留已有分片；请更换幂等键重新提交或在原音存储中处理')
        }
      }
    }

    if (!recordingSaved) {
      if (resumingExisting) {
        await recording.resume!(sessionId)
      } else {
        await recording.begin(sessionId, { importIncomplete: true })
      }
      try {
        for (let offset = resumeOffset; offset < buffer.byteLength; offset += 64000) {
          await recording.append(sessionId, {
            sampleRate: 16000,
            startMs: (offset - 44) / 32,
            tracks: { mix: buffer.slice(offset, Math.min(offset + 64000, buffer.byteLength)) },
          })
        }
        const manifest = await recording.finish(sessionId, false)
        manifestDurationMs = manifest.durationMs
        recordingSaved = true
      } catch (error) {
        // Preserve committed audio chunks per RecordingStore's durability contract.
        let interruptedManifest: { durationMs: number; blocks: unknown[] } | undefined
        try {
          interruptedManifest = await recording.finish(sessionId, true)
        } catch (finishErr) {
          console.warn('[volcFileApi] 标记中断录音失败:', finishErr)
        }
        if (interruptedManifest && interruptedManifest.blocks.length > 0) {
          try {
            const existingInterrupted = useSessionStore.getState().sessions.find(s => s.id === sessionId)
            if (existingInterrupted) {
              // Preserve existing user edits (title, tags, topic, versions, transcript) when recovery fails again.
              const sessions = await sessionRepository.mutateDurable(sessionId, () => ({
                audioRecordingId: sessionId,
                duration: interruptedManifest!.durationMs,
                status: 'interrupted',
                wasInterrupted: true,
              }))
              useSessionStore.setState({ sessions })
            } else {
              const interruptedSession: TranscriptSession = {
                ...draft,
                audioRecordingId: sessionId,
                duration: interruptedManifest.durationMs,
                status: 'interrupted',
                wasInterrupted: true,
                updatedAt: Date.now(),
              }
              const sessions = await sessionRepository.addCompletedSession(interruptedSession)
              useSessionStore.setState({ sessions })
            }
          } catch (persistErr) {
            console.warn('[volcFileApi] 保存中断会议元数据失败:', persistErr)
          }
        } else if (interruptedManifest && interruptedManifest.blocks.length === 0) {
          // Only remove empty folder when confirmed 0 committed blocks; only release the reservation
          // if no recovered session already references sessionId (avoiding orphaned duplicate sessions).
          let removedEmpty = false
          try {
            await recording.remove(sessionId)
            removedEmpty = true
          } catch (removeErr) {
            console.warn('[volcFileApi] 清理空录音目录失败:', removeErr)
          }
          const sessionAlreadyExists = useSessionStore.getState().sessions.some(s => s.id === sessionId)
          if (removedEmpty && !sessionAlreadyExists && key) {
            try {
              await fileTaskApi().releaseImportReservation?.(key)
              reservationActive = false
            } catch (releaseErr) {
              console.warn('[volcFileApi] 释放导入预留失败:', releaseErr)
            }
          } else if (sessionAlreadyExists && key && sourceFingerprint && fileTaskApi().reserveImport) {
            try {
              await fileTaskApi().reserveImport!(key, sourceFingerprint, sessionId, effectiveAlias, true)
            } catch (markErr) {
              console.warn('[volcFileApi] 标记已持久化会议预留失败:', markErr)
            }
          }
        }
        // When interruptedManifest is undefined (finish itself failed), keep recording & reservation intact for recovery.
        throw error
      }
    }

    if (!recordingSaved) {
      throw new TranscribeError('UPLOAD_FAILED', '本地原音保存未完成，未发起云端转写', { retryable: true })
    }

    // Durably persist the session with audioRecordingId, final duration, and cleared interruption flag
    // BEFORE starting any billed cloud task, preserving existing user edits on resumed sessions.
    const existingSession = useSessionStore.getState().sessions.find(s => s.id === sessionId)
    const needsSessionUpdate = !existingSession
      || existingSession.audioRecordingId !== sessionId
      || existingSession.status !== 'completed'
      || existingSession.wasInterrupted === true
      || Math.abs((existingSession.duration ?? 0) - manifestDurationMs) > 1
    if (needsSessionUpdate) {
      try {
        const sessions = existingSession
          ? await sessionRepository.mutateDurable(sessionId, () => ({
              audioRecordingId: sessionId,
              duration: manifestDurationMs,
              status: 'completed',
              wasInterrupted: false,
            }))
          : await sessionRepository.addCompletedSession({
              ...draft,
              id: sessionId,
              audioRecordingId: sessionId,
              duration: manifestDurationMs,
              status: 'completed',
              wasInterrupted: false,
              updatedAt: Date.now(),
            })
        useSessionStore.setState((state) => ({
          sessions,
          recoverySession: state.recoverySession?.id === sessionId ? null : state.recoverySession,
        }))
        if (reservationActive && key && sourceFingerprint && fileTaskApi().reserveImport) {
          try {
            await fileTaskApi().reserveImport!(key, sourceFingerprint, sessionId, effectiveAlias, true)
          } catch (markErr) {
            console.warn('[volcFileApi] 标记已持久化会议预留失败:', markErr)
          }
        }
      } catch {
        throw new TranscribeError('SESSION_PERSIST_FAILED', '会议元数据写入本地数据库失败，尚未发起云端上传或计费，原音已保留')
      }
    }

    const job = await fileTaskApi().start(
      sessionId,
      sessionId,
      volcFileCredentials(),
      useSettingsStore.getState().settings.providerConfigs?.volc?.enableDdc === true,
      undefined,
      {
        source: options?.source ?? 'file',
        sourceFileName: file.name,
        sourceFingerprint,
        idempotencyKey: key,
        ...(effectiveAlias ? { aliasIdempotencyKeys: [effectiveAlias] } : {}),
      },
    )
    reservationActive = false
    await syncSingleFileTask(job)
    return job
  } catch (error) {
    if (reservationActive && key) {
      const detail = classifyThrownError(error)
      const hint = `原音与会议导入预留已保留，恢复配置或存储后请重新提交或复用 --idempotency-key ${key} 继续原会议（不会重复创建会议）。`
      const remediation = detail.remediation.includes(key)
        ? detail.remediation
        : detail.remediation
          ? `${detail.remediation} ${hint}`
          : hint
      throw new TranscribeError(detail.code, detail.message, {
        remediation,
        retryable: detail.retryable,
        httpStatus: detail.httpStatus,
      })
    }
    throw error
  }
}

export async function submitVolcAudioFile(
  file: File,
  options?: { source?: FileTaskSource; title?: string; idempotencyKey?: string; contentSha256?: string },
): Promise<FileTask> {
  validateAudioFileBasic(file, { allowMimeType: options?.source === 'file' })
  const contentSha256 = options?.contentSha256 ?? await computeBlobSha256(file)
  const sourceFingerprint = `sha256:${contentSha256}`
  let key = options?.idempotencyKey?.trim()
  if (!key) {
    // Give File-page imports durable reservation & recovery identity matching Home/CLI so
    // an interrupted partial import can always be resumed by re-selecting the same file.
    try {
      const pending = await fileTaskApi().findPendingReservation?.(sourceFingerprint)
      if (pending && !isIdempotencyKeyInFlight(pending.idempotencyKey)) {
        key = pending.idempotencyKey
      }
    } catch {
      // Non-fatal: fall back to a fresh reservation key.
    }
    if (!key) {
      const prefix = options?.source ?? 'file'
      const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`
      key = `${prefix}-${suffix}`
    }
  }
  return runWithIdempotencyKey(key, sourceFingerprint, () =>
    submitVolcAudioFileUnlocked(file, { ...options, idempotencyKey: key, contentSha256 }),
  )
}

export async function importVolcFile(file: File, options?: { source?: FileTaskSource; title?: string; idempotencyKey?: string }): Promise<string> {
  const job = await submitVolcAudioFile(file, options)
  return job.id
}

export function toTranscribeTaskView(
  job: FileTask,
  options?: { includeAdoptedVersion?: boolean; sessionMap?: Map<string, TranscriptSession> },
): TranscribeTaskView {
  const session = options?.sessionMap
    ? options.sessionMap.get(job.sessionId)
    : useSessionStore.getState().sessions.find(item => item.id === job.sessionId)
  const sessionExists = Boolean(session)
  const saved = Boolean(job.version && session?.versions?.some(version => version.id === job.version?.id))
  const ingestionError = useFileTaskStore.getState().ingestionErrors[job.id]
  const stage = resolveTranscribeStage(job, saved, sessionExists)
  const retryable = isRetryableFileTask(job, { saved, sessionExists })
  const errorInfo = remediationForJobError(job, saved, sessionExists, ingestionError)
  return {
    taskId: job.id,
    providerTaskId: job.taskId,
    sessionId: job.sessionId,
    recordingId: job.recordingId,
    source: job.source ?? 'recording',
    fileName: job.sourceFileName || session?.title || job.sessionId,
    provider: 'volc',
    stage,
    status: job.status,
    saved,
    sessionDeleted: !sessionExists,
    attempt: job.attempt ?? 1,
    durationMs: job.durationMs,
    sizeBytes: job.sizeBytes,
    uploadedBytes: job.uploadedBytes,
    cleanup: job.cleanup,
    cleanupError: job.cleanupError,
    retryable,
    errorCode: errorInfo.errorCode,
    errorMessage: errorInfo.errorMessage,
    remediation: errorInfo.remediation,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    versionId: job.version?.id,
    adoptedVersionId: options?.includeAdoptedVersion && session ? selectedReviewVersion(session).id : undefined,
  }
}

export function selectHomeVisibleTasks(jobs: FileTask[], sessions: TranscriptSession[]): FileTask[] {
  const sessionMap = new Map<string, TranscriptSession>()
  for (const session of sessions) sessionMap.set(session.id, session)
  const activeOrAttention: FileTask[] = []
  const completedPool: FileTask[] = []
  for (const job of jobs) {
    const session = sessionMap.get(job.sessionId)
    const saved = Boolean(job.version && session?.versions?.some(version => version.id === job.version?.id))
    const stage = resolveTranscribeStage(job, saved, Boolean(session))
    const needsAttention = (stage !== 'completed' && stage !== 'cancelled')
      || job.cleanup === 'failed'
      || (job.status === 'completed' && !saved)
    if (needsAttention) {
      activeOrAttention.push(job)
    } else if (stage === 'completed') {
      completedPool.push(job)
    }
  }
  // Rank recent completed tasks by latest completion/attempt activity so an older failed task
  // that was just retried and completed stays immediately visible on Home for "查看转写".
  const recency = (job: FileTask) => Math.max(job.updatedAt, job.attemptStartedAt ?? 0, job.createdAt)
  const recentCompleted = completedPool.sort((a, b) => recency(b) - recency(a)).slice(0, 3)
  return [...activeOrAttention, ...recentCompleted]
}

export async function listTranscribeTasks(limit?: number): Promise<{ tasks: TranscribeTaskView[]; total: number }> {
  // Query main process directly with lightweight summaries (and true total count) so --limit does not
  // transfer or re-ingest unrelated historical full transcripts on every CLI list call.
  const api = fileTaskApi()
  let jobs: FileTask[]
  let total: number
  if (api.listSummary) {
    const summary = await api.listSummary(limit)
    jobs = summary.tasks
    total = summary.total
    // Only fetch & ingest the sliced completed tasks that are still missing from their session.
    if (!restoringBackup) {
      const currentSessions = useSessionStore.getState().sessions
      const currentMap = new Map(currentSessions.map(s => [s.id, s]))
      for (const job of jobs) {
        if (job.status !== 'completed' || !job.version) continue
        const sess = currentMap.get(job.sessionId)
        if (!sess) continue
        const existingVersion = sess.versions?.find(v => v.id === job.version?.id)
        const alreadySaved = Boolean(existingVersion)
        const needsStructure = Boolean(
          existingVersion
          && needsPostMeetingStructureCheck(existingVersion)
          && !hasCheckedPostMeetingStructure(existingVersion, job),
        )
        const needsMerge = Boolean(
          job.reconcileBaseId
          && !sess.versions?.some(v => v.merge?.postVersionId === job.version?.id && v.merge?.baseVersionId === job.reconcileBaseId),
        )
        const existingError = useFileTaskStore.getState().ingestionErrors[job.id]
        if (!alreadySaved || (needsStructure && !existingError)) {
          const fullJob = api.get ? await api.get(job.id) : null
          if (fullJob) await syncSingleFileTask(fullJob)
        } else if (!needsMerge && existingError) {
          // Clear stale ingestion error ONLY when both post-meeting save AND any requested reconciliation merge are satisfied.
          useFileTaskStore.setState((state) => {
            const updated = { ...state.ingestionErrors }
            delete updated[job.id]
            return { ingestionErrors: updated }
          })
        }
      }
    }
  } else {
    const allJobs = await api.list()
    total = allJobs.length
    useFileTaskStore.setState({ jobs: allJobs, error: '' })
    await syncFileTaskIngestion(allJobs, true)
    jobs = typeof limit === 'number' ? allJobs.slice(0, limit) : allJobs
  }
  const sessions = useSessionStore.getState().sessions
  const sessionMap = new Map(sessions.map(s => [s.id, s]))
  return {
    tasks: jobs.map(job => toTranscribeTaskView(job, { includeAdoptedVersion: true, sessionMap })),
    total,
  }
}

async function lookupTaskById(api: FileTasksAPI, taskId: string): Promise<FileTask> {
  const found = api.get
    ? await api.get(taskId)
    : (await api.list()).find(item => item.id === taskId || item.taskId === taskId) ?? null
  if (!found) throw new TranscribeError('TASK_NOT_FOUND', '文件任务不存在')
  return found
}

export async function queryTranscribeTask(taskId: string): Promise<TranscribeTaskView> {
  const api = fileTaskApi()
  let job = await lookupTaskById(api, taskId)

  if (['submission-unknown', 'queued', 'processing'].includes(job.status)) {
    const credentialIssue = getVolcCredentialIssue(useSettingsStore.getState())
    if (credentialIssue) {
      throw new TranscribeError('MISSING_VOLC_CREDENTIALS', credentialIssue)
    }
    job = await api.query(job.id, volcFileCredentials())
  }
  await syncSingleFileTask(job)
  return toTranscribeTaskView(job, { includeAdoptedVersion: true })
}

export async function retryTranscribeTask(taskId: string): Promise<TranscribeTaskView> {
  const api = fileTaskApi()
  const job = await lookupTaskById(api, taskId)

  const session = useSessionStore.getState().sessions.find(item => item.id === job.sessionId)
  const saved = Boolean(job.version && session?.versions?.some(version => version.id === job.version?.id))

  if (job.status === 'completed') {
    if (saved) throw new TranscribeError('TASK_ALREADY_COMPLETED', '任务已完成并保存到会议')
    if (!session) throw new TranscribeError('TASK_NOT_RETRYABLE', '来源会议已删除，无法补写逐字稿')
    await syncSingleFileTask(job)
    const updatedSession = useSessionStore.getState().sessions.find(item => item.id === job.sessionId)
    const nowSaved = Boolean(job.version && updatedSession?.versions?.some(version => version.id === job.version?.id))
    if (!nowSaved) {
      const ingestionError = useFileTaskStore.getState().ingestionErrors[job.id]
      throw new TranscribeError('SAVE_PENDING', ingestionError || '会后稿尚未写入会议', { retryable: true })
    }
    return toTranscribeTaskView(job, { includeAdoptedVersion: true })
  }

  if (job.status === 'submission-unknown') {
    const credentialIssue = getVolcCredentialIssue(useSettingsStore.getState())
    if (credentialIssue) throw new TranscribeError('MISSING_VOLC_CREDENTIALS', credentialIssue)
    if (!session || job.audioAvailable === false) {
      // Session or local original audio was deleted: perform read-only recovery query only; never trigger a new billed submission.
      const queried = await api.query(job.id, volcFileCredentials())
      await syncSingleFileTask(queried)
      if (queried.status === 'submission-unknown') {
        throw new TranscribeError('SUBMISSION_UNKNOWN', !session
          ? '提交结果仍未确认，已优先查询原任务；来源会议已删除，不重新提交'
          : '提交结果仍未确认，已优先查询原任务；本地原音已删除，不重新提交')
      }
      if (queried.status === 'failed') {
        throw new TranscribeError('TASK_NOT_RETRYABLE', !session
          ? '来源会议已删除，无法继续重试此任务'
          : '本地原音已删除，无法重新提交转写')
      }
      return toTranscribeTaskView(queried, { includeAdoptedVersion: true })
    }
    if (!api.retry) {
      throw new TranscribeError('LIBRARY_UNAVAILABLE', '当前客户端版本不支持任务重试')
    }
    const retried = await api.retry(job.id, volcFileCredentials())
    await syncSingleFileTask(retried)
    return toTranscribeTaskView(retried, { includeAdoptedVersion: true })
  }

  if (restoringBackup) {
    throw new TranscribeError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法重试转写任务，请等待恢复完成后重试')
  }
  if (['preparing', 'uploading', 'submitting', 'queued', 'processing'].includes(job.status)) {
    throw new TranscribeError('TASK_IN_PROGRESS', '任务仍在进行中，请跟踪当前状态，勿重复提交')
  }
  if (job.status === 'cancelled' && job.submitAttempted !== false) {
    throw new TranscribeError('TASK_NOT_RETRYABLE', '任务取消前可能已向服务端提交，为避免重复计费不支持直接重试')
  }
  if (job.status === 'failed' && !isRetryableFailureCode(job.error?.code)) {
    throw new TranscribeError('TASK_NOT_RETRYABLE', job.error?.message || '当前错误不支持重试')
  }
  if (!session) {
    throw new TranscribeError('TASK_NOT_RETRYABLE', '来源会议已删除，无法重新提交转写')
  }
  if (job.audioAvailable === false) {
    throw new TranscribeError('TASK_NOT_RETRYABLE', '本地原音已删除，无法重新提交转写')
  }
  if (session.audioRecordingId && session.audioRecordingId !== job.recordingId) {
    throw new TranscribeError('TASK_NOT_RETRYABLE', '会议与原音关联已变更，无法直接重试此任务')
  }
  await checkFileTaskReady()
  if (!api.retry) {
    throw new TranscribeError('LIBRARY_UNAVAILABLE', '当前客户端版本不支持任务重试')
  }

  // Run slow S3 cleanup BEFORE locking the session, then re-verify restore state and session existence
  // inside the per-session lock serialized with deleteSessionDurable and restoreCompleteBackup.
  if (job.cleanup === 'pending' || job.cleanup === 'failed') {
    const cleaned = await api.cleanup(job.id)
    if (cleaned.cleanup !== 'done' && cleaned.cleanup !== 'none') {
      throw new TranscribeError('UPLOAD_FAILED', cleaned.cleanupError || '旧临时副本清理未确认，请先完成清理后再重试', { retryable: true })
    }
  }

  let retried: FileTask
  try {
    retried = await sessionRepository.withSessionLock(job.sessionId, async (lockedSession) => {
      if (restoringBackup) {
        throw new TranscribeError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法重试转写任务，请等待恢复完成后重试')
      }
      const storeSession = useSessionStore.getState().sessions.find(item => item.id === job.sessionId)
      const activeSession = sessionRepository.isCacheReady() ? (lockedSession && storeSession ? lockedSession : undefined) : storeSession
      if (!activeSession) {
        throw new TranscribeError('TASK_NOT_RETRYABLE', '来源会议已删除，无法重新提交转写')
      }
      if (activeSession.audioRecordingId && activeSession.audioRecordingId !== job.recordingId) {
        throw new TranscribeError('TASK_NOT_RETRYABLE', '会议与原音关联已变更，无法直接重试此任务')
      }
      return api.retry!(job.id, volcFileCredentials())
    })
  } catch (error) {
    if (error instanceof TranscribeError) throw error
    if (error instanceof Error && error.message.includes('正在恢复备份')) {
      throw new TranscribeError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法重试转写任务，请等待恢复完成后重试')
    }
    throw error
  }
  await syncSingleFileTask(retried)
  return toTranscribeTaskView(retried, { includeAdoptedVersion: true })
}
