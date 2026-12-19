import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FileTask, FileTaskConfig, FileTaskStartOptions, ImportReservationResult, PendingImportReservation } from '../../shared/fileTranscription'
import { CONFIRMED_REJECTION_CODES, TranscribeError, isRetryableFailureCode } from '../../shared/transcribeContract'
import type { VolcCredentials } from '../../shared/volcProtocol'
import { fileHeaders, fileVersion, parseFileResult, validateFileLimits } from '../../shared/volcFileContract'
import type { RecordingStore } from '../recordingStore'
import { exportRecordingWav } from './audioExport'
import type { TemporaryAudioStore } from './s3TemporaryStore'
import type { FileService } from './volcFileService'

const terminal = (job: FileTask) => ['completed', 'failed', 'cancelled'].includes(job.status)
const RESERVATIONS_FILE = 'import-reservations.json'
const RESERVATION_TTL_MS = 24 * 60 * 60 * 1000

interface ImportReservation {
  idempotencyKey: string
  aliasKeys?: string[]
  sourceFingerprint: string
  sessionId: string
  sessionPersisted?: boolean
  createdAt: number
}

function rejectionMessage(code: string): string {
  if (['HTTP_401','HTTP_403'].includes(code)) return '鉴权或产品权限被拒绝，请检查火山凭据及标准文件产品开通'
  if (['HTTP_429','45000131'].includes(code)) return '服务额度或请求频率限制，请检查账号配额后再操作'
  if (['HTTP_413','45000132'].includes(code)) return '音频达到服务文件大小限制，未截断音频'
  if (code === '45000151') return '服务无法处理音频格式'
  if (code === '45000002') return '服务确认音频为空'
  return '服务拒绝请求，请检查权限、额度、音频格式与产品限制'
}
function saveJson(file: string, value: unknown) {
  const fd = fs.openSync(file + '.tmp', 'w', 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(file + '.tmp', file)
}
export class FileTaskManager {
  private jobs = new Map<string, FileTask>()
  private reservations = new Map<string, ImportReservation>()
  private reservationLoadError: string | null = null
  private active = new Map<string, Promise<void>>()
  private cleaning = new Map<string, Promise<FileTask>>()
  private locked = new Set<string>()
  private lockedRecordings = new Set<string>()
  private aborts = new Map<string, AbortController>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private cancelled = new Set<string>()
  constructor(private root: string, private owner: (id: string) => RecordingStore,
    private config: () => FileTaskConfig, private storage: (config: FileTaskConfig) => TemporaryAudioStore, private service: FileService,
    private onChange?: (job: FileTask) => void) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const entries = fs.readdirSync(root)
    const jsonFiles: string[] = []
    const wavFiles: string[] = []
    for (const name of entries) {
      if (/^[a-f0-9-]+\.json$/.test(name)) {
        jsonFiles.push(name)
      } else if (name.endsWith('.wav')) {
        wavFiles.push(name)
      }
    }
    const knownJobIds = new Set<string>()
    for (const name of jsonFiles) {
      let job: FileTask
      try {
        job = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')) as FileTask
      } catch {
        throw new TranscribeError('INTERNAL_ERROR', `任务索引文件 ${name} 损坏或无法解析，请检查本地任务目录后重试`)
      }
      if (!job || typeof job !== 'object' || name !== job.id + '.json') {
        throw new TranscribeError('INTERNAL_ERROR', `任务索引文件 ${name} 标识不匹配，请检查本地任务目录后重试`)
      }
      let recovered = false
      if (job.status === 'submitting') {
        job.status = 'submission-unknown'
        job.submitAttempted = true
        job.error = { code: 'INTERRUPTED_SUBMIT', message: '提交期间中断，先查询原任务 ID，禁止自动重新提交' }
        recovered = true
      } else if (job.status === 'preparing' || job.status === 'uploading') {
        job.status = 'failed'
        job.submitAttempted = false
        job.error = { code: 'INTERRUPTED_UPLOAD', message: '准备或上传期间中断；先清理临时副本，再重试或创建新任务' }
        recovered = true
      }
      this.jobs.set(job.id, job)
      // Persist ONLY jobs whose status transitioned during crash recovery; do not rewrite or broadcast
      // full historical tasks over IPC during constructor init (renderer establishes initial state via listSummary).
      if (recovered) this.persistJob(job)
      knownJobIds.add(job.id)
    }
    for (const wavName of wavFiles) {
      const base = wavName.slice(0, -4)
      const attemptMatch = /^(.+)-a\d+$/.exec(base)
      if (knownJobIds.has(base) || (attemptMatch && knownJobIds.has(attemptMatch[1]))) {
        fs.rmSync(path.join(root, wavName), { force: true })
      }
    }
    this.loadReservations()
  }
  private loadReservations() {
    const file = path.join(this.root, RESERVATIONS_FILE)
    if (!fs.existsSync(file)) return
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
      if (!Array.isArray(parsed)) {
        this.reservationLoadError = '导入预留索引格式异常，请检查本地任务目录后重试'
        return
      }
      const now = Date.now()
      let dirty = false
      const loaded = new Map<string, ImportReservation>()
      for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') {
          this.reservationLoadError = '导入预留索引包含损坏条目，已保留现场，请检查本地任务目录后重试'
          return
        }
        const rec = entry as Partial<ImportReservation>
        if (typeof rec.idempotencyKey !== 'string' || !rec.idempotencyKey.trim()
          || typeof rec.sourceFingerprint !== 'string' || !rec.sourceFingerprint.trim()
          || typeof rec.sessionId !== 'string' || !rec.sessionId.trim()
          || typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)
          || (rec.aliasKeys !== undefined && (!Array.isArray(rec.aliasKeys) || !rec.aliasKeys.every(k => typeof k === 'string' && k.trim().length > 0)))) {
          this.reservationLoadError = '导入预留索引包含损坏条目，已保留现场，请检查本地任务目录后重试'
          return
        }
        const aliasKeys = rec.aliasKeys?.map(k => k.trim()).filter(k => k && k !== rec.idempotencyKey)
        if (this.findRawByIdempotencyKey(rec.idempotencyKey) || aliasKeys?.some(k => Boolean(this.findRawByIdempotencyKey(k)))) {
          dirty = true; continue
        }
        // Keep reservations whose saved recording OR persisted session still exists even past 24h so
        // crash-recovery across long delays cannot create duplicate sessions/recordings.
        if (now - rec.createdAt > RESERVATION_TTL_MS && !rec.sessionPersisted && !this.hasRecordingQuick(rec.sessionId)) {
          dirty = true; continue
        }
        loaded.set(rec.idempotencyKey, {
          idempotencyKey: rec.idempotencyKey,
          ...(aliasKeys && aliasKeys.length > 0 ? { aliasKeys: [...new Set(aliasKeys)] } : {}),
          sourceFingerprint: rec.sourceFingerprint,
          sessionId: rec.sessionId,
          ...(rec.sessionPersisted ? { sessionPersisted: true } : {}),
          createdAt: rec.createdAt,
        })
      }
      for (const [k, v] of loaded.entries()) this.reservations.set(k, v)
      if (dirty) {
        try { this.saveReservations() } catch (err) { console.warn('[FileTaskManager] 更新导入预留索引失败:', err) }
      }
    } catch (error) {
      this.reservationLoadError = '导入预留索引读取失败，请检查磁盘后重试'
      console.warn('[FileTaskManager] 读取导入预留索引失败:', error)
    }
  }
  private saveReservations() {
    saveJson(path.join(this.root, RESERVATIONS_FILE), [...this.reservations.values()])
  }
  private hasRecordingQuick(recordingId: string, cache?: Map<string, boolean>): boolean {
    if (cache?.has(recordingId)) return cache.get(recordingId)!
    let available = false
    try {
      const store = this.owner(recordingId)
      if (typeof store.directory === 'string' && store.directory) {
        available = fs.existsSync(path.join(store.directory, recordingId, 'index.json'))
      } else {
        store.read(recordingId)
        available = true
      }
    } catch {
      available = false
    }
    cache?.set(recordingId, available)
    return available
  }
  private isRuntimeActive(id: string): boolean {
    return this.active.has(id) || this.timers.has(id) || this.cleaning.has(id)
  }
  private snapshot(job: FileTask, options?: { quickCache?: Map<string, boolean> }): FileTask {
    const copy = structuredClone(job)
    // Both list() and getById() use the same O(1) index-existence check so all views agree on audioAvailable;
    // full block-level integrity verification runs authoritatively in RecordingStore.read() during start()/retry().
    copy.audioAvailable = this.hasRecordingQuick(job.recordingId, options?.quickCache)
    copy.runtimeActive = this.isRuntimeActive(job.id)
    return copy
  }
  private persistJob(job: FileTask) {
    const { audioAvailable: _audioAvailable, runtimeActive: _runtimeActive, ...persisted } = job
    persisted.updatedAt = Date.now()
    job.updatedAt = persisted.updatedAt
    saveJson(path.join(this.root, job.id + '.json'), persisted)
  }
  private save(job: FileTask) {
    this.persistJob(job)
    this.onChange?.(this.snapshot(job))
  }
  private trySave(job: FileTask): boolean {
    try {
      this.save(job)
      return true
    } catch (err) {
      console.warn('[FileTaskManager] 写入任务索引失败:', err)
      this.onChange?.(this.snapshot(job))
      return false
    }
  }
  private handleExecuteFallbackError(job: FileTask): void {
    // Never clobber an already-settled terminal outcome (e.g. confirmed provider rejection 45000151).
    if (terminal(job) && job.error?.code) {
      this.onChange?.(this.snapshot(job))
      return
    }
    if (job.submitAttempted === false) {
      if (job.status !== 'cancelled') job.status = 'failed'
      job.error = {
        code: job.status === 'cancelled' ? 'CANCELLED_LOCALLY' : 'PREPARE_OR_UPLOAD_FAILED',
        message: '任务状态写入磁盘失败（尚未向服务端提交计费），请检查磁盘空间后重试原任务',
      }
    } else {
      if (!terminal(job) && job.status !== 'queued' && job.status !== 'processing') {
        job.status = 'submission-unknown'
      }
      job.error = { code: 'PERSISTENCE_FAILED', message: '任务记录写入失败，请检查磁盘后查询原任务；禁止未经查询重复提交' }
    }
    this.onChange?.(this.snapshot(job))
  }
  private get(id: string) { const job = this.jobs.get(id); if (!job) throw new TranscribeError('TASK_NOT_FOUND', '文件任务不存在'); return job }
  private findRawByIdempotencyKey(key: string): FileTask | null {
    const normalized = typeof key === 'string' ? key.trim() : ''
    if (!normalized || normalized.length > 128) return null
    for (const job of this.jobs.values()) {
      if (job.idempotencyKey === normalized || job.aliasIdempotencyKeys?.includes(normalized)) return job
    }
    return null
  }
  private findReservationByKey(key: string): ImportReservation | null {
    const direct = this.reservations.get(key)
    if (direct) return direct
    for (const entry of this.reservations.values()) {
      if (entry.aliasKeys?.includes(key)) return entry
    }
    return null
  }
  list() {
    const quickCache = new Map<string, boolean>()
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map(job => this.snapshot(job, { quickCache }))
  }
  listSummary(limit?: number): { tasks: FileTask[]; total: number } {
    const quickCache = new Map<string, boolean>()
    const sorted = [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt)
    const total = sorted.length
    const sliced = typeof limit === 'number' && limit > 0 ? sorted.slice(0, limit) : sorted
    const tasks = sliced.map((job) => {
      const { version, ...rest } = job
      const copy: FileTask = {
        ...structuredClone(rest),
        audioAvailable: this.hasRecordingQuick(job.recordingId, quickCache),
        runtimeActive: this.isRuntimeActive(job.id),
        // Preserve lightweight version metadata (id/kind/createdAt) without copying full transcript/word-level response over IPC.
        version: version
          ? { id: version.id, kind: version.kind, createdAt: version.createdAt, text: '', segments: [], speakers: [] }
          : undefined,
      }
      return copy
    })
    return { tasks, total }
  }
  getById(id: string): FileTask | null {
    const direct = this.jobs.get(id)
    if (direct) return this.snapshot(direct)
    for (const job of this.jobs.values()) {
      if (job.taskId === id) return this.snapshot(job)
    }
    return null
  }
  findByIdempotencyKey(key: string): FileTask | null {
    const found = this.findRawByIdempotencyKey(key)
    return found ? this.snapshot(found) : null
  }
  findPendingReservation(sourceFingerprint: string): PendingImportReservation | null {
    const normalizedFp = typeof sourceFingerprint === 'string' ? sourceFingerprint.trim() : ''
    if (!normalizedFp) return null
    const now = Date.now()
    let latest: ImportReservation | null = null
    for (const entry of this.reservations.values()) {
      if (entry.sourceFingerprint !== normalizedFp) continue
      if (this.findRawByIdempotencyKey(entry.idempotencyKey)) continue
      if (!entry.sessionPersisted && !this.hasRecordingQuick(entry.sessionId) && now - entry.createdAt > RESERVATION_TTL_MS) continue
      if (!latest || entry.createdAt > latest.createdAt) latest = entry
    }
    return latest ? { idempotencyKey: latest.idempotencyKey, sessionId: latest.sessionId } : null
  }
  reserveImport(idempotencyKey: string, sourceFingerprint: string, proposedSessionId: string, aliasKey?: string, sessionPersisted?: boolean): ImportReservationResult {
    if (this.reservationLoadError) {
      throw new TranscribeError('UPLOAD_FAILED', this.reservationLoadError, { retryable: true })
    }
    const normalizedKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : ''
    const normalizedAlias = typeof aliasKey === 'string' ? aliasKey.trim() : ''
    const normalizedFp = typeof sourceFingerprint === 'string' ? sourceFingerprint.trim() : ''
    if (!normalizedKey || normalizedKey.length > 128 || /[\r\n\0]/.test(normalizedKey)) {
      throw new TranscribeError('INVALID_ARGUMENT', '无效幂等键')
    }
    if (normalizedAlias && (normalizedAlias.length > 128 || /[\r\n\0]/.test(normalizedAlias))) {
      throw new TranscribeError('INVALID_ARGUMENT', '无效幂等键')
    }
    if (!normalizedFp || normalizedFp.length > 256) {
      throw new TranscribeError('INVALID_ARGUMENT', '缺少有效的音频内容指纹')
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(proposedSessionId)) {
      throw new TranscribeError('INVALID_ARGUMENT', '无效会话 ID')
    }
    for (const candidateKey of normalizedAlias && normalizedAlias !== normalizedKey ? [normalizedKey, normalizedAlias] : [normalizedKey]) {
      const existing = this.findRawByIdempotencyKey(candidateKey)
      if (existing) {
        if (!existing.sourceFingerprint || existing.sourceFingerprint !== normalizedFp) {
          throw new TranscribeError('TASK_IN_PROGRESS', '该幂等键已关联其他录音文件，请更换幂等键或查询原任务')
        }
        return { existingTask: this.snapshot(existing) }
      }
    }
    const reserved = this.findReservationByKey(normalizedKey)
      ?? (normalizedAlias ? this.findReservationByKey(normalizedAlias) : null)
    if (reserved) {
      if (reserved.sourceFingerprint !== normalizedFp) {
        throw new TranscribeError('TASK_IN_PROGRESS', '该幂等键已关联其他录音文件，请更换幂等键或查询原任务')
      }
      const needsAlias = Boolean(normalizedAlias && normalizedAlias !== reserved.idempotencyKey && !reserved.aliasKeys?.includes(normalizedAlias))
      const needsSessionFlag = Boolean(sessionPersisted && !reserved.sessionPersisted)
      if (needsAlias || needsSessionFlag) {
        if (needsAlias) {
          const aliasConflict = this.findReservationByKey(normalizedAlias)
          if (aliasConflict && aliasConflict.idempotencyKey !== reserved.idempotencyKey) {
            throw new TranscribeError('TASK_IN_PROGRESS', '该幂等键已关联其他录音文件，请更换幂等键或查询原任务')
          }
        }
        const updated: ImportReservation = {
          ...reserved,
          ...(needsAlias ? { aliasKeys: [...(reserved.aliasKeys ?? []), normalizedAlias] } : {}),
          ...(needsSessionFlag ? { sessionPersisted: true } : {}),
        }
        const nextList = [...this.reservations.values()].map(item => (item.idempotencyKey === reserved.idempotencyKey ? updated : item))
        saveJson(path.join(this.root, RESERVATIONS_FILE), nextList)
        this.reservations.set(reserved.idempotencyKey, updated)
      }
      return { sessionId: reserved.sessionId }
    }
    const entry: ImportReservation = {
      idempotencyKey: normalizedKey,
      ...(normalizedAlias && normalizedAlias !== normalizedKey ? { aliasKeys: [normalizedAlias] } : {}),
      sourceFingerprint: normalizedFp,
      sessionId: proposedSessionId,
      ...(sessionPersisted ? { sessionPersisted: true } : {}),
      createdAt: Date.now(),
    }
    // Persist BEFORE publishing into runtime map so disk-write failures never leave unpersisted in-memory reservations.
    saveJson(path.join(this.root, RESERVATIONS_FILE), [...this.reservations.values(), entry])
    this.reservations.set(normalizedKey, entry)
    return { sessionId: proposedSessionId }
  }
  releaseImportReservation(idempotencyKey: string): void {
    const normalizedKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : ''
    if (!normalizedKey) return
    const target = this.findReservationByKey(normalizedKey)
    if (!target) return
    const next = [...this.reservations.values()].filter(item => item.idempotencyKey !== target.idempotencyKey)
    saveJson(path.join(this.root, RESERVATIONS_FILE), next)
    this.reservations.delete(target.idempotencyKey)
  }
  hasPendingObjects() { return [...this.jobs.values()].some(job => !terminal(job) || job.cleanup === 'pending' || job.cleanup === 'failed') }
  async start(sessionId: string, recordingId: string, credentials: VolcCredentials, enableDdc = false, reconcileBaseId?: string, options?: FileTaskStartOptions): Promise<FileTask> {
    const normalizedKey = options?.idempotencyKey?.trim()
    const rawAliases = (options?.aliasIdempotencyKeys ?? []).map(k => k.trim()).filter(Boolean)
    const sourceFingerprint = options?.sourceFingerprint?.trim() || undefined
    if (normalizedKey !== undefined) {
      if (!normalizedKey || normalizedKey.length > 128 || /[\r\n\0]/.test(normalizedKey)) throw new TranscribeError('INVALID_ARGUMENT', '无效幂等键')
    }
    for (const alias of rawAliases) {
      if (alias.length > 128 || /[\r\n\0]/.test(alias)) throw new TranscribeError('INVALID_ARGUMENT', '无效幂等键')
    }
    const lookupKeys = [
      ...(normalizedKey ? [normalizedKey] : []),
      ...rawAliases.filter(a => a !== normalizedKey),
    ]
    for (const candidateKey of lookupKeys) {
      const existing = this.findRawByIdempotencyKey(candidateKey)
      if (existing) {
        if (!sourceFingerprint || !existing.sourceFingerprint || existing.sourceFingerprint !== sourceFingerprint) {
          throw new TranscribeError('TASK_IN_PROGRESS', '该幂等键已关联其他录音文件或缺少内容指纹，请更换幂等键或查询原任务')
        }
        return this.snapshot(existing)
      }
    }
    fileHeaders(credentials, 'validate')
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new Error('无效会话 ID')
    if (reconcileBaseId !== undefined && (typeof reconcileBaseId !== 'string' || !reconcileBaseId.trim() || reconcileBaseId.length > 256)) throw new Error('无效校正基线版本')
    if (this.lockedRecordings.has(recordingId) || [...this.jobs.values()].some(job => job.recordingId === recordingId && !terminal(job))) {
      throw new TranscribeError('TASK_IN_PROGRESS', '该录音已有未结束任务，请查询现有任务，勿重复计费提交')
    }
    // Block unrelated entry points from transcribing a partial recording while an unfinished import reservation owns it.
    let matchedReservation: ImportReservation | null = null
    for (const entry of this.reservations.values()) {
      if (entry.sessionId === recordingId) {
        const ownedByCaller = Boolean(normalizedKey && (entry.idempotencyKey === normalizedKey || entry.aliasKeys?.includes(normalizedKey)))
        if (!ownedByCaller) {
          throw new TranscribeError('TASK_IN_PROGRESS', '该原音属于尚未完成的导入任务，请先通过原导入入口完成恢复后再转写')
        }
        matchedReservation = entry
      }
    }
    if (!matchedReservation && normalizedKey) {
      matchedReservation = this.findReservationByKey(normalizedKey)
    }
    this.lockedRecordings.add(recordingId)
    try {
      const config = this.config()
      const recording = this.owner(recordingId).read(recordingId)
      if (recording.status === 'recording') throw new TranscribeError('TASK_IN_PROGRESS', '请先停止录音')
      // Block any unfinished file import even if import-reservations.json is corrupted or missing,
      // while leaving normal interrupted live recordings eligible for existing File-page recovery.
      if (recording.importIncomplete) {
        throw new TranscribeError('TASK_IN_PROGRESS', '该原音属于尚未完成的导入任务，请先通过原导入入口完成恢复后再转写')
      }
      if (this.reservationLoadError && recording.status === 'interrupted') {
        throw new TranscribeError('UPLOAD_FAILED', this.reservationLoadError, { retryable: true })
      }
      validateFileLimits(44 + Math.ceil(recording.durationMs * 16) * 2, recording.durationMs)
      const id = randomUUID(), now = Date.now()
      const rawFileName = options?.sourceFileName?.trim()
      const sourceFileName = rawFileName ? path.basename(rawFileName).slice(0, 255) : undefined
      const mergedAliases = [
        ...(matchedReservation?.aliasKeys ?? []),
        ...rawAliases,
        ...(matchedReservation && normalizedKey && matchedReservation.idempotencyKey !== normalizedKey ? [matchedReservation.idempotencyKey] : []),
      ].filter((k, idx, arr) => k && k !== normalizedKey && arr.indexOf(k) === idx)
      const job: FileTask = { id, taskId: id, sessionId, recordingId, createdAt: now, updatedAt: now, attemptStartedAt: now, status: 'preparing',
        durationMs: recording.durationMs, sizeBytes: 0, uploadedBytes: 0, objectKey: config.prefix.replace(/\/$/,'') + '/' + id + '.wav',
        ssdVersion: recording.durationMs > 180000 ? '300' : '200', enableDdc, reconcileBaseId,
        source: options?.source ?? 'recording', sourceFileName, sourceFingerprint, attempt: 1, idempotencyKey: normalizedKey,
        ...(mergedAliases.length > 0 ? { aliasIdempotencyKeys: mergedAliases } : {}), submitAttempted: false, cleanup: 'none' }
      // Persist to disk BEFORE publishing into runtime map so disk-write failures never leave orphan preparing jobs.
      this.persistJob(job)
      this.jobs.set(id, job)
      if (matchedReservation && this.reservations.delete(matchedReservation.idempotencyKey)) {
        try {
          this.saveReservations()
        } catch (err) {
          console.warn('[FileTaskManager] 清理导入预留缓存失败:', err)
        }
      }
      const controller = new AbortController(); this.aborts.set(id, controller)
      const run = this.execute(job, config, credentials, controller.signal, 1)
        .catch(() => { this.handleExecuteFallbackError(job) })
        .finally(() => {
          if (this.active.get(id) === run) {
            this.active.delete(id); this.aborts.delete(id)
            if (!this.isRuntimeActive(id)) this.onChange?.(this.snapshot(job))
          }
        })
      this.active.set(id, run)
      this.onChange?.(this.snapshot(job))
      return this.snapshot(job)
    } finally {
      this.lockedRecordings.delete(recordingId)
    }
  }
  private async execute(job: FileTask, config: FileTaskConfig, credentials: VolcCredentials, signal: AbortSignal, attempt: number) {
    const file = path.join(this.root, job.id + '-a' + attempt + '.wav')
    let store: TemporaryAudioStore | undefined
    let submitAttempted = false
    let uploadStarted = false
    try {
      const info = await exportRecordingWav(this.owner(job.recordingId), job.recordingId, file, signal)
      if ((job.attempt ?? 1) !== attempt) return
      Object.assign(job, info)
      if (signal.aborted) throw new Error('CANCELLED')
      store = this.storage(config)
      job.status = 'uploading'; job.cleanup = 'pending'
      try {
        this.save(job)
      } catch (err) {
        job.cleanup = 'none'
        throw err
      }
      uploadStarted = true
      let persistedBytes = 0
      await store.upload(job.objectKey, file, signal, bytes => {
        if ((job.attempt ?? 1) !== attempt) return
        job.uploadedBytes = bytes
        if (bytes - persistedBytes >= 1024 * 1024 || bytes === job.sizeBytes) { persistedBytes = bytes; this.save(job) }
      })
      if (signal.aborted) throw new Error('CANCELLED')
      const url = await store.signedUrl(job.objectKey, config.urlTtlSeconds)
      if ((job.attempt ?? 1) !== attempt) return
      // Re-check cancellation right after async URL signing and BEFORE persisting submitting / calling billed submit.
      if (signal.aborted || this.cancelled.has(job.id)) throw new Error('CANCELLED')
      job.expiresAt = Date.now() + config.urlTtlSeconds * 1000
      job.submitAttempted = true
      job.status = 'submitting'
      try {
        this.save(job) // Durable BEFORE the possibly billed operation.
      } catch (err) {
        // Persist failed before service.submit() was ever called; restore pre-submit boundary.
        job.submitAttempted = false
        throw err
      }
      submitAttempted = true
      const reply = await this.service.submit(job.taskId, url, job.durationMs, job.enableDdc, credentials)
      if ((job.attempt ?? 1) !== attempt) return
      if (reply.taskId) job.taskId = reply.taskId
      if (reply.code === '20000000') {
        job.status = 'queued'; job.error = undefined
        if (this.trySave(job)) {
          this.schedule(job, credentials)
        } else {
          job.error = { code: 'PERSISTENCE_FAILED', message: '任务已受理，但本地任务索引写入失败；请检查磁盘后查询原任务，勿重复提交' }
          this.onChange?.(this.snapshot(job))
        }
      } else if (CONFIRMED_REJECTION_CODES.has(reply.code)) {
        job.status = 'failed'; job.submitAttempted = false; job.error = { code: reply.code, message: rejectionMessage(reply.code) }
        this.trySave(job)
      } else {
        // Conservative: any unrecognized or 45000001 / 55xxx status stays submission-unknown so we never double-bill.
        job.status = 'submission-unknown'; job.error = { code: reply.code, message: '提交响应未明确确认，可能已存在任务；请先查询确认，勿自动重投' }
        this.trySave(job)
      }
    } catch {
      if ((job.attempt ?? 1) !== attempt) return
      if (!submitAttempted && (signal.aborted || this.cancelled.has(job.id))) {
        job.status = 'cancelled'
        job.submitAttempted = false
        job.error = { code: 'CANCELLED_LOCALLY', message: '已停止本地任务并清理临时副本；无法撤销服务端已接受的任务或计费' }
        this.trySave(job)
      } else if (!submitAttempted) {
        job.status = 'failed'
        job.submitAttempted = false
        if (!uploadStarted) job.cleanup = 'none'
        job.error = { code: 'PREPARE_OR_UPLOAD_FAILED', message: '音频准备、上传或任务索引写入失败（尚未向服务端提交计费），请检查音频限制、磁盘空间和私有存储权限/网络后重试' }
        this.trySave(job)
      } else {
        job.status = 'submission-unknown'
        job.submitAttempted = true
        job.error = { code: 'SUBMIT_UNKNOWN', message: '提交响应未知，保留任务 ID 与临时音频，先查询确认' }
        this.trySave(job)
      }
    } finally {
      try { store?.close() } catch (err) { console.warn('[FileTaskManager] 关闭临时存储连接失败:', err) }
      try { fs.rmSync(file, { force: true }) } catch (err) { console.warn('[FileTaskManager] 清理本地临时 WAV 失败:', err) } // Derived upload copy only; original recording is never deleted.
      if ((job.attempt ?? 1) === attempt) {
        if (this.cancelled.has(job.id) && !terminal(job)) { job.status = 'cancelled'; this.trySave(job) }
        if (terminal(job) && job.cleanup === 'pending') {
          try { await this.cleanupUnlocked(job.id) } catch (err) { console.warn('[FileTaskManager] 自动清理结果持久化失败:', err) }
        }
      }
    }
  }
  private schedule(job: FileTask, credentials: VolcCredentials) {
    this.clearTimer(job.id)
    const startedAt = job.attemptStartedAt ?? job.createdAt
    if (Date.now() - startedAt >= 3 * 60 * 60 * 1000) {
      job.error = { code: 'POLL_PAUSED', message: '任务已超过 3 小时，自动查询暂停；可手动查询或联系服务支持' }; this.save(job); return
    }
    this.timers.set(job.id, setTimeout(() => { this.timers.delete(job.id); void this.query(job.id, credentials) }, 10000))
  }
  private clearTimer(id: string) { const timer = this.timers.get(id); if (timer) clearTimeout(timer); this.timers.delete(id) }
  private async queryUnlocked(id: string, credentials: VolcCredentials): Promise<FileTask> {
    const job = this.get(id)
    if (terminal(job) || this.active.has(id)) return this.snapshot(job)
    fileHeaders(credentials, job.taskId)
    this.clearTimer(id)
    const run = (async () => {
      try {
        const reply = await this.service.query(job.taskId, credentials)
        if (reply.code === '20000000' || reply.code === '20000003') {
          const result = reply.code === '20000003' ? { text: '', durationMs: job.durationMs, utterances: [] } : parseFileResult(reply.raw)
          job.version = fileVersion(job.id, result, job.ssdVersion); job.status = 'completed'; job.error = undefined
        } else if (reply.code === '20000001' || reply.code === '20000002') {
          job.status = reply.code === '20000001' ? 'processing' : 'queued'; job.error = undefined
        } else if (['45000002', '45000132', '45000151'].includes(reply.code)) {
          job.status = 'failed'; job.error = { code: reply.code, message: rejectionMessage(reply.code) }
        } else {
          job.error = { code: reply.code, message: rejectionMessage(reply.code) + '；查询未确认结果，保留原任务，未重新提交' }
        }
        this.save(job)
      } catch {
        job.error = { code: 'QUERY_FAILED', message: '查询网络或协议错误，原任务保留，自动查询已暂停' }; this.save(job)
      }
      if (terminal(job)) await this.cleanupUnlocked(id)
      else if (!job.error && job.expiresAt && job.expiresAt < Date.now()) { job.error = { code: 'URL_EXPIRED', message: '临时访问期已结束；原任务仍保留，可查询是否已处理，勿直接重投' }; this.save(job) }
      else if (!job.error) this.schedule(job, credentials)
    })().catch(() => { job.error = { code: 'PERSISTENCE_FAILED', message: '任务记录写入失败，请检查磁盘后查询原任务' } }).finally(() => {
      if (this.active.get(id) === run) {
        this.active.delete(id)
        if (!this.isRuntimeActive(id)) this.onChange?.(this.snapshot(job))
      }
    })
    this.active.set(id, run); await run
    return this.snapshot(job)
  }
  async query(id: string, credentials: VolcCredentials): Promise<FileTask> {
    if (this.locked.has(id)) return this.snapshot(this.get(id))
    return this.queryUnlocked(id, credentials)
  }
  async retry(id: string, credentials: VolcCredentials): Promise<FileTask> {
    const job = this.get(id)
    if (this.locked.has(id) || this.lockedRecordings.has(job.recordingId) || this.active.has(id) || ['preparing', 'uploading', 'submitting', 'queued', 'processing'].includes(job.status)) {
      throw new TranscribeError('TASK_IN_PROGRESS', '任务仍在进行中，请跟踪当前状态，勿重复提交')
    }
    // Acquire BOTH task lock and recording lock synchronously BEFORE any await so concurrent retries
    // on either the same task or sibling tasks sharing recordingId cannot race across cleanup/query.
    this.locked.add(id)
    this.lockedRecordings.add(job.recordingId)
    try {
      fileHeaders(credentials, 'validate')
      if (job.status === 'submission-unknown') {
        const queried = await this.queryUnlocked(id, credentials)
        if (queried.status === 'queued' || queried.status === 'processing' || queried.status === 'completed') {
          return queried
        }
        if (queried.status === 'submission-unknown') {
          throw new TranscribeError('SUBMISSION_UNKNOWN', '提交结果仍未确认，已优先查询原任务；为避免重复计费未重新提交')
        }
      }
      const latest = this.get(id)
      if (latest.status === 'completed') {
        throw new TranscribeError('TASK_ALREADY_COMPLETED', '任务已完成，请勿重复提交')
      }
      if (latest.status === 'cancelled' && latest.submitAttempted !== false) {
        throw new TranscribeError('TASK_NOT_RETRYABLE', '任务取消前可能已向服务端提交，为避免重复计费不支持直接重试')
      }
      if (latest.status === 'failed' && !isRetryableFailureCode(latest.error?.code)) {
        throw new TranscribeError('TASK_NOT_RETRYABLE', latest.error?.message || '当前错误不支持重试')
      }
      if ([...this.jobs.values()].some(other => other.id !== latest.id && other.recordingId === latest.recordingId && !terminal(other))) {
        throw new TranscribeError('TASK_IN_PROGRESS', '该录音已有未结束任务，请查询现有任务，勿重复计费提交')
      }
      const config = this.config()
      if (latest.cleanup === 'pending' || latest.cleanup === 'failed') {
        const cleaned = await this.cleanupUnlocked(id)
        if (cleaned.cleanup !== 'done' && cleaned.cleanup !== 'none') {
          throw new TranscribeError('UPLOAD_FAILED', cleaned.cleanupError || '旧临时副本清理未确认，请先完成清理后再重试', { retryable: true })
        }
      }
      // Re-verify invariants after async cleanup before committing the new attempt.
      const verified = this.get(id)
      if (!terminal(verified) || this.active.has(id)
        || [...this.jobs.values()].some(other => other.id !== verified.id && other.recordingId === verified.recordingId && !terminal(other))) {
        throw new TranscribeError('TASK_IN_PROGRESS', '任务状态已变更，请重新查询后再操作')
      }
      let recording
      try {
        recording = this.owner(verified.recordingId).read(verified.recordingId)
      } catch {
        throw new TranscribeError('TASK_NOT_RETRYABLE', '本地原音缺失或分片损坏，无法重新提交转写')
      }
      if (recording.status === 'recording') throw new TranscribeError('TASK_IN_PROGRESS', '请先停止录音')
      if (recording.blocks.length === 0 || (verified.durationMs > 0 && recording.durationMs < verified.durationMs - 1)) {
        throw new TranscribeError('TASK_NOT_RETRYABLE', '本地原音分片不完整，已拒绝上传；原有分片继续保留')
      }
      validateFileLimits(44 + Math.ceil(recording.durationMs * 16) * 2, recording.durationMs)

      const now = Date.now()
      const attempt = (verified.attempt ?? 1) + 1
      // Persist an isolated candidate BEFORE replacing runtime state so disk-write failure keeps the retryable task intact.
      const candidate: FileTask = {
        ...structuredClone(verified),
        attempt,
        attemptStartedAt: now,
        taskId: randomUUID(),
        objectKey: config.prefix.replace(/\/$/, '') + '/' + verified.id + '-a' + attempt + '.wav',
        status: 'preparing',
        durationMs: recording.durationMs,
        sizeBytes: 0,
        uploadedBytes: 0,
        expiresAt: undefined,
        cleanup: 'none',
        cleanupError: undefined,
        error: undefined,
        version: undefined,
        submitAttempted: false,
      }
      this.persistJob(candidate)
      this.jobs.set(id, candidate)
      const controller = new AbortController(); this.aborts.set(id, controller)
      const run = this.execute(candidate, config, credentials, controller.signal, attempt)
        .catch(() => { this.handleExecuteFallbackError(candidate) })
        .finally(() => {
          if (this.active.get(id) === run) {
            this.active.delete(id); this.aborts.delete(id)
            if (!this.isRuntimeActive(id)) this.onChange?.(this.snapshot(candidate))
          }
        })
      this.active.set(id, run)
      this.onChange?.(this.snapshot(candidate))
      return this.snapshot(candidate)
    } finally {
      this.locked.delete(id)
      this.lockedRecordings.delete(job.recordingId)
    }
  }
  private async cleanupUnlocked(id: string): Promise<FileTask> {
    const inFlight = this.cleaning.get(id)
    if (inFlight) return inFlight
    const job = this.get(id)
    if (!terminal(job)) throw new Error('任务未结束；未知提交结果必须先查询，或显式取消并清理')
    if (job.cleanup === 'none' || job.cleanup === 'done') return this.snapshot(job)
    const run = (async () => {
      let store: TemporaryAudioStore | undefined
      try {
        store = this.storage(this.config()); await store.remove(job.objectKey)
        job.cleanup = 'done'; job.cleanupError = undefined
      } catch { job.cleanup = 'failed'; job.cleanupError = '云端清理未确认，请检查删除/分片清理权限后重试；本地原音保留' }
      finally { store?.close(); this.save(job) }
      return this.snapshot(job)
    })()
    this.cleaning.set(id, run)
    try {
      return await run
    } finally {
      if (this.cleaning.get(id) === run) this.cleaning.delete(id)
    }
  }
  async cleanup(id: string): Promise<FileTask> {
    const inFlight = this.cleaning.get(id)
    if (inFlight) return inFlight
    if (this.locked.has(id)) throw new TranscribeError('TASK_IN_PROGRESS', '任务正在处理中，请稍后再试')
    this.locked.add(id)
    try { return await this.cleanupUnlocked(id) }
    finally { this.locked.delete(id) }
  }
  async cancel(id: string): Promise<FileTask> {
    const job = this.get(id)
    if (this.locked.has(id)) throw new TranscribeError('TASK_IN_PROGRESS', '任务正在处理中，请稍后再试')
    if (terminal(job)) {
      return job.cleanup === 'pending' || job.cleanup === 'failed'
        ? this.cleanup(id)
        : this.snapshot(job)
    }
    this.clearTimer(id); this.cancelled.add(id); this.aborts.get(id)?.abort()
    await this.active.get(id)
    const latest = this.get(id)
    if (!terminal(latest)) {
      latest.status = 'cancelled'
      latest.error = { code: 'CANCELLED_LOCALLY', message: '已停止本地任务并清理临时副本；无法撤销服务端已接受的任务或计费' }
      this.save(latest)
    }
    this.clearTimer(id); this.cancelled.delete(id)
    return this.cleanup(id)
  }
  dispose() { for (const id of this.timers.keys()) this.clearTimer(id); for (const controller of this.aborts.values()) controller.abort() }
}
