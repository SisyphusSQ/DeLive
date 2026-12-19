import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { RecordingStore } from '../../../electron/recordingStore'
import { FileTaskManager } from '../../../electron/fileTranscription/taskManager'
import {
  consumeCliImportToken,
  releaseCliImportToken,
  validateAndStageCliAudioPath,
} from '../../../electron/cliFileImport'
import { handleMeetingRequest } from '../../../electron/apiServer'
import { handleCliRequest } from '../../../electron/cliServer'
import type { FileTask, FileTaskConfig, FileTaskStatus } from '../../../shared/fileTranscription'
import {
  TranscribeError,
  classifyThrownError,
  isRetryableFileTask,
  remediationForJobError,
  resolveTranscribeStage,
  wrapStructuredIpc,
} from '../../../shared/transcribeContract'
import {
  checkVolcFileReadiness,
  fileTaskApi,
  listTranscribeTasks,
  queryTranscribeTask,
  retryTranscribeTask,
  runWithIdempotencyKey,
  selectHomeVisibleTasks,
  submitVolcAudioFile,
  submitVolcAudioFileUnlocked,
} from './volcFileApi'
import { fileVersion } from '../../../shared/volcFileContract'
import { normalizeTranscriptSession } from './sessionSchema'
import { sessionRepository } from './sessionRepository'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useFileTaskStore, refreshFileTasks, shouldPollFileTasks, syncSingleFileTask } from '../stores/fileTaskStore'
import { installPreviewBridge } from '../stories/product/previewBridge'
import { saveSettings } from './settingsStorage'
import { getDefaultSettings } from './storageShared'

const roots: string[] = []
const managers: FileTaskManager[] = []

afterEach(() => {
  managers.forEach(m => m.dispose())
  roots.forEach(r => fs.rmSync(r, { recursive: true, force: true }))
  managers.length = 0
  roots.length = 0
})

const credentials = { apiKey: 'synthetic-secret' }
const config: FileTaskConfig = {
  endpoint: 'https://fixture.invalid',
  region: 'test',
  bucket: 'private',
  prefix: 'test',
  forcePathStyle: true,
  accessKeyId: 'fake',
  secretAccessKey: 'fake',
  urlTtlSeconds: 86400,
}
const rawResult = {
  audio_info: { duration: 1500 },
  result: {
    text: '第一句 第二句',
    utterances: [
      { text: '第一句', start_time: 0, end_time: 500, additions: { speaker: '1' } },
      { text: '第二句', start_time: 1000, end_time: 1500, additions: { speaker: '2' } },
    ],
  },
}

function setupManager() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-803-test-'))
  roots.push(root)
  const store = new RecordingStore(path.join(root, 'recordings'))
  store.begin('rec-1')
  const pcm = new Int16Array(16000).fill(500).buffer
  store.append('rec-1', { startMs: 0, sampleRate: 16000, tracks: { mix: pcm } })
  store.finish('rec-1', false)

  const storage = {
    upload: vi.fn(async (_key: string, file: string, _signal: AbortSignal, progress: (bytes: number) => void) => {
      progress(fs.statSync(file).size)
    }),
    signedUrl: vi.fn(async () => 'https://fixture.invalid/audio?signature=DO_NOT_LEAK'),
    remove: vi.fn(async () => {}),
    close: vi.fn(),
  }
  const service = {
    submit: vi.fn(async (): Promise<{ code: string; taskId?: string; raw?: unknown }> => ({ code: '20000000' })),
    query: vi.fn(async (): Promise<{ code: string; taskId?: string; raw?: unknown }> => ({ code: '20000000', raw: rawResult })),
  }
  const jobsDir = path.join(root, 'jobs')
  const changed: FileTask[] = []
  const make = () => {
    const m = new FileTaskManager(jobsDir, () => store, () => config, () => storage, service, job => changed.push(job))
    managers.push(m)
    return m
  }
  return { root, store, storage, service, jobsDir, changed, make, manager: make() }
}

async function settle(manager: FileTaskManager, id: string): Promise<FileTask> {
  for (let i = 0; i < 150; i++) {
    await new Promise(r => setTimeout(r, 4))
    const job = manager.list().find(item => item.id === id)
    if (job && !['preparing', 'uploading', 'submitting'].includes(job.status)) return job
  }
  throw new Error('job did not settle')
}

function fakeReqRes(method: string, reqUrl: string, body?: string) {
  const req = Readable.from(body ? [Buffer.from(body)] : []) as IncomingMessage
  req.method = method
  req.url = reqUrl
  req.headers = { host: '127.0.0.1:23456' }
  const chunks: Buffer[] = []
  let statusCode = 200
  const headers: Record<string, string | number> = {}
  const res = {
    writeHead(code: number, h?: Record<string, string | number>) {
      statusCode = code
      if (h) Object.assign(headers, h)
      return this
    },
    end(data?: string | Buffer) {
      if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
      return this
    },
  } as unknown as ServerResponse
  return {
    req,
    res,
    result: () => ({
      status: statusCode,
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
    }),
  }
}

describe('TOO-803 FileTaskManager idempotency and retry safety', () => {
  it('deduplicates repeated submissions sharing the same idempotencyKey without extra billing', async () => {
    const t = setupManager()
    const first = await t.manager.start('sess-1', 'rec-1', credentials, false, undefined, {
      source: 'cli',
      sourceFileName: '手机 录音.m4a',
      sourceFingerprint: 'sha256:aaa111',
      idempotencyKey: 'cli-req-1',
    })
    await settle(t.manager, first.id)

    const duplicate = await t.manager.start('sess-1', 'rec-1', credentials, false, undefined, {
      source: 'cli',
      sourceFileName: '手机 录音.m4a',
      sourceFingerprint: 'sha256:aaa111',
      idempotencyKey: 'cli-req-1',
    })

    expect(duplicate.id).toBe(first.id)
    expect(t.manager.findByIdempotencyKey('cli-req-1')?.id).toBe(first.id)
    expect(t.manager.list()).toHaveLength(1)
    expect(t.storage.upload).toHaveBeenCalledOnce()
    expect(t.service.submit).toHaveBeenCalledOnce()
    expect(first.source).toBe('cli')
    expect(first.sourceFileName).toBe('手机 录音.m4a')
    expect(t.changed.length).toBeGreaterThan(0)
  })

  it('rejects reusing an idempotencyKey with a different file fingerprint', async () => {
    const t = setupManager()
    const first = await t.manager.start('sess-1', 'rec-1', credentials, false, undefined, {
      source: 'cli',
      sourceFileName: '会议 A.m4a',
      sourceFingerprint: '会议 A.m4a:1000',
      idempotencyKey: 'same-key-diff-file',
    })
    await settle(t.manager, first.id)

    await expect(t.manager.start('sess-2', 'rec-1', credentials, false, undefined, {
      source: 'cli',
      sourceFileName: '会议 B.m4a',
      sourceFingerprint: '会议 B.m4a:2000',
      idempotencyKey: 'same-key-diff-file',
    })).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
    expect(t.service.submit).toHaveBeenCalledOnce()
  })

  it('serializes concurrent same-idempotencyKey submissions and emits no unhandled rejection on failure (F03 & F12)', async () => {
    let executions = 0
    const fn = () => new Promise<string>((resolve) => {
      executions++
      setTimeout(() => resolve('task-only-once'), 25)
    })
    const [a, b] = await Promise.all([
      runWithIdempotencyKey('concurrent-k1', 'sha256:same', fn),
      runWithIdempotencyKey('concurrent-k1', 'sha256:same', fn),
    ])
    expect(a).toBe('task-only-once')
    expect(b).toBe('task-only-once')
    expect(executions).toBe(1)

    // F01: concurrent same key with DIFFERENT content fingerprint MUST reject immediately, never returning File A's task!
    let resolveA!: (v: string) => void
    const pendingA = runWithIdempotencyKey('concurrent-conflict', 'sha256:fileA', () => new Promise<string>(r => { resolveA = r }))
    await expect(
      runWithIdempotencyKey('concurrent-conflict', 'sha256:fileB', async () => 'should-never-run'),
    ).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
    resolveA('task-A')
    expect(await pendingA).toBe('task-A')

    // Failure case must clean up map cleanly and allow subsequent caller without dangling unhandled rejection
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(runWithIdempotencyKey('fail-k2', 'sha256:f2', async () => {
        await new Promise(r => setTimeout(r, 5))
        throw new Error('synthetic-import-fail')
      })).rejects.toThrow('synthetic-import-fail')
      await new Promise(r => setTimeout(r, 20))
      expect(unhandled).toHaveLength(0)
      // Key is cleaned up, so a fresh run executes cleanly
      expect(await runWithIdempotencyKey('fail-k2', 'sha256:f2', async () => 'recovered')).toBe('recovered')
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('blocks concurrent retries during slow cleanup so at most one new attempt runs (F02)', async () => {
    const t = setupManager()
    t.storage.upload.mockRejectedValueOnce(new Error('upload dropped'))
    t.storage.remove.mockRejectedValueOnce(new Error('first cleanup failed'))
    const created = await t.manager.start('sess-1', 'rec-1', credentials)
    const failed = await settle(t.manager, created.id)
    expect(failed.status).toBe('failed')
    expect(failed.cleanup).toBe('failed')

    let releaseCleanup!: () => void
    t.storage.remove.mockImplementationOnce(() => new Promise<void>(resolve => { releaseCleanup = resolve }))

    const retry1 = t.manager.retry(created.id, credentials)
    const retry2 = t.manager.retry(created.id, credentials)

    await expect(retry2).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
    releaseCleanup()
    const started = await retry1
    expect(started.attempt).toBe(2)
    await settle(t.manager, created.id)
    expect(t.service.submit).toHaveBeenCalledOnce()
  })

  it('treats unrecognized provider submit codes as submission-unknown and keeps temp object (F05)', async () => {
    const t = setupManager()
    t.service.submit.mockResolvedValueOnce({ code: '49999999' })
    const job = await t.manager.start('sess-1', 'rec-1', credentials)
    const settled = await settle(t.manager, job.id)
    expect(settled.status).toBe('submission-unknown')
    expect(settled.submitAttempted).toBe(true)
    expect(t.storage.remove).not.toHaveBeenCalled()

    // Retry must query first without resubmitting
    const recovered = await t.manager.retry(job.id, credentials)
    expect(recovered.status).toBe('completed')
    expect(t.service.submit).toHaveBeenCalledOnce()
    expect(t.service.query).toHaveBeenCalledWith(job.taskId, credentials)
  })

  it('resets 3-hour auto-poll window on retry of an old failed task (F10)', async () => {
    const t = setupManager()
    t.storage.upload.mockRejectedValueOnce(new Error('upload failed'))
    const job = await t.manager.start('sess-1', 'rec-1', credentials)
    await settle(t.manager, job.id)

    // Age createdAt beyond 3 hours on disk and reload manager
    const file = path.join(t.jobsDir, job.id + '.json')
    const disk = JSON.parse(fs.readFileSync(file, 'utf8')) as FileTask
    disk.createdAt = Date.now() - 4 * 60 * 60 * 1000
    disk.attemptStartedAt = disk.createdAt
    fs.writeFileSync(file, JSON.stringify(disk))
    t.manager.dispose()

    const restarted = t.make()
    const retried = await restarted.retry(job.id, credentials)
    expect(retried.attemptStartedAt).toBeGreaterThan(disk.createdAt)
    const settled = await settle(restarted, job.id)
    expect(settled.status).toBe('queued')
    expect(settled.error).toBeUndefined()
  })

  it('sequence property: preserves billing, attempt, and single-owner invariants across operation sequences', async () => {
    const sequences: Array<Array<'uploadFail' | 'unknownSubmit' | 'reject429' | 'reject45000151' | 'restart' | 'queryOk' | 'queryProc' | 'retry' | 'concurrentRetry' | 'cancel'>> = [
      ['uploadFail', 'restart', 'concurrentRetry', 'queryOk'],
      ['unknownSubmit', 'restart', 'retry', 'queryOk'],
      ['reject429', 'retry', 'queryProc', 'restart', 'queryOk'],
      ['reject45000151', 'retry'],
      ['unknownSubmit', 'cancel', 'retry'],
    ]

    for (const seq of sequences) {
      const t = setupManager()
      let activeManager = t.manager
      let jobId = ''
      let expectedMaxSubmits = 0

      for (const step of seq) {
        if (step === 'uploadFail') {
          t.storage.upload.mockRejectedValueOnce(new Error('net'))
          const job = await activeManager.start('sess-1', 'rec-1', credentials)
          jobId = job.id
          await settle(activeManager, jobId)
        } else if (step === 'unknownSubmit') {
          t.service.submit.mockRejectedValueOnce(new Error('lost'))
          const job = await activeManager.start('sess-1', 'rec-1', credentials)
          jobId = job.id
          expectedMaxSubmits++
          await settle(activeManager, jobId)
        } else if (step === 'reject429') {
          t.service.submit.mockResolvedValueOnce({ code: 'HTTP_429' })
          const job = await activeManager.start('sess-1', 'rec-1', credentials)
          jobId = job.id
          expectedMaxSubmits++
          await settle(activeManager, jobId)
        } else if (step === 'reject45000151') {
          t.service.submit.mockResolvedValueOnce({ code: '45000151' })
          const job = await activeManager.start('sess-1', 'rec-1', credentials)
          jobId = job.id
          expectedMaxSubmits++
          await settle(activeManager, jobId)
        } else if (step === 'restart') {
          activeManager.dispose()
          activeManager = t.make()
        } else if (step === 'queryProc') {
          t.service.query.mockResolvedValueOnce({ code: '20000001' })
          await activeManager.query(jobId, credentials)
        } else if (step === 'queryOk') {
          t.service.query.mockResolvedValueOnce({ code: '20000000', raw: rawResult })
          await activeManager.query(jobId, credentials)
        } else if (step === 'cancel') {
          await activeManager.cancel(jobId)
        } else if (step === 'retry') {
          const before = activeManager.list().find(j => j.id === jobId)!
          if (before.status === 'failed' && before.error?.code !== '45000151') {
            expectedMaxSubmits++
            const retried = await activeManager.retry(jobId, credentials)
            expect(retried.id).toBe(jobId)
            expect(retried.attempt).toBe((before.attempt ?? 1) + 1)
            await settle(activeManager, jobId)
          } else if (before.status === 'submission-unknown') {
            const recovered = await activeManager.retry(jobId, credentials)
            expect(recovered.id).toBe(jobId)
            expect(recovered.status).toBe('completed')
          } else {
            await expect(activeManager.retry(jobId, credentials)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
          }
        } else if (step === 'concurrentRetry') {
          expectedMaxSubmits++
          const results = await Promise.allSettled([
            activeManager.retry(jobId, credentials),
            activeManager.retry(jobId, credentials),
          ])
          const fulfilled = results.filter(r => r.status === 'fulfilled')
          const rejected = results.filter(r => r.status === 'rejected')
          expect(fulfilled).toHaveLength(1)
          expect(rejected).toHaveLength(1)
          await settle(activeManager, jobId)
        }
      }
      expect(t.service.submit.mock.calls.length).toBe(expectedMaxSubmits)
      expect(activeManager.list()).toHaveLength(1)
      expect(activeManager.list()[0].id).toBe(jobId)
      expect(activeManager.list()[0].sessionId).toBe('sess-1')
    }
  })

  it('retries failed uploads in place, reusing job.id and sessionId with a new request id', async () => {
    const t = setupManager()
    t.storage.upload.mockRejectedValueOnce(new Error('network reset'))
    const created = await t.manager.start('sess-1', 'rec-1', credentials, false, undefined, {
      source: 'home',
      sourceFileName: '周会 讨论.m4a',
    })
    const failed = await settle(t.manager, created.id)
    expect(failed.status).toBe('failed')
    expect(failed.error?.code).toBe('PREPARE_OR_UPLOAD_FAILED')
    expect(t.service.submit).not.toHaveBeenCalled()

    const retried = await t.manager.retry(created.id, credentials)
    expect(retried.id).toBe(created.id)
    expect(retried.sessionId).toBe('sess-1')
    expect(retried.attempt).toBe(2)
    expect(retried.taskId).not.toBe(created.taskId)

    const queued = await settle(t.manager, created.id)
    expect(queued.status).toBe('queued')
    expect(t.manager.list()).toHaveLength(1)
    expect(t.service.submit).toHaveBeenCalledOnce()

    const completed = await t.manager.query(created.id, credentials)
    expect(completed.status).toBe('completed')
    expect(completed.version?.id).toBe('file-' + created.id)
  })

  it('retries retryable provider rejections (HTTP_429) and blocks non-retryable rejections (45000151)', async () => {
    const t = setupManager()
    t.service.submit.mockResolvedValueOnce({ code: 'HTTP_429' })
    const job = await t.manager.start('sess-1', 'rec-1', credentials)
    const rejected = await settle(t.manager, job.id)
    expect(rejected.status).toBe('failed')
    expect(rejected.error?.code).toBe('HTTP_429')

    await t.manager.retry(job.id, credentials)
    const recovered = await settle(t.manager, job.id)
    expect(recovered.status).toBe('queued')
    expect(t.service.submit).toHaveBeenCalledTimes(2)

    // Non-retryable format rejection must never re-upload or resubmit on retry
    const t2 = setupManager()
    t2.service.submit.mockResolvedValueOnce({ code: '45000151' })
    const bad = await t2.manager.start('sess-1', 'rec-1', credentials)
    await settle(t2.manager, bad.id)
    await expect(t2.manager.retry(bad.id, credentials)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
    expect(t2.storage.upload).toHaveBeenCalledOnce()
    expect(t2.service.submit).toHaveBeenCalledOnce()
  })

  it('queries submission-unknown first on retry and never double-submits', async () => {
    const t = setupManager()
    t.service.submit.mockRejectedValueOnce(new Error('response lost'))
    const job = await t.manager.start('sess-1', 'rec-1', credentials)
    expect((await settle(t.manager, job.id)).status).toBe('submission-unknown')

    // Case 1: query still uncertain -> must reject with SUBMISSION_UNKNOWN and zero extra submit
    t.service.query.mockRejectedValueOnce(new Error('offline'))
    await expect(t.manager.retry(job.id, credentials)).rejects.toMatchObject({ code: 'SUBMISSION_UNKNOWN' })
    expect(t.service.submit).toHaveBeenCalledOnce()

    // Case 2: query succeeds -> recovers completed result without resubmitting
    const recovered = await t.manager.retry(job.id, credentials)
    expect(recovered.status).toBe('completed')
    expect(t.service.submit).toHaveBeenCalledOnce()
    expect(t.storage.remove).toHaveBeenCalledOnce()
  })

  it('enforces cancellation retry boundary based on whether submission was attempted', async () => {
    // Cancelled during upload (never submitted) -> retry is safe and allowed
    const t1 = setupManager()
    t1.storage.upload.mockImplementationOnce(async (_k, _f, signal) => new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    const job1 = await t1.manager.start('sess-1', 'rec-1', credentials)
    for (let i = 0; i < 100 && !t1.storage.upload.mock.calls.length; i++) await new Promise(r => setTimeout(r, 2))
    const cancelledBeforeSubmit = await t1.manager.cancel(job1.id)
    expect(cancelledBeforeSubmit.status).toBe('cancelled')
    expect(cancelledBeforeSubmit.submitAttempted).toBe(false)

    await t1.manager.retry(job1.id, credentials)
    expect((await settle(t1.manager, job1.id)).status).toBe('queued')
    expect(t1.service.submit).toHaveBeenCalledOnce()

    // Cancelled after unknown submit -> retry MUST be blocked to prevent double billing
    const t2 = setupManager()
    t2.service.submit.mockRejectedValueOnce(new Error('lost'))
    const job2 = await t2.manager.start('sess-1', 'rec-1', credentials)
    await settle(t2.manager, job2.id)
    const cancelledAfterSubmit = await t2.manager.cancel(job2.id)
    expect(cancelledAfterSubmit.submitAttempted).toBe(true)
    await expect(t2.manager.retry(job2.id, credentials)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
    expect(t2.service.submit).toHaveBeenCalledOnce()
  })

  it('property: never reports completed before saved and never allows cloud retry on non-retryable/in-progress/unknown states', () => {
    const statuses: FileTaskStatus[] = [
      'preparing', 'uploading', 'submitting', 'submission-unknown', 'queued', 'processing', 'completed', 'failed', 'cancelled',
    ]
    const errorCodes = [undefined, 'PREPARE_OR_UPLOAD_FAILED', 'HTTP_401', 'HTTP_429', '45000002', '45000132', '45000151', 'HTTP_413']
    const nonRetryable = new Set(['45000002', '45000132', '45000151', 'HTTP_413'])

    for (const status of statuses) {
      for (const code of errorCodes) {
        for (const submitAttempted of [false, true, undefined]) {
          for (const saved of [false, true]) {
            for (const sessionExists of [false, true]) {
              const job: FileTask = {
                id: 'job-prop',
                taskId: 'job-prop',
                sessionId: 'sess-1',
                recordingId: 'rec-1',
                createdAt: 1,
                updatedAt: 1,
                status,
                durationMs: 1000,
                sizeBytes: 32044,
                uploadedBytes: 32044,
                objectKey: 'test/job.wav',
                ssdVersion: '200',
                enableDdc: false,
                cleanup: 'done',
                submitAttempted,
                error: code ? { code, message: 'err' } : undefined,
              }
              const stage = resolveTranscribeStage(job, saved, sessionExists)
              const retryable = isRetryableFileTask(job, { saved, sessionExists })

              // Invariant 1: accepted / in-progress / saving never shown as completed
              if (['preparing', 'uploading', 'submitting', 'submission-unknown', 'queued', 'processing'].includes(status)) {
                expect(stage).not.toBe('completed')
                expect(retryable).toBe(false)
              }
              // Invariant 2: completed without saved into existing session is 'saving', not 'completed'
              if (status === 'completed' && !saved && sessionExists) {
                expect(stage).toBe('saving')
                expect(retryable).toBe(true)
              }
              if (status === 'completed' && saved) {
                expect(stage).toBe('completed')
                expect(retryable).toBe(false)
              }
              // Invariant 3: non-retryable provider errors or deleted session never retryable
              if (!sessionExists) {
                expect(retryable).toBe(false)
              }
              if (status === 'failed' && code && nonRetryable.has(code)) {
                expect(retryable).toBe(false)
              }
              // Invariant 4: cancelled after submitAttempted (or unknown legacy) never retryable
              if (status === 'cancelled' && submitAttempted !== false) {
                expect(retryable).toBe(false)
              }
              // Invariant 5: remediation never exposes empty string when error exists
              const info = remediationForJobError(job, saved, sessionExists)
              if (info.remediation !== undefined) {
                expect(info.remediation.trim().length).toBeGreaterThan(0)
              }
            }
          }
        }
      }
    }
  })
})

describe('TOO-803 CLI file staging security and API boundary isolation', () => {
  it('validates local paths, supports Chinese + spaces, and enforces one-time token consumption', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-cli-stage-'))
    roots.push(dir)
    const audioFile = path.join(dir, '客户 沟通 录音.m4a')
    fs.writeFileSync(audioFile, Buffer.from('synthetic-m4a-bytes'))

    const staged = await validateAndStageCliAudioPath(audioFile)
    expect(staged.fileName).toBe('客户 沟通 录音.m4a')
    expect(staged.sizeBytes).toBe(19)

    const consumed = await consumeCliImportToken(staged.token)
    expect(consumed.fileName).toBe('客户 沟通 录音.m4a')
    expect(Buffer.from(consumed.bytes).toString('utf8')).toBe('synthetic-m4a-bytes')
    // Second consumption must fail
    await expect(consumeCliImportToken(staged.token)).rejects.toMatchObject({ code: 'INVALID_FILE' })
    // Source file must remain untouched
    expect(fs.readFileSync(audioFile, 'utf8')).toBe('synthetic-m4a-bytes')

    // Released token cannot be consumed
    const staged2 = await validateAndStageCliAudioPath(audioFile)
    releaseCliImportToken(staged2.token)
    await expect(consumeCliImportToken(staged2.token)).rejects.toMatchObject({ code: 'INVALID_FILE' })

    // Invalid cases
    await expect(validateAndStageCliAudioPath('relative/file.m4a')).rejects.toMatchObject({ code: 'INVALID_FILE' })
    await expect(validateAndStageCliAudioPath(dir)).rejects.toMatchObject({ code: 'INVALID_FILE' })
    await expect(validateAndStageCliAudioPath(path.join(dir, 'missing.m4a'))).rejects.toMatchObject({ code: 'INVALID_FILE' })
    const txtFile = path.join(dir, 'notes.txt')
    fs.writeFileSync(txtFile, 'hello')
    await expect(validateAndStageCliAudioPath(txtFile)).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    const emptyFile = path.join(dir, 'empty.m4a')
    fs.writeFileSync(emptyFile, '')
    await expect(validateAndStageCliAudioPath(emptyFile)).rejects.toMatchObject({ code: 'DURATION_EXCEEDED' })
  })

  it('keeps external Open API handler strictly isolated from private CLI transcribe routes', async () => {
    const routes: Array<[string, string, string?]> = [
      ['POST', '/api/v1/transcribe/submit', JSON.stringify({ filePath: '/tmp/foo.m4a' })],
      ['GET', '/api/v1/transcribe/tasks'],
      ['GET', '/api/v1/transcribe/tasks/task-1'],
      ['POST', '/api/v1/transcribe/tasks/task-1/retry', '{}'],
    ]
    for (const [method, url, body] of routes) {
      const { req, res, result } = fakeReqRes(method, url, body)
      await handleMeetingRequest(req, res)
      expect(result().status).toBe(404)
    }

    // Private CLI router validates and rejects malformed submit body with coded 400
    const bad = fakeReqRes('POST', '/api/v1/transcribe/submit', '{not-json')
    await handleCliRequest(bad.req, bad.res)
    expect(bad.result().status).toBe(400)
    expect(JSON.parse(bad.result().body).code).toBe('INVALID_ARGUMENT')
  })

  it('classifies Electron IPC wrapped errors into stable codes', () => {
    const err = new Error("Error invoking remote method 'file-tasks:start': Error: 请先配置会后转写的私有对象存储")
    expect(classifyThrownError(err).code).toBe('MISSING_STORAGE_CONFIG')
    expect(classifyThrownError(new TranscribeError('MISSING_VOLC_CREDENTIALS', '缺少凭据')).httpStatus).toBe(412)
  })

  it('enforces F06 (deleted session), F08 (missing credentials on query), F09 (list error propagation), and F11 (home task filtering)', async () => {
    const prevElectron = (globalThis as { window?: { electronAPI?: unknown } }).window?.electronAPI
    const prevWindow = (globalThis as { window?: unknown }).window
    const retrySpy = vi.fn()
    const querySpy = vi.fn()
    let listImpl: () => Promise<FileTask[]> = async () => []

    const mockApi = {
      fileTasks: {
        settings: async () => ({ configured: true }),
        list: () => listImpl(),
        query: querySpy,
        retry: retrySpy,
      },
    }
    ;(globalThis as { window?: unknown }).window = { ...(prevWindow as object || {}), electronAPI: mockApi }
    useSessionStore.setState({ sessions: [] })
    useFileTaskStore.setState({ jobs: [], error: '', ingestionErrors: {} })
    useSettingsStore.setState(state => ({
      ...state,
      settings: { ...state.settings, providerConfigs: { volc: {} } },
    }))

    try {
      // F09: listTranscribeTasks propagates IPC/disk errors instead of returning empty cache
      listImpl = async () => { throw new Error('文件任务索引损坏') }
      await expect(listTranscribeTasks()).rejects.toThrow('文件任务索引损坏')

      // F08: queryTranscribeTask throws MISSING_VOLC_CREDENTIALS when credentials are missing for active task
      const queuedJob: FileTask = {
        id: 'job-queued',
        taskId: 'job-queued',
        sessionId: 'sess-a',
        recordingId: 'sess-a',
        createdAt: 100,
        updatedAt: 100,
        status: 'queued',
        durationMs: 1000,
        sizeBytes: 32044,
        uploadedBytes: 32044,
        objectKey: 'test/q.wav',
        ssdVersion: '200',
        enableDdc: false,
        cleanup: 'pending',
      }
      listImpl = async () => [queuedJob]
      await expect(queryTranscribeTask('job-queued')).rejects.toMatchObject({ code: 'MISSING_VOLC_CREDENTIALS' })
      expect(querySpy).not.toHaveBeenCalled()

      // F06: retryTranscribeTask refuses to resubmit failed task when source session was deleted
      useSettingsStore.setState(state => ({
        ...state,
        volcCredentialsLoading: false,
        settings: { ...state.settings, providerConfigs: { volc: { apiKey: 'synthetic-key' } } },
      }))
      const failedDeletedJob: FileTask = {
        ...queuedJob,
        id: 'job-failed-deleted',
        taskId: 'job-failed-deleted',
        status: 'failed',
        error: { code: 'PREPARE_OR_UPLOAD_FAILED', message: 'upload err' },
        cleanup: 'done',
      }
      listImpl = async () => [failedDeletedJob]
      expect(isRetryableFileTask(failedDeletedJob, { saved: false, sessionExists: false })).toBe(false)
      await expect(retryTranscribeTask('job-failed-deleted')).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
      expect(retrySpy).not.toHaveBeenCalled()

      // F11: selectHomeVisibleTasks keeps all active/failed tasks + up to 3 completed tasks in O(J + S)
      const doneJobs: FileTask[] = Array.from({ length: 5 }, (_, idx) => ({
        ...queuedJob,
        id: `done-${idx}`,
        taskId: `done-${idx}`,
        sessionId: `sess-${idx}`,
        recordingId: `sess-${idx}`,
        status: 'completed',
        cleanup: 'done',
        version: { id: `file-done-${idx}`, kind: 'post-meeting', createdAt: 1, text: 'ok', segments: [], speakers: [] },
      }))
      const sessions = doneJobs.map(j => ({
        id: j.sessionId,
        title: j.sessionId,
        date: '2026-12-20',
        time: '00:00',
        createdAt: 1,
        updatedAt: 1,
        transcript: 'ok',
        versions: [j.version!],
      }))
      const visible = selectHomeVisibleTasks([queuedJob, ...doneJobs], sessions)
      expect(visible.map(j => j.id)).toEqual(['job-queued', 'done-0', 'done-1', 'done-2'])
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: { electronAPI?: unknown } }).window = prevWindow as { electronAPI?: unknown }
        if (prevElectron !== undefined) (globalThis as { window: { electronAPI?: unknown } }).window.electronAPI = prevElectron
      }
    }
  })

  it('Round 2 regressions: SHA-256 staging, sibling recordingId retry lock, import reservations, audioAvailable, structured IPC, and ingestion error cleanup', async () => {
    // F02: two files with identical filename & byte length but different bytes produce different SHA-256 digests
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-sha-a-'))
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-sha-b-'))
    roots.push(dirA, dirB)
    const fileA = path.join(dirA, 'same.wav')
    const fileB = path.join(dirB, 'same.wav')
    fs.writeFileSync(fileA, Buffer.from('AAAA1111BBBB2222'))
    fs.writeFileSync(fileB, Buffer.from('CCCC3333DDDD4444'))
    const stagedA = await validateAndStageCliAudioPath(fileA)
    const stagedB = await validateAndStageCliAudioPath(fileB)
    expect(stagedA.sizeBytes).toBe(stagedB.sizeBytes)
    expect(stagedA.contentSha256).not.toBe(stagedB.contentSha256)
    releaseCliImportToken(stagedA.token)
    releaseCliImportToken(stagedB.token)

    // F03: two DIFFERENT failed task IDs sharing the same recordingId cannot race into two active submissions
    const t = setupManager()
    t.storage.upload.mockRejectedValueOnce(new Error('fail-A'))
    const jobA = await t.manager.start('sess-1', 'rec-1', credentials)
    await settle(t.manager, jobA.id)
    t.storage.upload.mockRejectedValueOnce(new Error('fail-B'))
    t.storage.remove.mockRejectedValueOnce(new Error('cleanup-B-failed'))
    const jobB = await t.manager.start('sess-1', 'rec-1', credentials)
    const failedB = await settle(t.manager, jobB.id)
    expect(failedB.cleanup).toBe('failed')

    let releaseCleanupB!: () => void
    t.storage.remove.mockImplementationOnce(() => new Promise<void>(resolve => { releaseCleanupB = resolve }))
    const retryB = t.manager.retry(jobB.id, credentials)
    await expect(t.manager.retry(jobA.id, credentials)).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
    releaseCleanupB()
    await retryB
    await settle(t.manager, jobB.id)
    expect(t.service.submit).toHaveBeenCalledOnce()

    // F04: reserveImport persists sessionId across restarts, rejects mismatched fingerprint, clears on start()
    const tRes = setupManager()
    const r1 = tRes.manager.reserveImport('idem-crash', 'sha256:fp1', 'sess-reserved-1')
    expect(r1.sessionId).toBe('sess-reserved-1')
    await expect(Promise.resolve().then(() => tRes.manager.reserveImport('idem-crash', 'sha256:fp2', 'sess-other')))
      .rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
    tRes.manager.dispose()
    const reloaded = tRes.make()
    const r2 = reloaded.reserveImport('idem-crash', 'sha256:fp1', 'sess-new-attempt')
    expect(r2.sessionId).toBe('sess-reserved-1')
    const started = await reloaded.start('sess-reserved-1', 'rec-1', credentials, false, undefined, {
      idempotencyKey: 'idem-crash',
      sourceFingerprint: 'sha256:fp1',
    })
    await settle(reloaded, started.id)
    const r3 = reloaded.reserveImport('idem-crash', 'sha256:fp1', 'sess-third')
    expect(r3.existingTask?.id).toBe(started.id)

    // F09 & F10: deleted local original audio sets transient audioAvailable=false (not persisted to JSON) and blocks cloud retry
    const tAudio = setupManager()
    tAudio.storage.upload.mockRejectedValueOnce(new Error('net'))
    const failedJob = await tAudio.manager.start('sess-1', 'rec-1', credentials)
    await settle(tAudio.manager, failedJob.id)
    // Plant both legacy and attempt WAV files to verify single-pass O(N) constructor cleanup
    fs.writeFileSync(path.join(tAudio.jobsDir, `${failedJob.id}.wav`), 'stale')
    fs.writeFileSync(path.join(tAudio.jobsDir, `${failedJob.id}-a2.wav`), 'stale')
    tAudio.store.remove('rec-1')
    tAudio.manager.dispose()
    const afterAudioDelete = tAudio.make()
    expect(fs.existsSync(path.join(tAudio.jobsDir, `${failedJob.id}.wav`))).toBe(false)
    expect(fs.existsSync(path.join(tAudio.jobsDir, `${failedJob.id}-a2.wav`))).toBe(false)
    const snap = afterAudioDelete.list().find(j => j.id === failedJob.id)!
    expect(snap.audioAvailable).toBe(false)
    const persistedJson = fs.readFileSync(path.join(tAudio.jobsDir, `${failedJob.id}.json`), 'utf8')
    expect(persistedJson).not.toContain('audioAvailable')
    expect(isRetryableFileTask(snap, { saved: false, sessionExists: true })).toBe(false)
    expect(remediationForJobError(snap, false, true).errorCode).toBe('AUDIO_MISSING')
    await expect(afterAudioDelete.retry(failedJob.id, credentials)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
    // Completed but unsaved task MUST remain locally retryable even when audioAvailable is false
    expect(isRetryableFileTask({ ...snap, status: 'completed' }, { saved: false, sessionExists: true })).toBe(true)

    // F06 & F07: structured IPC preserves TASK_NOT_RETRYABLE on 45000151 AND listTranscribeTasks clears stale ingestionErrors
    const prevWindow = (globalThis as { window?: unknown }).window
    const mutateSpy = vi.spyOn(sessionRepository, 'mutateDurable').mockImplementation(async (sessionId, updater) => {
      const sessions = useSessionStore.getState().sessions.map(s => (s.id === sessionId ? { ...s, ...updater(s) } : s))
      return sessions
    })
    try {
      const doneJob: FileTask = {
        id: 'job-ingest-recover',
        taskId: 'job-ingest-recover',
        sessionId: 'sess-ingest',
        recordingId: 'sess-ingest',
        createdAt: 100,
        updatedAt: 100,
        status: 'completed',
        durationMs: 1000,
        sizeBytes: 32044,
        uploadedBytes: 32044,
        objectKey: 'test/ok.wav',
        ssdVersion: '200',
        enableDdc: false,
        cleanup: 'done',
        audioAvailable: true,
        version: { id: 'file-job-ingest-recover', kind: 'post-meeting', createdAt: 101, text: '已恢复文本', segments: [], speakers: [] },
      }
      const structuredRetryError = await wrapStructuredIpc(() => {
        throw new TranscribeError('TASK_NOT_RETRYABLE', '服务无法处理音频格式')
      })
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWindow as object || {}),
        electronAPI: {
          fileTasks: {
            settings: async () => ({ configured: true }),
            list: async () => [doneJob],
            query: async () => doneJob,
            retry: async () => {
              if (!structuredRetryError.__deliveOk) throw structuredRetryError.error
              return doneJob
            },
          },
        },
      }
      // F06: fileTaskApi().retry must throw TASK_NOT_RETRYABLE (NOT UNSUPPORTED_FORMAT!)
      await expect(fileTaskApi().retry!('any', credentials)).rejects.toMatchObject({
        code: 'TASK_NOT_RETRYABLE',
        message: '服务无法处理音频格式',
      })

      // F07: stale SAVE_PENDING ingestionError must be cleared once listTranscribeTasks ingests successfully
      useSessionStore.setState({
        sessions: [{
          id: 'sess-ingest',
          title: '恢复测试',
          date: '2026-12-20',
          time: '00:00',
          createdAt: 1,
          updatedAt: 1,
          transcript: '',
        }],
      })
      useFileTaskStore.setState({
        jobs: [doneJob],
        error: '',
        ingestionErrors: { 'job-ingest-recover': '会后稿待保存到会议；结果已保留，请恢复存储后重试' },
      })
      const listed = await listTranscribeTasks()
      expect(listed.total).toBe(1)
      expect(listed.tasks).toHaveLength(1)
      expect(listed.tasks[0].stage).toBe('completed')
      expect(listed.tasks[0].saved).toBe(true)
      expect(listed.tasks[0].errorCode).toBeUndefined()
      expect(useFileTaskStore.getState().ingestionErrors['job-ingest-recover']).toBeUndefined()
    } finally {
      mutateSpy.mockRestore()
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('Round 3 regressions: transactional disk writes, recording block integrity, trailing-space paths, backup restore block, session upsert, reservation durability, oversized pre-check, and fresh task query', async () => {
    // F01: Disk write failure on start(), reservation cleanup, and retry() never leaves orphan preparing jobs
    const tDisk = setupManager()
    fs.chmodSync(tDisk.jobsDir, 0o500)
    try {
      await expect(tDisk.manager.start('sess-1', 'rec-1', credentials, false, undefined, {
        idempotencyKey: 'disk-fail-start',
        sourceFingerprint: 'sha256:df1',
      })).rejects.toThrow()
      expect(tDisk.manager.list()).toHaveLength(0)
    } finally {
      fs.chmodSync(tDisk.jobsDir, 0o700)
    }
    // Once disk recovers, start() succeeds immediately without restart, even if reservation cleanup fails!
    tDisk.manager.reserveImport('disk-fail-start', 'sha256:df1', 'sess-1')
    const blockerTmp = path.join(tDisk.jobsDir, 'import-reservations.json.tmp')
    fs.mkdirSync(blockerTmp)
    tDisk.storage.upload.mockRejectedValueOnce(new Error('first-upload-fail'))
    const created = await tDisk.manager.start('sess-1', 'rec-1', credentials, false, undefined, {
      idempotencyKey: 'disk-fail-start',
      sourceFingerprint: 'sha256:df1',
    })
    fs.rmSync(blockerTmp, { recursive: true, force: true })
    const failed = await settle(tDisk.manager, created.id)
    expect(failed.status).toBe('failed')
    expect(failed.attempt).toBe(1)

    // Disk write failure on retry() leaves the original failed task untouched & retryable after disk recovers
    fs.chmodSync(tDisk.jobsDir, 0o500)
    try {
      await expect(tDisk.manager.retry(created.id, credentials)).rejects.toThrow()
      const stillFailed = tDisk.manager.getById(created.id)!
      expect(stillFailed.status).toBe('failed')
      expect(stillFailed.attempt).toBe(1)
    } finally {
      fs.chmodSync(tDisk.jobsDir, 0o700)
    }
    const retriedOk = await tDisk.manager.retry(created.id, credentials)
    expect(retriedOk.attempt).toBe(2)
    expect((await settle(tDisk.manager, created.id)).status).toBe('queued')

    // F03: Multi-block recording with legitimate silence gap passes; removing head/middle/tail block blocks retry with zero uploads
    const tInt = setupManager()
    tInt.store.begin('rec-3blocks')
    const pcm1s = new Int16Array(16000).fill(300).buffer
    tInt.store.append('rec-3blocks', { startMs: 0, sampleRate: 16000, tracks: { mix: pcm1s } })
    tInt.store.append('rec-3blocks', { startMs: 1500, sampleRate: 16000, tracks: { mix: pcm1s } }) // legitimate 500ms silence gap
    tInt.store.append('rec-3blocks', { startMs: 2500, sampleRate: 16000, tracks: { mix: pcm1s } })
    tInt.store.finish('rec-3blocks', false)
    tInt.storage.upload.mockRejectedValueOnce(new Error('upload-net'))
    const multiJob = await tInt.manager.start('sess-3', 'rec-3blocks', credentials)
    await settle(tInt.manager, multiJob.id)
    const recDir = path.join(tInt.store.directory, 'rec-3blocks')
    for (const blockIdx of ['0', '1', '2']) {
      const src = path.join(recDir, blockIdx)
      const bak = path.join(tInt.root, `bak-${blockIdx}`)
      fs.renameSync(src, bak)
      expect(() => tInt.store.read('rec-3blocks')).toThrow(/分片缺失|损坏/)
      // F07: list() and getById() agree on audioAvailable (index-existence semantics), while retry() authoritatively rejects damaged blocks
      expect(tInt.manager.list().find(j => j.id === multiJob.id)?.audioAvailable).toBe(tInt.manager.getById(multiJob.id)?.audioAvailable)
      await expect(tInt.manager.retry(multiJob.id, credentials)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
      fs.renameSync(bak, src)
    }
    expect(tInt.storage.upload).toHaveBeenCalledOnce()
    expect(tInt.service.submit).not.toHaveBeenCalled()
    // Once intact (with legitimate silence gap), retry succeeds!
    expect(tInt.manager.getById(multiJob.id)?.audioAvailable).toBe(true)
    await tInt.manager.retry(multiJob.id, credentials)
    expect((await settle(tInt.manager, multiJob.id)).status).toBe('queued')
    expect(tInt.service.submit).toHaveBeenCalledOnce()

    // F04: Trailing-space filename must NOT be trimmed into uploading a different sibling file
    const spDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-space-'))
    roots.push(spDir)
    const normalFile = path.join(spDir, '会议录音.m4a')
    const trailingSpaceFile = path.join(spDir, '会议录音.m4a ')
    fs.writeFileSync(normalFile, 'NORMAL_AUDIO_BYTES')
    fs.writeFileSync(trailingSpaceFile, 'DIFFERENT_TRAILING_SPACE_BYTES')
    await expect(validateAndStageCliAudioPath(trailingSpaceFile)).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })

    // F06: Reservation older than 24h is preserved if its recording exists; corrupt reservation file fails fast
    const tDur = setupManager()
    tDur.manager.reserveImport('old-key', 'sha256:oldfp', 'rec-1')
    const resPath = path.join(tDur.jobsDir, 'import-reservations.json')
    const aged = JSON.parse(fs.readFileSync(resPath, 'utf8'))
    aged[0].createdAt = Date.now() - 48 * 60 * 60 * 1000
    fs.writeFileSync(resPath, JSON.stringify(aged))
    tDur.manager.dispose()
    const reloadedDur = tDur.make()
    expect(reloadedDur.reserveImport('old-key', 'sha256:oldfp', 'sess-new').sessionId).toBe('rec-1')
    fs.writeFileSync(resPath, '{corrupt-json')
    reloadedDur.dispose()
    const corruptMgr = tDur.make()
    expect(() => corruptMgr.reserveImport('any-key', 'sha256:any', 'sess-x')).toThrow(/导入预留索引/)

    // F02 & F05: sessionRepository write block during backup restore & upsert semantics in addCompletedSession
    sessionRepository.setWritesBlocked(true)
    try {
      await expect(sessionRepository.addCompletedSession({
        id: 'sess-blocked',
        title: 't',
        date: '2026-12-20',
        time: '00:00',
        createdAt: 1,
        updatedAt: 1,
        transcript: '',
      })).rejects.toThrow(/正在恢复备份/)
      await expect(sessionRepository.mutateDurable('sess-blocked', () => ({ title: 'x' }))).rejects.toThrow(/正在恢复备份/)
    } finally {
      sessionRepository.setWritesBlocked(false)
    }

    // F07: Oversized file (>512 MiB) is rejected BEFORE calling arrayBuffer() or hashing
    const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(0))
    const hugeFakeFile = {
      name: 'huge.mp4',
      type: 'video/mp4',
      size: 600 * 1024 * 1024,
      arrayBuffer: arrayBufferSpy,
    } as unknown as File
    await expect(submitVolcAudioFile(hugeFakeFile, { source: 'file' })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // F08: queryTranscribeTask returns fresh main-process snapshot even when store had stale queued snapshot and list() fails
    const prevWindow = (globalThis as { window?: unknown }).window
    try {
      const staleJob: FileTask = {
        id: 'job-fresh-1',
        taskId: 'job-fresh-1',
        sessionId: 'sess-fresh',
        recordingId: 'sess-fresh',
        createdAt: 100,
        updatedAt: 100,
        status: 'queued',
        durationMs: 1000,
        sizeBytes: 32044,
        uploadedBytes: 32044,
        objectKey: 'test/f.wav',
        ssdVersion: '200',
        enableDdc: false,
        cleanup: 'pending',
        audioAvailable: true,
      }
      const freshDone: FileTask = {
        ...staleJob,
        updatedAt: 200,
        status: 'completed',
        cleanup: 'done',
        version: { id: 'file-job-fresh-1', kind: 'post-meeting', createdAt: 200, text: '最新结果', segments: [], speakers: [] },
      }
      useSettingsStore.setState(state => ({
        ...state,
        volcCredentialsLoading: false,
        settings: { ...state.settings, providerConfigs: { volc: { apiKey: 'synthetic-key' } } },
      }))
      useSessionStore.setState({
        sessions: [{
          id: 'sess-fresh',
          title: '新鲜度测试',
          date: '2026-12-20',
          time: '00:00',
          createdAt: 1,
          updatedAt: 1,
          transcript: '',
          versions: [freshDone.version!],
        }],
      })
      useFileTaskStore.setState({ jobs: [staleJob], error: '', ingestionErrors: {} })
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWindow as object || {}),
        electronAPI: {
          fileTasks: {
            settings: async () => ({ configured: true }),
            list: async () => { throw new Error('list should not be needed or regress state') },
            get: async () => staleJob,
            query: async () => freshDone,
          },
        },
      }
      const view = await queryTranscribeTask('job-fresh-1')
      expect(view.stage).toBe('completed')
      expect(view.saved).toBe(true)
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('Round 4 regressions: cancel during signedUrl, transactional reserveImport, cancel after 45000151, interrupted recording resume, and O(1) list', async () => {
    // F01: Cancel arriving during async signedUrl() MUST prevent billed submit, clean up temp object, and stay retryable
    const tSign = setupManager()
    let releaseSignedUrl!: (url: string) => void
    tSign.storage.signedUrl.mockImplementationOnce(() => new Promise<string>(resolve => { releaseSignedUrl = resolve }))
    const jobSign = await tSign.manager.start('sess-1', 'rec-1', credentials)
    for (let i = 0; i < 100 && !tSign.storage.signedUrl.mock.calls.length; i++) await new Promise(r => setTimeout(r, 2))
    const cancelPromise = tSign.manager.cancel(jobSign.id)
    releaseSignedUrl('https://fixture.invalid/should-not-submit')
    const cancelled = await cancelPromise
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.submitAttempted).toBe(false)
    expect(cancelled.cleanup).toBe('done')
    expect(tSign.service.submit).not.toHaveBeenCalled()
    expect(tSign.storage.remove).toHaveBeenCalledOnce()
    // Safe to retry after pre-submit cancel
    const retriedAfterCancel = await tSign.manager.retry(jobSign.id, credentials)
    expect(retriedAfterCancel.attempt).toBe(2)
    expect((await settle(tSign.manager, jobSign.id)).status).toBe('queued')
    expect(tSign.service.submit).toHaveBeenCalledOnce()

    // F02: RecordingStore.resume() completes an interrupted recording in-place on the exact same ID without losing committed blocks
    const tResume = setupManager()
    tResume.store.begin('rec-resume')
    const pcm2s = new Int16Array(32000).fill(400).buffer
    tResume.store.append('rec-resume', { startMs: 0, sampleRate: 16000, tracks: { mix: pcm2s } })
    const interrupted = tResume.store.finish('rec-resume', true)
    expect(interrupted.status).toBe('interrupted')
    expect(interrupted.blocks).toHaveLength(1)
    // Reopen store (simulating restart) and resume appending remaining block
    const reopenedStore = new RecordingStore(tResume.store.directory)
    const resumed = reopenedStore.resume('rec-resume')
    expect(resumed.status).toBe('recording')
    expect(resumed.blocks).toHaveLength(1)
    reopenedStore.append('rec-resume', { startMs: 2000, sampleRate: 16000, tracks: { mix: pcm2s } })
    const completedRec = reopenedStore.finish('rec-resume', false)
    expect(completedRec.status).toBe('completed')
    expect(completedRec.blocks).toHaveLength(2)
    expect(completedRec.durationMs).toBe(4000)
    expect(reopenedStore.read('rec-resume').blocks).toHaveLength(2)

    // F04: reserveImport() failure must NOT leave unpersisted reservation in memory; recovery persists across restart
    const tResTx = setupManager()
    fs.chmodSync(tResTx.jobsDir, 0o500)
    try {
      expect(() => tResTx.manager.reserveImport('tx-key', 'sha256:txfp', 'sess-tx-1')).toThrow()
    } finally {
      fs.chmodSync(tResTx.jobsDir, 0o700)
    }
    const persistedRes = tResTx.manager.reserveImport('tx-key', 'sha256:txfp', 'sess-tx-2')
    expect(persistedRes.sessionId).toBe('sess-tx-2')
    tResTx.manager.dispose()
    const reloadedResMgr = tResTx.make()
    expect(reloadedResMgr.reserveImport('tx-key', 'sha256:txfp', 'sess-tx-3').sessionId).toBe('sess-tx-2')

    // F05: Delayed cancel confirmation arriving as/after server returns non-retryable 45000151 MUST NOT turn it retryable!
    const tCancelReject = setupManager()
    let releaseSubmit!: (reply: { code: string }) => void
    tCancelReject.service.submit.mockImplementationOnce(() => new Promise(resolve => { releaseSubmit = resolve }))
    const rejJob = await tCancelReject.manager.start('sess-1', 'rec-1', credentials)
    for (let i = 0; i < 100 && !tCancelReject.service.submit.mock.calls.length; i++) await new Promise(r => setTimeout(r, 2))
    const cancelDuringSubmit = tCancelReject.manager.cancel(rejJob.id)
    releaseSubmit({ code: '45000151' })
    const finalRej = await cancelDuringSubmit
    expect(finalRej.status).toBe('failed')
    expect(finalRej.error?.code).toBe('45000151')
    expect(isRetryableFileTask(finalRej, { saved: false, sessionExists: true })).toBe(false)
    await expect(tCancelReject.manager.retry(rejJob.id, credentials)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
    // Also calling cancel() again on an already-failed 45000151 task must preserve failed + 45000151
    const cancelAfterFailed = await tCancelReject.manager.cancel(rejJob.id)
    expect(cancelAfterFailed.status).toBe('failed')
    expect(cancelAfterFailed.error?.code).toBe('45000151')

    // F01 (Round 5): Crashed process leaving a stale pending/ directory does NOT block RecordingStore.resume()
    const tCrashPending = setupManager()
    tCrashPending.store.begin('rec-crash-pending')
    tCrashPending.store.append('rec-crash-pending', { startMs: 0, sampleRate: 16000, tracks: { mix: pcm2s } })
    fs.mkdirSync(path.join(tCrashPending.store.directory, 'rec-crash-pending', 'pending'), { recursive: true })
    fs.writeFileSync(path.join(tCrashPending.store.directory, 'rec-crash-pending', 'pending', 'mix.wav'), 'uncommitted')
    const recoveredAfterCrash = new RecordingStore(tCrashPending.store.directory)
    expect(recoveredAfterCrash.read('rec-crash-pending').status).toBe('interrupted')
    recoveredAfterCrash.resume('rec-crash-pending')
    recoveredAfterCrash.append('rec-crash-pending', { startMs: 2000, sampleRate: 16000, tracks: { mix: pcm2s } })
    const completedAfterPending = recoveredAfterCrash.finish('rec-crash-pending', false)
    expect(completedAfterPending.status).toBe('completed')
    expect(completedAfterPending.blocks).toHaveLength(2)

    // F05 (Round 5): findPendingReservation locates unfinished reservation by fingerprint and clears once task starts
    const tPend = setupManager()
    tPend.manager.reserveImport('home-pending-k1', 'sha256:pend1', 'rec-1')
    expect(tPend.manager.findPendingReservation('sha256:pend1')).toEqual({ idempotencyKey: 'home-pending-k1', sessionId: 'rec-1' })
    const startedPend = await tPend.manager.start('sess-pend', 'rec-1', credentials, false, undefined, {
      idempotencyKey: 'home-pending-k1',
      sourceFingerprint: 'sha256:pend1',
    })
    await settle(tPend.manager, startedPend.id)
    expect(tPend.manager.findPendingReservation('sha256:pend1')).toBeNull()

    // F06 (Round 5): submission-unknown with deleted local audio keeps query-first remediation instead of suggesting re-import
    const unknownNoAudio: FileTask = {
      id: 'job-unk-no-audio',
      taskId: 'job-unk-no-audio',
      sessionId: 'sess-1',
      recordingId: 'rec-1',
      createdAt: 1,
      updatedAt: 1,
      status: 'submission-unknown',
      durationMs: 1000,
      sizeBytes: 32044,
      uploadedBytes: 32044,
      objectKey: 'test/u.wav',
      ssdVersion: '200',
      enableDdc: false,
      cleanup: 'pending',
      submitAttempted: true,
      audioAvailable: false,
      error: { code: 'SUBMIT_UNKNOWN', message: '提交响应未知' },
    }
    const unkRem = remediationForJobError(unknownNoAudio, false, true)
    expect(unkRem.errorCode).toBe('SUBMIT_UNKNOWN')
    expect(unkRem.remediation).toContain('查询')
    expect(unkRem.remediation).toContain('请勿重复提交')

    // F03 (Round 5): Deleting session while S3 cleanup is running during retryTranscribeTask MUST block api.retry()
    const prevWinR5 = (globalThis as { window?: unknown }).window
    try {
      let resolveCleanup!: (job: FileTask) => void
      const retryApiSpy = vi.fn()
      const failedWithCleanup: FileTask = {
        id: 'job-del-race',
        taskId: 'job-del-race',
        sessionId: 'sess-del-race',
        recordingId: 'sess-del-race',
        createdAt: 1,
        updatedAt: 1,
        status: 'failed',
        durationMs: 1000,
        sizeBytes: 32044,
        uploadedBytes: 32044,
        objectKey: 'test/d.wav',
        ssdVersion: '200',
        enableDdc: false,
        cleanup: 'failed',
        audioAvailable: true,
        error: { code: 'PREPARE_OR_UPLOAD_FAILED', message: 'net' },
      }
      useSettingsStore.setState(state => ({
        ...state,
        volcCredentialsLoading: false,
        settings: { ...state.settings, providerConfigs: { volc: { apiKey: 'synthetic-key' } } },
      }))
      useSessionStore.setState({
        sessions: [{
          id: 'sess-del-race',
          title: '待删会议',
          date: '2026-12-20',
          time: '00:00',
          createdAt: 1,
          updatedAt: 1,
          transcript: '',
          audioRecordingId: 'sess-del-race',
        }],
      })
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinR5 as object || {}),
        electronAPI: {
          fileTasks: {
            settings: async () => ({ configured: true }),
            get: async () => failedWithCleanup,
            list: async () => [failedWithCleanup],
            cleanup: () => new Promise<FileTask>(resolve => { resolveCleanup = resolve }),
            retry: retryApiSpy,
          },
        },
      }
      const retryRace = retryTranscribeTask('job-del-race')
      for (let i = 0; i < 50 && !resolveCleanup; i++) await new Promise(r => setTimeout(r, 2))
      // User deletes session while cleanup is in flight
      useSessionStore.setState({ sessions: [] })
      resolveCleanup({ ...failedWithCleanup, cleanup: 'done' })
      await expect(retryRace).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
      expect(retryApiSpy).not.toHaveBeenCalled()
    } finally {
      if (prevWinR5 === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWinR5
    }

    // F08 (Round 5): Non-empty list() with 2 tasks on a multi-block recording performs ZERO block-dir readdirSync and deduplicates index.json stat
    const tPerf = setupManager()
    tPerf.storage.upload.mockRejectedValueOnce(new Error('fail1'))
    const pJob1 = await tPerf.manager.start('sess-p1', 'rec-1', credentials)
    await settle(tPerf.manager, pJob1.id)
    const pJob2 = await tPerf.manager.start('sess-p2', 'rec-1', credentials)
    await settle(tPerf.manager, pJob2.id)
    const readdirSpy = vi.spyOn(fs, 'readdirSync')
    const existsSpy = vi.spyOn(fs, 'existsSync')
    try {
      const listed = tPerf.manager.list()
      expect(listed).toHaveLength(2)
      const recDirReads = readdirSpy.mock.calls.filter(([p]) => String(p).startsWith(tPerf.store.directory))
      expect(recDirReads).toHaveLength(0)
      const indexStats = existsSpy.mock.calls.filter(([p]) => String(p) === path.join(tPerf.store.directory, 'rec-1', 'index.json'))
      expect(indexStats).toHaveLength(1)
    } finally {
      readdirSpy.mockRestore()
      existsSpy.mockRestore()
    }
  })

  it('Round 6 regressions: backup restore during cleanup, in-progress retry never calls cleanup, concurrent ingestion errors preserved, and unified extension validation', async () => {
    const prevWinR6 = (globalThis as { window?: unknown }).window
    try {
      // F03: Retrying an in-progress task with cleanup='pending' MUST return TASK_IN_PROGRESS and NEVER call cleanup() or retry()
      const cleanupSpy = vi.fn()
      const retrySpy = vi.fn()
      const uploadingJob: FileTask = {
        id: 'job-in-progress',
        taskId: 'job-in-progress',
        sessionId: 'sess-prog',
        recordingId: 'sess-prog',
        createdAt: 1,
        updatedAt: 1,
        status: 'uploading',
        durationMs: 1000,
        sizeBytes: 32044,
        uploadedBytes: 16000,
        objectKey: 'test/p.wav',
        ssdVersion: '200',
        enableDdc: false,
        cleanup: 'pending',
        audioAvailable: true,
      }
      useSettingsStore.setState(state => ({
        ...state,
        volcCredentialsLoading: false,
        settings: { ...state.settings, providerConfigs: { volc: { apiKey: 'synthetic-key' } } },
      }))
      useSessionStore.setState({
        sessions: [{
          id: 'sess-prog',
          title: '进行中会议',
          date: '2026-12-20',
          time: '00:00',
          createdAt: 1,
          updatedAt: 1,
          transcript: '',
          audioRecordingId: 'sess-prog',
        }],
      })
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinR6 as object || {}),
        electronAPI: {
          fileTasks: {
            settings: async () => ({ configured: true }),
            get: async () => uploadingJob,
            list: async () => [uploadingJob],
            cleanup: cleanupSpy,
            retry: retrySpy,
          },
        },
      }
      await expect(retryTranscribeTask('job-in-progress')).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
      expect(cleanupSpy).not.toHaveBeenCalled()
      expect(retrySpy).not.toHaveBeenCalled()

      // F02: Backup restore starting while S3 cleanup is running MUST block api.retry() with LIBRARY_UNAVAILABLE
      let resolveCleanupForRestore!: (job: FileTask) => void
      const failedCleanupJob: FileTask = {
        ...uploadingJob,
        id: 'job-restore-race',
        taskId: 'job-restore-race',
        status: 'failed',
        cleanup: 'failed',
        error: { code: 'PREPARE_OR_UPLOAD_FAILED', message: 'net' },
      }
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinR6 as object || {}),
        electronAPI: {
          fileTasks: {
            settings: async () => ({ configured: true }),
            get: async () => failedCleanupJob,
            list: async () => [failedCleanupJob],
            cleanup: () => new Promise<FileTask>(resolve => { resolveCleanupForRestore = resolve }),
            retry: retrySpy,
          },
        },
      }
      const restoreRacePromise = retryTranscribeTask('job-restore-race')
      for (let i = 0; i < 50 && !resolveCleanupForRestore; i++) await new Promise(r => setTimeout(r, 2))
      sessionRepository.setWritesBlocked(true)
      try {
        resolveCleanupForRestore({ ...failedCleanupJob, cleanup: 'done' })
        await expect(restoreRacePromise).rejects.toMatchObject({ code: 'LIBRARY_UNAVAILABLE' })
        expect(retrySpy).not.toHaveBeenCalled()
      } finally {
        sessionRepository.setWritesBlocked(false)
      }

      // F06: Concurrent completions (A fails ingestion, B succeeds ingestion) MUST preserve A's ingestionError
      const mutateSpy = vi.spyOn(sessionRepository, 'mutateDurable').mockImplementation(async (sessionId, updater) => {
        if (sessionId === 'sess-fail-a') throw new Error('db write failed A')
        return useSessionStore.getState().sessions.map(s => (s.id === sessionId ? { ...s, ...updater(s) } : s))
      })
      try {
        useSessionStore.setState({
          sessions: [
            { id: 'sess-fail-a', title: 'A', date: '2026-12-20', time: '00:00', createdAt: 1, updatedAt: 1, transcript: '' },
            { id: 'sess-ok-b', title: 'B', date: '2026-12-20', time: '00:00', createdAt: 2, updatedAt: 2, transcript: '' },
          ],
        })
        useFileTaskStore.setState({ jobs: [], error: '', ingestionErrors: {} })
        const jobDoneA: FileTask = {
          ...uploadingJob,
          id: 'job-a',
          taskId: 'job-a',
          sessionId: 'sess-fail-a',
          recordingId: 'sess-fail-a',
          status: 'completed',
          cleanup: 'done',
          version: { id: 'file-a', kind: 'post-meeting', createdAt: 10, text: 'A text', segments: [], speakers: [] },
        }
        const jobDoneB: FileTask = {
          ...uploadingJob,
          id: 'job-b',
          taskId: 'job-b',
          sessionId: 'sess-ok-b',
          recordingId: 'sess-ok-b',
          status: 'completed',
          cleanup: 'done',
          version: { id: 'file-b', kind: 'post-meeting', createdAt: 11, text: 'B text', segments: [], speakers: [] },
        }
        await Promise.all([syncSingleFileTask(jobDoneA), syncSingleFileTask(jobDoneB)])
        const errors = useFileTaskStore.getState().ingestionErrors
        expect(errors['job-a']).toBeTruthy()
        expect(errors['job-b']).toBeUndefined()
      } finally {
        mutateSpy.mockRestore()
      }

      // F08: Extensionless file pretending to have audio/mp4 MIME is rejected consistently with CLI on Home,
      // while original File page (source === 'file') preserves FileDropZone MIME compatibility.
      const noExtFile = { name: 'recording_no_ext', type: 'audio/mp4', size: 1024 } as unknown as File
      await expect(submitVolcAudioFile(noExtFile, { source: 'home' })).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
      // On source === 'file', oversized MIME-only file passes format check and hits FILE_TOO_LARGE instead of UNSUPPORTED_FORMAT
      const bigNoExtFile = { name: 'recording_no_ext', type: 'audio/mp4', size: 600 * 1024 * 1024 } as unknown as File
      await expect(submitVolcAudioFile(bigNoExtFile, { source: 'file' })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })

      // F02 (Round 7): Private CLI server rejects explicit empty/whitespace idempotencyKey with HTTP 400 INVALID_ARGUMENT
      const emptyKeyReq = fakeReqRes('POST', '/api/v1/transcribe/submit', JSON.stringify({ filePath: '/tmp/foo.m4a', idempotencyKey: '   ' }))
      await handleCliRequest(emptyKeyReq.req, emptyKeyReq.res)
      expect(emptyKeyReq.result().status).toBe(400)
      expect(JSON.parse(emptyKeyReq.result().body).code).toBe('INVALID_ARGUMENT')

      // F04 (Round 7): Queued/processing task with unknown provider status code (e.g. 55000099) keeps query-first remediation
      const queuedUnknownErr: FileTask = {
        ...uploadingJob,
        status: 'queued',
        error: { code: '55000099', message: '服务拒绝请求；查询未确认结果，保留原任务，未重新提交' },
      }
      const qRem = remediationForJobError(queuedUnknownErr, false, true)
      expect(qRem.remediation).toContain('继续查询')
      expect(qRem.remediation).toContain('请勿重复创建新任务')

      // F06 (Round 7): FileTaskManager.listSummary(limit) slices early, returns true total, and strips full transcript payload
      const tSum = setupManager()
      tSum.storage.upload.mockRejectedValueOnce(new Error('f1'))
      const s1 = await tSum.manager.start('s1', 'rec-1', credentials)
      await settle(tSum.manager, s1.id)
      const s2 = await tSum.manager.start('s2', 'rec-1', credentials)
      await settle(tSum.manager, s2.id)
      await tSum.manager.query(s2.id, credentials)
      const summary = tSum.manager.listSummary(1)
      expect(summary.total).toBe(2)
      expect(summary.tasks).toHaveLength(1)
      expect(summary.tasks[0].version?.id).toBe('file-' + s2.id)
      expect(summary.tasks[0].version?.text).toBe('')
      expect(summary.tasks[0].version?.segments).toEqual([])
      expect(summary.tasks[0].version?.response).toBeUndefined()

      // Round 8 F01: Recording owned by an unfinished import reservation cannot be transcribed from an unrelated entry point
      const tGuard = setupManager()
      tGuard.manager.reserveImport('res-owner-key', 'sha256:fp-owner', 'rec-1')
      await expect(tGuard.manager.start('sess-unrelated', 'rec-1', credentials)).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
      // Matching idempotencyKey is allowed and clears the reservation
      const ownerJob = await tGuard.manager.start('rec-1', 'rec-1', credentials, false, undefined, {
        idempotencyKey: 'res-owner-key',
        sourceFingerprint: 'sha256:fp-owner',
      })
      await settle(tGuard.manager, ownerJob.id)
      expect(tGuard.service.submit).toHaveBeenCalledOnce()

      // Round 8 F05: RecordingStore.begin() recovers an empty uninitialized folder (with index.json.tmp, no index.json, no blocks)
      const initDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-begin-recover-'))
      roots.push(initDir)
      const initStore = new RecordingStore(initDir)
      fs.mkdirSync(path.join(initDir, 'rec-half-init', ), { recursive: true })
      fs.writeFileSync(path.join(initDir, 'rec-half-init', 'index.json.tmp'), '{"partial')
      const recoveredInit = initStore.begin('rec-half-init')
      expect(recoveredInit.status).toBe('recording')
      initStore.finish('rec-half-init', false)
      // Once index.json exists, begin() must still refuse to overwrite
      expect(() => initStore.begin('rec-half-init')).toThrow(/already exists/)

      // Round 8 F06: listTranscribeTasks with listSummary preserves unresolved reconciliation merge error
      const mergeErrJob: FileTask = {
        ...uploadingJob,
        id: 'job-merge-err',
        taskId: 'job-merge-err',
        sessionId: 'sess-merge-err',
        recordingId: 'sess-merge-err',
        status: 'completed',
        cleanup: 'done',
        reconcileBaseId: 'base-v1',
        version: { id: 'file-merge-err', kind: 'post-meeting', createdAt: 20, text: '', segments: [], speakers: [] },
      }
      useSessionStore.setState({
        sessions: [{
          id: 'sess-merge-err',
          title: '合并待处理',
          date: '2026-12-20',
          time: '00:00',
          createdAt: 1,
          updatedAt: 1,
          transcript: '原稿',
          versions: [{ id: 'file-merge-err', kind: 'post-meeting', createdAt: 20, text: '会后稿', segments: [], speakers: [] }],
        }],
      })
      useFileTaskStore.setState({
        jobs: [mergeErrJob],
        error: '',
        ingestionErrors: { 'job-merge-err': '会后稿已保存；保存或放弃校对草稿后继续自动合并' },
      })
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinR6 as object || {}),
        electronAPI: {
          fileTasks: {
            settings: async () => ({ configured: true }),
            list: async () => [mergeErrJob],
            listSummary: async () => ({ tasks: [mergeErrJob], total: 1 }),
            get: async () => mergeErrJob,
          },
        },
      }
      const listedMerge = await listTranscribeTasks()
      expect(listedMerge.tasks[0].errorCode).toBe('SAVE_PENDING')
      expect(useFileTaskStore.getState().ingestionErrors['job-merge-err']).toContain('自动合并')

      // Round 8 F07: Concurrent auto-cleanup and manual cleanup() deduplicate to a single storage.remove() call
      const tClean = setupManager()
      let releaseRemove!: () => void
      tClean.storage.upload.mockRejectedValueOnce(new Error('upload-err-for-cleanup'))
      tClean.storage.remove.mockImplementationOnce(() => new Promise<void>(resolve => { releaseRemove = resolve }))
      const cleanJob = await tClean.manager.start('sess-c', 'rec-1', credentials)
      for (let i = 0; i < 100 && !tClean.storage.remove.mock.calls.length; i++) await new Promise(r => setTimeout(r, 2))
      const manualCleanupPromise = tClean.manager.cleanup(cleanJob.id)
      releaseRemove()
      const cleanedResult = await manualCleanupPromise
      expect(cleanedResult.cleanup).toBe('done')
      expect(tClean.storage.remove).toHaveBeenCalledOnce()
    } finally {
      if (prevWinR6 === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWinR6
    }
  })

  it('Round 9 regressions: F01 post-reservation key hint & resume, F02 pre-submit persistence failure retryability, F03 historical structure recovery via listSummary, F05 previewBridge safeStorage, F06 quiet startup', async () => {
    // F02: Disk persistence failure during execute() BEFORE service.submit() must keep submitAttempted=false & PREPARE_OR_UPLOAD_FAILED (retryable!)
    const tPersist = setupManager()
    tPersist.storage.upload.mockImplementationOnce(async () => {
      // Simulate disk becoming read-only mid-upload so subsequent save() in upload/catch fails.
      fs.chmodSync(tPersist.jobsDir, 0o500)
      throw new Error('simulated network upload error')
    })
    const jobP = await tPersist.manager.start('sess-p', 'rec-1', credentials)
    try {
      await settle(tPersist.manager, jobP.id)
      const failed = tPersist.manager.getById(jobP.id)!
      expect(failed.status).toBe('failed')
      expect(failed.submitAttempted).toBe(false)
      expect(failed.error?.code).toBe('PREPARE_OR_UPLOAD_FAILED')
      expect(isRetryableFileTask(failed, { saved: false, sessionExists: true })).toBe(true)
      expect(tPersist.service.submit).not.toHaveBeenCalled()
    } finally {
      fs.chmodSync(tPersist.jobsDir, 0o700)
    }
    // Once disk recovers, retry() heals the persisted task file and succeeds with exactly 1 billed submit!
    const retriedP = await tPersist.manager.retry(jobP.id, credentials)
    expect(retriedP.attempt).toBe(2)
    expect((await settle(tPersist.manager, jobP.id)).status).toBe('queued')
    expect(tPersist.service.submit).toHaveBeenCalledOnce()

    // F02b: Disk persistence failure right BEFORE service.submit() (at submitting save) MUST NOT call service.submit() and stays retryable
    const tPreSub = setupManager()
    tPreSub.storage.signedUrl.mockImplementationOnce(async () => {
      fs.chmodSync(tPreSub.jobsDir, 0o500)
      return 'https://fixture.invalid/signed-before-disk-fail'
    })
    const jobPreSub = await tPreSub.manager.start('sess-ps', 'rec-1', credentials)
    try {
      await settle(tPreSub.manager, jobPreSub.id)
      const failed = tPreSub.manager.getById(jobPreSub.id)!
      expect(failed.status).toBe('failed')
      expect(failed.submitAttempted).toBe(false)
      expect(failed.error?.code).toBe('PREPARE_OR_UPLOAD_FAILED')
      expect(tPreSub.service.submit).not.toHaveBeenCalled()
    } finally {
      fs.chmodSync(tPreSub.jobsDir, 0o700)
    }
    await tPreSub.manager.retry(jobPreSub.id, credentials)
    expect((await settle(tPreSub.manager, jobPreSub.id)).status).toBe('queued')
    expect(tPreSub.service.submit).toHaveBeenCalledOnce()

    // F06: Constructor startup does NOT broadcast completed historical tasks or rewrite unchanged JSON files
    const tBoot = setupManager()
    const doneJob = await tBoot.manager.start('sess-boot', 'rec-1', credentials)
    await settle(tBoot.manager, doneJob.id)
    await tBoot.manager.query(doneJob.id, credentials)
    const doneFilePath = path.join(tBoot.jobsDir, doneJob.id + '.json')
    const savedBeforeRestart = fs.readFileSync(doneFilePath, 'utf8')
    const updatedBeforeRestart = (JSON.parse(savedBeforeRestart) as FileTask).updatedAt
    tBoot.manager.dispose()
    const bootEvents: FileTask[] = []
    const restartedMgr = new FileTaskManager(
      tBoot.jobsDir,
      () => tBoot.store,
      () => config,
      () => tBoot.storage,
      tBoot.service,
      job => bootEvents.push(job),
    )
    managers.push(restartedMgr)
    expect(bootEvents).toHaveLength(0)
    expect((JSON.parse(fs.readFileSync(doneFilePath, 'utf8')) as FileTask).updatedAt).toBe(updatedBeforeRestart)

    // F03: Historical post-meeting version missing speaker attribution is restored via refreshFileTasks() listSummary + get path without duplicate writes
    const prevWinR9 = (globalThis as { window?: unknown }).window
    const mutateSpy = vi.spyOn(sessionRepository, 'mutateDurable')
    try {
      const fullPost = fileVersion('history-r9', {
        text: '甲乙未知',
        durationMs: 3000,
        utterances: [
          { text: '甲', startMs: 0, endMs: 1000, speaker: 'a' },
          { text: '乙', startMs: 1000, endMs: 2000, speaker: 'b' },
          { text: '未知', startMs: 2000, endMs: 3000 },
        ],
      }, '200')
      const strippedSaved = {
        ...fullPost,
        response: undefined,
        speakers: [{ ...fullPost.speakers[0], displayName: '确认甲' }],
        segments: fullPost.segments.map((s, i) => (i === 1 ? { ...s, speakerId: undefined } : s)),
      }
      useSessionStore.setState({
        sessions: [{
          id: 'sess-r9-hist',
          title: '历史结构恢复',
          date: '2026-12-20',
          time: '00:00',
          createdAt: 1,
          updatedAt: 1,
          transcript: '甲乙未知',
          versions: [strippedSaved],
          selectedVersionId: fullPost.id,
        }],
      })
      const fullCompletedJob: FileTask = {
        id: 'job-r9-hist',
        taskId: 'job-r9-hist',
        sessionId: 'sess-r9-hist',
        recordingId: 'sess-r9-hist',
        createdAt: 10,
        updatedAt: 20,
        status: 'completed',
        durationMs: 3000,
        sizeBytes: 96044,
        uploadedBytes: 96044,
        objectKey: 'test/hist.wav',
        ssdVersion: '200',
        enableDdc: false,
        cleanup: 'done',
        audioAvailable: true,
        version: fullPost,
      }
      const summaryJob: FileTask = {
        ...fullCompletedJob,
        version: { id: fullPost.id, kind: fullPost.kind, createdAt: fullPost.createdAt, text: '', segments: [], speakers: [] },
      }
      mutateSpy.mockImplementation(async (sessionId, mutator) => {
        const current = useSessionStore.getState().sessions
        const next = current.map(s => (s.id === sessionId ? { ...s, ...mutator(s) } : s))
        return next
      })
      const getSpy = vi.fn(async () => fullCompletedJob)
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinR9 as object || {}),
        electronAPI: {
          fileTasks: {
            settings: async () => ({ configured: true }),
            list: async () => [fullCompletedJob],
            listSummary: async () => ({ tasks: [summaryJob], total: 1 }),
            get: getSpy,
          },
        },
      }
      await refreshFileTasks()
      const restoredSess = useSessionStore.getState().sessions.find(s => s.id === 'sess-r9-hist')!
      expect(getSpy).toHaveBeenCalledOnce()
      expect(mutateSpy).toHaveBeenCalledOnce()
      expect(restoredSess.versions).toHaveLength(1)
      expect(restoredSess.versions?.[0].segments).toEqual(normalizeTranscriptSession({ versions: [fullPost] }).versions?.[0].segments)
      expect(restoredSess.versions?.[0].speakers[0].displayName).toBe('确认甲')
      // Second normal refresh skips both api.get() and mutateDurable()
      await refreshFileTasks()
      expect(getSpy).toHaveBeenCalledOnce()
      expect(mutateSpy).toHaveBeenCalledOnce()
    } finally {
      mutateSpy.mockRestore()
      if (prevWinR9 === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWinR9
    }

    // F01: Post-reservation config loss (MISSING_VOLC_CREDENTIALS) surfaces active idempotencyKey in remediation
    // AND re-submitting with pending reservation reuses the exact same single session & recording with 1 task
    const prevWinF01 = (globalThis as { window?: unknown }).window
    const prevAudio = (globalThis as { Audio?: unknown }).Audio
    const prevOfflineCtx = (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext
    const prevCreateObjectURL = URL.createObjectURL
    const prevRevokeObjectURL = URL.revokeObjectURL
    const addSessionSpy = vi.spyOn(sessionRepository, 'addCompletedSession')
    const mutateF01Spy = vi.spyOn(sessionRepository, 'mutateDurable')
    try {
      const tF01 = setupManager()
      useSessionStore.setState({ sessions: [] })
      useFileTaskStore.setState({ jobs: [], error: '', ingestionErrors: {} })
      addSessionSpy.mockImplementation(async (session) => {
        const next = [...useSessionStore.getState().sessions.filter(s => s.id !== session.id), session]
        return next
      })
      mutateF01Spy.mockImplementation(async (id, mutator) => {
        return useSessionStore.getState().sessions.map(s => (s.id === id ? { ...s, ...mutator(s) } : s))
      })
      useSettingsStore.setState(state => ({
        ...state,
        volcCredentialsLoading: false,
        settings: { ...state.settings, providerConfigs: { volc: { apiKey: 'synthetic-key' } } },
      }))
      const pcm = new Float32Array(16000)
      for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 20) * 0.2
      ;(globalThis as { Audio?: unknown }).Audio = class {
        duration = 1
        preload = ''
        onloadedmetadata?: () => void
        onerror?: () => void
        set src(_v: string) { queueMicrotask(() => this.onloadedmetadata?.()) }
        removeAttribute() {}
      }
      ;(globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = class {
        async decodeAudioData() {
          return {
            sampleRate: 16000,
            length: pcm.length,
            duration: 1,
            numberOfChannels: 1,
            getChannelData: () => pcm,
          }
        }
      }
      URL.createObjectURL = () => 'blob:synthetic-f01'
      URL.revokeObjectURL = () => {}

      let failStartCredentialsOnce = true
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinF01 as object || {}),
        electronAPI: {
          platform: 'darwin',
          recording: {
            begin: async (id: string) => tF01.store.begin(id),
            append: async (id: string, chunk: Parameters<RecordingStore['append']>[1]) => tF01.store.append(id, chunk),
            finish: async (id: string, interrupted?: boolean) => tF01.store.finish(id, interrupted),
            read: async (id: string) => tF01.store.read(id),
            readBlock: async (id: string, idx: number, track: Parameters<RecordingStore['readBlock']>[2]) => tF01.store.readBlock(id, idx, track),
            remove: async (id: string) => tF01.store.remove(id),
            resume: async (id: string) => tF01.store.resume(id),
          },
          fileTasks: {
            settings: async () => ({ configured: true }),
            list: async () => tF01.manager.list(),
            listSummary: async (limit?: number) => tF01.manager.listSummary(limit),
            get: async (id: string) => tF01.manager.getById(id),
            findByIdempotencyKey: async (key: string) => tF01.manager.findByIdempotencyKey(key),
            findPendingReservation: async (fp: string) => tF01.manager.findPendingReservation(fp),
            reserveImport: async (key: string, fp: string, sid: string) => tF01.manager.reserveImport(key, fp, sid),
            releaseImportReservation: async (key: string) => tF01.manager.releaseImportReservation(key),
            start: async (
              sessionId: string,
              recordingId: string,
              creds: { apiKey?: string },
              enableDdc?: boolean,
              reconcileBaseId?: string,
              options?: Parameters<FileTaskManager['start']>[5],
            ) => {
              if (failStartCredentialsOnce) {
                failStartCredentialsOnce = false
                throw new TranscribeError('MISSING_VOLC_CREDENTIALS', '请先配置火山语音识别凭据')
              }
              return tF01.manager.start(sessionId, recordingId, creds, enableDdc, reconcileBaseId, options)
            },
          },
        },
      }

      const file = new File([new Uint8Array(64).fill(7)], '手机会议.m4a', { type: 'audio/mp4' })
      let firstErr: unknown
      try {
        await submitVolcAudioFileUnlocked(file, { source: 'cli', idempotencyKey: 'cli-auto-f01', contentSha256: 'fp-f01' })
      } catch (e) {
        firstErr = e
      }
      expect(firstErr).toBeInstanceOf(TranscribeError)
      expect((firstErr as TranscribeError).code).toBe('MISSING_VOLC_CREDENTIALS')
      expect((firstErr as TranscribeError).remediation).toContain('--idempotency-key cli-auto-f01')
      expect(useSessionStore.getState().sessions).toHaveLength(1)
      const firstSessionId = useSessionStore.getState().sessions[0].id
      const pending = tF01.manager.findPendingReservation('sha256:fp-f01')
      expect(pending).toEqual({ idempotencyKey: 'cli-auto-f01', sessionId: firstSessionId })

      // Re-submit using pending reservation (simulating user restoring credentials & re-running CLI)
      const resumedJob = await submitVolcAudioFileUnlocked(file, {
        source: 'cli',
        idempotencyKey: pending!.idempotencyKey,
        contentSha256: 'fp-f01',
      })
      await settle(tF01.manager, resumedJob.id)
      expect(resumedJob.sessionId).toBe(firstSessionId)
      expect(useSessionStore.getState().sessions).toHaveLength(1)
      expect(tF01.manager.list()).toHaveLength(1)
      expect(tF01.service.submit).toHaveBeenCalledOnce()
      expect(tF01.manager.findPendingReservation('sha256:fp-f01')).toBeNull()
    } finally {
      addSessionSpy.mockRestore()
      mutateF01Spy.mockRestore()
      URL.createObjectURL = prevCreateObjectURL
      URL.revokeObjectURL = prevRevokeObjectURL
      if (prevAudio === undefined) delete (globalThis as { Audio?: unknown }).Audio
      else (globalThis as { Audio?: unknown }).Audio = prevAudio
      if (prevOfflineCtx === undefined) delete (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext
      else (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = prevOfflineCtx
      if (prevWinF01 === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWinF01
    }

    // F05: Storybook previewBridge resolves safeStorage placeholders consistently across all 3 readiness states
    const prevWinF05 = (globalThis as { window?: unknown }).window
    const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage
    const prevAppVersion = (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__
    const storeMap = new Map<string, string>()
    const fakeLocalStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storeMap.set(k, v) },
      removeItem: (k: string) => { storeMap.delete(k) },
      clear: () => { storeMap.clear() },
      key: (i: number) => [...storeMap.keys()][i] ?? null,
      get length() { return storeMap.size },
    } as Storage
    ;(globalThis as { window?: unknown }).window = {}
    ;(globalThis as { localStorage?: Storage }).localStorage = fakeLocalStorage
    ;(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ = '2.3.0-sq.9'
    try {
      const base = getDefaultSettings()
      // 1) Configured volc + storage -> ready
      const cleanup1 = installPreviewBridge({ volcConfigured: true, storageConfigured: true, allowRetry: true })
      try {
        saveSettings({ ...base, providerConfigs: { ...base.providerConfigs, volc: { apiKey: 'storybook-example-key' } } })
        await useSettingsStore.getState().loadSettings()
        const r1 = await checkVolcFileReadiness()
        expect(r1.ready).toBe(true)
      } finally { cleanup1() }

      // 2) Missing volc credentials -> MISSING_VOLC_CREDENTIALS
      const cleanup2 = installPreviewBridge({ volcConfigured: false, storageConfigured: true })
      try {
        saveSettings({ ...base, providerConfigs: {} })
        await useSettingsStore.getState().loadSettings()
        const r2 = await checkVolcFileReadiness()
        expect(r2.ready).toBe(false)
        if (!r2.ready) expect(r2.error.code).toBe('MISSING_VOLC_CREDENTIALS')
      } finally { cleanup2() }

      // 3) Configured volc + missing storage -> MISSING_STORAGE_CONFIG
      const cleanup3 = installPreviewBridge({ volcConfigured: true, storageConfigured: false })
      try {
        saveSettings({ ...base, providerConfigs: { ...base.providerConfigs, volc: { apiKey: 'storybook-example-key' } } })
        await useSettingsStore.getState().loadSettings()
        const r3 = await checkVolcFileReadiness()
        expect(r3.ready).toBe(false)
        if (!r3.ready) expect(r3.error.code).toBe('MISSING_STORAGE_CONFIG')
      } finally { cleanup3() }
    } finally {
      if (prevAppVersion === undefined) delete (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__
      else (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ = prevAppVersion
      if (prevLocalStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
      else (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage
      if (prevWinF05 === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWinF05
    }
  })

  it('Round 10 regressions: F01 alias key persistence across timeout/restart, F02 WAV rm failure preserves 45000151 & S3 cleanup, F03 0-block session reservation, F04 importIncomplete & corrupt index guard, F05 retried old task visibility, F07 paused poll gating', async () => {
    // F01: Auto-resumed CLI key B aliases original reserved key A across timeout & restart (never double-submits)
    const tAlias = setupManager()
    const res1 = tAlias.manager.reserveImport('key-A', 'sha256:fp-alias', 'rec-1')
    expect(res1.sessionId).toBe('rec-1')
    // Second CLI call with auto-generated key-B adopts reservation key-A and records key-B as alias
    const res2 = tAlias.manager.reserveImport('key-A', 'sha256:fp-alias', 'sess-unused', 'key-B')
    expect(res2.sessionId).toBe('rec-1')
    // Even if app restarts BEFORE start() finishes, replaying explicit key-B still resolves to rec-1!
    tAlias.manager.dispose()
    const reloadedPreStart = tAlias.make()
    expect(reloadedPreStart.reserveImport('key-B', 'sha256:fp-alias', 'sess-dup').sessionId).toBe('rec-1')
    // Now start() succeeds on key-A with alias key-B
    const startedAlias = await reloadedPreStart.start('rec-1', 'rec-1', credentials, false, undefined, {
      idempotencyKey: 'key-A',
      aliasIdempotencyKeys: ['key-B'],
      sourceFingerprint: 'sha256:fp-alias',
    })
    await settle(reloadedPreStart, startedAlias.id)
    await reloadedPreStart.query(startedAlias.id, credentials)
    expect(reloadedPreStart.getById(startedAlias.id)?.status).toBe('completed')
    // Simulate response drop + full restart; explicit replay with key-B (even after completion!) returns the SAME task
    reloadedPreStart.dispose()
    const reloadedPostDone = tAlias.make()
    expect(reloadedPostDone.findByIdempotencyKey('key-B')?.id).toBe(startedAlias.id)
    expect(reloadedPostDone.reserveImport('key-B', 'sha256:fp-alias', 'sess-dup-2').existingTask?.id).toBe(startedAlias.id)
    const replayed = await reloadedPostDone.start('sess-dup-2', 'rec-1', credentials, false, undefined, {
      idempotencyKey: 'key-B',
      sourceFingerprint: 'sha256:fp-alias',
    })
    expect(replayed.id).toBe(startedAlias.id)
    expect(reloadedPostDone.list()).toHaveLength(1)
    expect(tAlias.service.submit).toHaveBeenCalledOnce()

    // F02: Confirmed non-retryable rejection (45000151) + local WAV rmSync EACCES preserves 45000151 & STILL runs S3 cleanup
    const tRmFail = setupManager()
    tRmFail.service.submit.mockImplementationOnce(async () => {
      // Lock jobsDir so fs.rmSync(file) throws EACCES in finally!
      fs.chmodSync(tRmFail.jobsDir, 0o500)
      return { code: '45000151' }
    })
    const rmJob = await tRmFail.manager.start('sess-rm', 'rec-1', credentials)
    try {
      await settle(tRmFail.manager, rmJob.id)
      const after = tRmFail.manager.getById(rmJob.id)!
      expect(after.status).toBe('failed')
      expect(after.error?.code).toBe('45000151')
      expect(isRetryableFileTask(after, { saved: false, sessionExists: true })).toBe(false)
      expect(tRmFail.storage.remove).toHaveBeenCalledOnce()
    } finally {
      fs.chmodSync(tRmFail.jobsDir, 0o700)
    }
    await expect(tRmFail.manager.retry(rmJob.id, credentials)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' })

    // F04: importIncomplete blocks File-page start() even when import-reservations.json is corrupted or has a malformed entry;
    // normal interrupted live recording remains unaffected when reservations are intact
    const tInc = setupManager()
    tInc.store.begin('rec-import-partial', { importIncomplete: true })
    const pcm2s = new Int16Array(32000).fill(250).buffer
    tInc.store.append('rec-import-partial', { startMs: 0, sampleRate: 16000, tracks: { mix: pcm2s } })
    const partialManifest = tInc.store.finish('rec-import-partial', true)
    expect(partialManifest.importIncomplete).toBe(true)
    // Corrupt import-reservations.json with a single malformed entry -> must NOT overwrite the file!
    const resFile = path.join(tInc.jobsDir, 'import-reservations.json')
    const corruptRaw = JSON.stringify([{ idempotencyKey: 'ok', sourceFingerprint: 'sha256:x', sessionId: 'rec-import-partial', createdAt: Date.now() }, { broken: true }])
    fs.writeFileSync(resFile, corruptRaw)
    tInc.manager.dispose()
    const corruptEntryMgr = tInc.make()
    expect(fs.readFileSync(resFile, 'utf8')).toBe(corruptRaw)
    await expect(corruptEntryMgr.start('rec-import-partial', 'rec-import-partial', credentials)).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
    // Even if import-reservations.json is deleted completely, recording.importIncomplete still blocks start()!
    fs.rmSync(resFile, { force: true })
    corruptEntryMgr.dispose()
    const noResMgr = tInc.make()
    await expect(noResMgr.start('rec-import-partial', 'rec-import-partial', credentials)).rejects.toMatchObject({ code: 'TASK_IN_PROGRESS' })
    // Normal interrupted LIVE recording (no importIncomplete) is STILL allowed to transcribe!
    tInc.store.begin('rec-live-interrupted')
    tInc.store.append('rec-live-interrupted', { startMs: 0, sampleRate: 16000, tracks: { mix: pcm2s } })
    const liveInt = tInc.store.finish('rec-live-interrupted', true)
    expect(liveInt.importIncomplete).toBeUndefined()
    const liveJob = await noResMgr.start('rec-live-interrupted', 'rec-live-interrupted', credentials)
    await settle(noResMgr, liveJob.id)
    expect(noResMgr.getById(liveJob.id)?.status).toBe('queued')

    // F03: 0-block import crash -> recovered session exists -> resumed import fails on block 0 -> reservation kept -> next retry reuses SAME session!
    const prevWinF03 = (globalThis as { window?: unknown }).window
    const prevAudioF03 = (globalThis as { Audio?: unknown }).Audio
    const prevOfflineF03 = (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext
    const prevCreateURLF03 = URL.createObjectURL
    const prevRevokeURLF03 = URL.revokeObjectURL
    const addSpyF03 = vi.spyOn(sessionRepository, 'addCompletedSession')
    const mutSpyF03 = vi.spyOn(sessionRepository, 'mutateDurable')
    try {
      const tZero = setupManager()
      // Simulate crash after begin() with 0 blocks + restart recovery creating a session
      tZero.store.begin('sess-zero-rec', { importIncomplete: true })
      const reopenedZero = new RecordingStore(tZero.store.directory)
      const recoveredRec = reopenedZero.read('sess-zero-rec')
      expect(recoveredRec.status).toBe('interrupted')
      expect(recoveredRec.blocks).toHaveLength(0)
      tZero.manager.dispose()
      const zeroMgr = new FileTaskManager(tZero.jobsDir, () => reopenedZero, () => config, () => tZero.storage, tZero.service)
      managers.push(zeroMgr)
      zeroMgr.reserveImport('key-zero', 'sha256:fp-zero', 'sess-zero-rec')
      useSessionStore.setState({
        sessions: [{
          id: 'sess-zero-rec',
          title: '恢复的原音录音',
          date: '2026-12-20',
          time: '00:00',
          createdAt: 1,
          updatedAt: 1,
          transcript: '',
          audioRecordingId: 'sess-zero-rec',
          status: 'interrupted',
          wasInterrupted: true,
        }],
      })
      addSpyF03.mockImplementation(async (s) => [...useSessionStore.getState().sessions.filter(x => x.id !== s.id), s])
      mutSpyF03.mockImplementation(async (id, mutator) => useSessionStore.getState().sessions.map(s => (s.id === id ? { ...s, ...mutator(s) } : s)))
      useSettingsStore.setState(state => ({
        ...state,
        volcCredentialsLoading: false,
        settings: { ...state.settings, providerConfigs: { volc: { apiKey: 'synthetic-key' } } },
      }))
      const pcm = new Float32Array(16000).fill(0.1)
      ;(globalThis as { Audio?: unknown }).Audio = class {
        duration = 1
        preload = ''
        onloadedmetadata?: () => void
        set src(_v: string) { queueMicrotask(() => this.onloadedmetadata?.()) }
        removeAttribute() {}
      }
      ;(globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = class {
        async decodeAudioData() {
          return { sampleRate: 16000, length: pcm.length, duration: 1, numberOfChannels: 1, getChannelData: () => pcm }
        }
      }
      URL.createObjectURL = () => 'blob:zero-f03'
      URL.revokeObjectURL = () => {}

      let failAppendOnce = true
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinF03 as object || {}),
        electronAPI: {
          platform: 'darwin',
          recording: {
            begin: async (id: string, opts?: { importIncomplete?: boolean }) => reopenedZero.begin(id, opts),
            append: async (id: string, chunk: Parameters<RecordingStore['append']>[1]) => {
              if (failAppendOnce) {
                failAppendOnce = false
                throw new Error('录音磁盘配额已满，已保存分片保留')
              }
              return reopenedZero.append(id, chunk)
            },
            finish: async (id: string, interrupted?: boolean) => reopenedZero.finish(id, interrupted),
            read: async (id: string) => reopenedZero.read(id),
            readBlock: async (id: string, idx: number, track: Parameters<RecordingStore['readBlock']>[2]) => reopenedZero.readBlock(id, idx, track),
            remove: async (id: string) => reopenedZero.remove(id),
            resume: async (id: string) => reopenedZero.resume(id),
          },
          fileTasks: {
            settings: async () => ({ configured: true }),
            list: async () => zeroMgr.list(),
            listSummary: async (limit?: number) => zeroMgr.listSummary(limit),
            get: async (id: string) => zeroMgr.getById(id),
            findByIdempotencyKey: async (key: string) => zeroMgr.findByIdempotencyKey(key),
            findPendingReservation: async (fp: string) => zeroMgr.findPendingReservation(fp),
            reserveImport: async (key: string, fp: string, sid: string, alias?: string) => zeroMgr.reserveImport(key, fp, sid, alias),
            releaseImportReservation: async (key: string) => zeroMgr.releaseImportReservation(key),
            start: async (sid: string, rid: string, creds: { apiKey?: string }, ddc?: boolean, base?: string, opts?: Parameters<FileTaskManager['start']>[5]) =>
              zeroMgr.start(sid, rid, creds, ddc, base, opts),
          },
        },
      }
      const zeroFile = new File([new Uint8Array(64).fill(9)], '零分片恢复.m4a', { type: 'audio/mp4' })
      await expect(submitVolcAudioFileUnlocked(zeroFile, { source: 'cli', idempotencyKey: 'key-zero', contentSha256: 'fp-zero' })).rejects.toThrow(/磁盘配额/)
      // Reservation MUST still exist because recovered session sess-zero-rec exists!
      expect(zeroMgr.findPendingReservation('sha256:fp-zero')).toEqual({ idempotencyKey: 'key-zero', sessionId: 'sess-zero-rec' })
      // Once quota is restored, retrying reuses sess-zero-rec without creating a second session!
      const zeroJob = await submitVolcAudioFileUnlocked(zeroFile, { source: 'cli', idempotencyKey: 'key-zero', contentSha256: 'fp-zero' })
      await settle(zeroMgr, zeroJob.id)
      expect(zeroJob.sessionId).toBe('sess-zero-rec')
      expect(useSessionStore.getState().sessions).toHaveLength(1)
      expect(useSessionStore.getState().sessions[0].status).toBe('completed')
      expect(useSessionStore.getState().sessions[0].wasInterrupted).toBe(false)
    } finally {
      addSpyF03.mockRestore()
      mutSpyF03.mockRestore()
      URL.createObjectURL = prevCreateURLF03
      URL.revokeObjectURL = prevRevokeURLF03
      if (prevAudioF03 === undefined) delete (globalThis as { Audio?: unknown }).Audio
      else (globalThis as { Audio?: unknown }).Audio = prevAudioF03
      if (prevOfflineF03 === undefined) delete (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext
      else (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = prevOfflineF03
      if (prevWinF03 === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWinF03
    }

    // F05: Older failed task that was just retried & completed ranks #1 among recent completed tasks on Home (and cancelled tasks never displace completed ones)
    const makeDone = (id: string, createdAt: number, updatedAt: number): FileTask => ({
      id,
      taskId: id,
      sessionId: 's-' + id,
      recordingId: 's-' + id,
      createdAt,
      updatedAt,
      status: 'completed',
      durationMs: 1000,
      sizeBytes: 32044,
      uploadedBytes: 32044,
      objectKey: 'test/' + id + '.wav',
      ssdVersion: '200',
      enableDdc: false,
      cleanup: 'done',
      audioAvailable: true,
      version: { id: 'v-' + id, kind: 'post-meeting', createdAt: updatedAt, text: 'ok', segments: [], speakers: [] },
    })
    const homeSessions = ['n1', 'n2', 'n3', 'old-retried', 'can'].map(id => ({
      id: 's-' + id,
      title: id,
      date: '2026-12-20',
      time: '00:00',
      createdAt: 1,
      updatedAt: 1,
      transcript: 'ok',
      versions: [{ id: 'v-' + id, kind: 'post-meeting' as const, createdAt: 1, text: 'ok', segments: [], speakers: [] }],
    }))
    const cancelledRecent: FileTask = {
      ...makeDone('can', 500, 500),
      status: 'cancelled',
      version: undefined,
    }
    const oldRetriedDone = makeDone('old-retried', 50, 9999)
    const visibleF05 = selectHomeVisibleTasks(
      [cancelledRecent, makeDone('n3', 300, 300), makeDone('n2', 200, 200), makeDone('n1', 100, 100), oldRetriedDone],
      homeSessions,
    )
    expect(visibleF05.map(j => j.id)).toEqual(['old-retried', 'n3', 'n2'])

    // F07: shouldPollFileTasks returns false for paused/manual-action states and true only for actively progressing work
    const subUnknownPending: FileTask = { ...makeDone('u1', 1, 1), status: 'submission-unknown', cleanup: 'pending', version: undefined }
    const queuedPaused: FileTask = { ...makeDone('q1', 1, 1), status: 'queued', cleanup: 'pending', error: { code: 'POLL_PAUSED', message: '暂停' }, version: undefined }
    const queuedActive: FileTask = { ...makeDone('q2', 1, 1), status: 'queued', cleanup: 'pending', version: undefined }
    const doneSaved = makeDone('n1', 1, 1)
    expect(shouldPollFileTasks([subUnknownPending], homeSessions, {}, {})).toBe(false)
    expect(shouldPollFileTasks([queuedPaused], homeSessions, {}, {})).toBe(false)
    expect(shouldPollFileTasks([doneSaved], homeSessions, { n1: '会后稿已保存；保存或放弃校对草稿后继续自动合并' }, { 's-n1': { text: 'draft' } })).toBe(false)
    expect(shouldPollFileTasks([doneSaved], homeSessions, { n1: '会后稿待保存到会议；结果已保留，请恢复存储后重试' }, {})).toBe(false)
    expect(shouldPollFileTasks([doneSaved], homeSessions, { n1: '会后稿已保存；保存或放弃校对草稿后继续自动合并' }, {})).toBe(true)
    expect(shouldPollFileTasks([queuedActive], homeSessions, {}, {})).toBe(true)
    expect(shouldPollFileTasks([{ ...doneSaved, cleanup: 'pending' }], homeSessions, {}, {})).toBe(true)
  })

  it('Round 11 regressions: F01 pre-decode alias persistence, F02 >24h zero-block sessionPersisted reservation, F03 File-page interrupted import resume, F04 sanitized JSON parse error, F05 restarted runtimeActive poll gating', async () => {
    // F02: Reservation with sessionPersisted=true survives >24h and restart even when recording folder is absent
    const t24 = setupManager()
    t24.manager.reserveImport('key-24h', 'sha256:fp-24h', 'sess-only-no-rec', undefined, true)
    const res24Path = path.join(t24.jobsDir, 'import-reservations.json')
    const aged24 = JSON.parse(fs.readFileSync(res24Path, 'utf8'))
    aged24[0].createdAt = Date.now() - 48 * 60 * 60 * 1000
    fs.writeFileSync(res24Path, JSON.stringify(aged24))
    t24.manager.dispose()
    const reloaded24 = t24.make()
    expect(reloaded24.findPendingReservation('sha256:fp-24h')).toEqual({ idempotencyKey: 'key-24h', sessionId: 'sess-only-no-rec' })
    expect(reloaded24.reserveImport('key-24h', 'sha256:fp-24h', 'sess-new').sessionId).toBe('sess-only-no-rec')

    // F04: Corrupted task JSON containing synthetic transcript text NEVER leaks transcript text in error or structured IPC
    const tLeak = setupManager()
    const secretPhrase = 'SECRET_TRANSCRIPT_PHRASE_999'
    const corruptId = '11111111-2222-3333-4444-555555555555'
    fs.writeFileSync(path.join(tLeak.jobsDir, corruptId + '.json'), `{"id":"${corruptId}","version":{"text":"${secretPhrase}" BROKEN`)
    const ipcRes = await wrapStructuredIpc(() => tLeak.make())
    expect(ipcRes.__deliveOk).toBe(false)
    if (!ipcRes.__deliveOk) {
      expect(ipcRes.error.code).toBe('INTERNAL_ERROR')
      expect(ipcRes.error.message).not.toContain(secretPhrase)
      expect(ipcRes.error.remediation).not.toContain(secretPhrase)
    }
    const rawSyntax = classifyThrownError(new SyntaxError(`Unexpected token 'S', ..."${secretPhrase}"... is not valid JSON`))
    expect(rawSyntax.code).toBe('INTERNAL_ERROR')
    expect(rawSyntax.message).not.toContain(secretPhrase)

    // F05: Restarted FileTaskManager marks recovered INTERRUPTED_UPLOAD (cleanup: pending) and idle queued tasks with runtimeActive=false -> zero polling
    const tRestart = setupManager()
    const qJob = await tRestart.manager.start('sess-q', 'rec-1', credentials)
    await settle(tRestart.manager, qJob.id)
    // While timer is active in current process, runtimeActive is true
    expect(tRestart.manager.listSummary().tasks[0].runtimeActive).toBe(true)
    expect(shouldPollFileTasks(tRestart.manager.listSummary().tasks, [], {}, {})).toBe(true)
    // Write an interrupted uploading job on disk alongside the queued job, then simulate full app restart
    const crashId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    fs.writeFileSync(path.join(tRestart.jobsDir, crashId + '.json'), JSON.stringify({
      ...tRestart.manager.getById(qJob.id)!,
      id: crashId,
      taskId: crashId,
      sessionId: 'sess-crash',
      status: 'uploading',
      cleanup: 'pending',
    }))
    tRestart.manager.dispose()
    const restarted = tRestart.make()
    const restartedTasks = restarted.listSummary().tasks
    expect(restartedTasks).toHaveLength(2)
    expect(restartedTasks.every(j => j.runtimeActive === false)).toBe(true)
    expect(shouldPollFileTasks(restartedTasks, [], {}, {})).toBe(false)

    // F03: File-page submitVolcAudioFile({ source: 'file' }) without explicit idempotencyKey creates reservation and resumes same session on retry
    const prevWinF03 = (globalThis as { window?: unknown }).window
    const prevAudioF03 = (globalThis as { Audio?: unknown }).Audio
    const prevOfflineF03 = (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext
    const prevCreateURL = URL.createObjectURL
    const prevRevokeURL = URL.revokeObjectURL
    const addSpy = vi.spyOn(sessionRepository, 'addCompletedSession')
    const mutSpy = vi.spyOn(sessionRepository, 'mutateDurable')
    try {
      const tFile = setupManager()
      useSessionStore.setState({ sessions: [] })
      useFileTaskStore.setState({ jobs: [], error: '', ingestionErrors: {} })
      addSpy.mockImplementation(async (s) => [...useSessionStore.getState().sessions.filter(x => x.id !== s.id), s])
      mutSpy.mockImplementation(async (id, mutator) => useSessionStore.getState().sessions.map(s => (s.id === id ? { ...s, ...mutator(s) } : s)))
      useSettingsStore.setState(state => ({
        ...state,
        volcCredentialsLoading: false,
        settings: { ...state.settings, providerConfigs: { volc: { apiKey: 'synthetic-key' } } },
      }))
      // 3-second PCM (2 blocks: 64000 bytes + 32000 bytes) so block 0 commits and block 1 fails on first try
      const pcm3s = new Float32Array(48000).fill(0.15)
      ;(globalThis as { Audio?: unknown }).Audio = class {
        duration = 3
        preload = ''
        onloadedmetadata?: () => void
        set src(_v: string) { queueMicrotask(() => this.onloadedmetadata?.()) }
        removeAttribute() {}
      }
      ;(globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = class {
        async decodeAudioData() {
          return { sampleRate: 16000, length: pcm3s.length, duration: 3, numberOfChannels: 1, getChannelData: () => pcm3s }
        }
      }
      URL.createObjectURL = () => 'blob:file-page-f03'
      URL.revokeObjectURL = () => {}

      let appendCalls = 0
      ;(globalThis as { window?: unknown }).window = {
        ...(prevWinF03 as object || {}),
        electronAPI: {
          platform: 'darwin',
          recording: {
            begin: async (id: string, opts?: { importIncomplete?: boolean }) => tFile.store.begin(id, opts),
            append: async (id: string, chunk: Parameters<RecordingStore['append']>[1]) => {
              appendCalls++
              if (appendCalls === 2) throw new Error('录音磁盘配额已满，已保存分片保留')
              return tFile.store.append(id, chunk)
            },
            finish: async (id: string, interrupted?: boolean) => tFile.store.finish(id, interrupted),
            read: async (id: string) => tFile.store.read(id),
            readBlock: async (id: string, idx: number, track: Parameters<RecordingStore['readBlock']>[2]) => tFile.store.readBlock(id, idx, track),
            remove: async (id: string) => tFile.store.remove(id),
            resume: async (id: string) => tFile.store.resume(id),
          },
          fileTasks: {
            settings: async () => ({ configured: true }),
            list: async () => tFile.manager.list(),
            listSummary: async (limit?: number) => tFile.manager.listSummary(limit),
            get: async (id: string) => tFile.manager.getById(id),
            findByIdempotencyKey: async (key: string) => tFile.manager.findByIdempotencyKey(key),
            findPendingReservation: async (fp: string) => tFile.manager.findPendingReservation(fp),
            reserveImport: async (key: string, fp: string, sid: string, alias?: string, sessPersisted?: boolean) =>
              tFile.manager.reserveImport(key, fp, sid, alias, sessPersisted),
            releaseImportReservation: async (key: string) => tFile.manager.releaseImportReservation(key),
            start: async (sid: string, rid: string, creds: { apiKey?: string }, ddc?: boolean, base?: string, opts?: Parameters<FileTaskManager['start']>[5]) =>
              tFile.manager.start(sid, rid, creds, ddc, base, opts),
          },
        },
      }
      const filePageAudio = new File([new Uint8Array(96).fill(11)], '文件页长录音.m4a', { type: 'audio/mp4' })
      await expect(submitVolcAudioFile(filePageAudio, { source: 'file' })).rejects.toThrow(/磁盘配额/)
      expect(useSessionStore.getState().sessions).toHaveLength(1)
      const firstSid = useSessionStore.getState().sessions[0].id
      expect(tFile.store.read(firstSid).importIncomplete).toBe(true)
      // Re-selecting the same file on the File page resumes the exact same session & recording!
      const resumedFileJob = await submitVolcAudioFile(filePageAudio, { source: 'file' })
      await settle(tFile.manager, resumedFileJob.id)
      expect(resumedFileJob.sessionId).toBe(firstSid)
      expect(useSessionStore.getState().sessions).toHaveLength(1)
      expect(tFile.store.read(firstSid).importIncomplete).toBeUndefined()
      expect(tFile.service.submit).toHaveBeenCalledOnce()
    } finally {
      addSpy.mockRestore()
      mutSpy.mockRestore()
      URL.createObjectURL = prevCreateURL
      URL.revokeObjectURL = prevRevokeURL
      if (prevAudioF03 === undefined) delete (globalThis as { Audio?: unknown }).Audio
      else (globalThis as { Audio?: unknown }).Audio = prevAudioF03
      if (prevOfflineF03 === undefined) delete (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext
      else (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = prevOfflineF03
      if (prevWinF03 === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWinF03
    }
  })
})
