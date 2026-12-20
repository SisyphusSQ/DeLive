import { reviewVersions, selectedReviewVersion, reviewExport, canExportTimed } from '../utils/reviewVersions'
import { useEffect } from 'react'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { getTags, getTopics } from '../utils/settingsStorage'
import { restoringBackup } from '../services/completeBackup'
import { inputFingerprint } from '../services/aiSessionContext'
import { classifyCliWriteError } from '../../../shared/cliWriteContract'
import { classifyThrownError, TranscribeError } from '../../../shared/transcribeContract'
import { executeCliSessionAction } from '../utils/cliSessionWrite'
import {
  fileTaskApi,
  isIdempotencyKeyInFlight,
  listTranscribeTasks,
  queryTranscribeTask,
  retryTranscribeTask,
  runWithIdempotencyKey,
  submitVolcAudioFileUnlocked,
  toTranscribeTaskView,
} from '../utils/volcFileApi'
import type {
  SessionSummary,
  SessionDetail,
  ApiRecordingStatus,
} from '../../../shared/electronApi'
import type { TranscriptSession } from '../types'

export function toSessionSummary(session: TranscriptSession): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    date: session.date,
    time: session.time,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    duration: session.duration,
    status: session.status,
    topicId: session.topicId,
    tagIds: session.tagIds,
    providerId: session.providerId,
    hasSummary: Boolean(session.postProcess?.summary),
    hasMindMap: Boolean(session.mindMap?.markdown),
    transcriptLength: session.transcript?.length ?? 0,
  }
}

export function toSessionDetail(session: TranscriptSession, currentInputFingerprint?: string): SessionDetail {
  const versions = reviewVersions(session)
  return {
    adoptedVersionId: selectedReviewVersion(session, versions).id,
    ...(currentInputFingerprint ? { currentInputFingerprint } : {}),
    versions: versions.map(({ id, kind, createdAt }) => ({ id, kind, createdAt })),
    images: session.images ?? [],
    id: session.id,
    title: session.title,
    date: session.date,
    time: session.time,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    duration: session.duration,
    status: session.status,
    topicId: session.topicId,
    tagIds: session.tagIds,
    providerId: session.providerId,
    transcript: session.transcript ?? '',
    tokens: session.tokens?.map(t => ({
      text: t.text,
      isFinal: t.isFinal,
      startMs: t.startMs,
      endMs: t.endMs,
      speaker: t.speaker,
    })),
    speakers: session.speakers?.map(s => ({
      id: s.id,
      label: s.label,
      displayName: s.displayName,
    })),
    segments: session.segments?.map(s => ({
      text: s.text,
      startMs: s.startMs,
      endMs: s.endMs,
      speakerId: s.speakerId,
    })),
    postProcess: session.postProcess
      ? {
          summary: session.postProcess.summary,
          actionItems: session.postProcess.actionItems,
          completedActionItems: session.postProcess.completedActionItems,
          keywords: session.postProcess.keywords,
          chapters: session.postProcess.chapters,
          titleSuggestion: session.postProcess.titleSuggestion,
          tagSuggestions: session.postProcess.tagSuggestions,
          imageIds: session.postProcess.imageIds,
          inputFingerprint: session.postProcess.inputFingerprint,
          inputPreference: session.postProcess.inputPreference,
          model: session.postProcess.model,
          generatedAt: session.postProcess.generatedAt,
          status: session.postProcess.status,
        }
      : undefined,
    mindMap: session.mindMap
      ? {
          markdown: session.mindMap.markdown,
          title: session.mindMap.title,
          imageIds: session.mindMap.imageIds,
          inputFingerprint: session.mindMap.inputFingerprint,
          inputPreference: session.mindMap.inputPreference,
          model: session.mindMap.model,
          generatedAt: session.mindMap.generatedAt,
          updatedAt: session.mindMap.updatedAt,
          status: session.mindMap.status,
        }
      : undefined,
    askHistory: session.askHistory?.map(turn => ({
      id: turn.id,
      question: turn.question,
      answer: turn.answer,
      createdAt: turn.createdAt,
      status: turn.status,
    })),
    correction: session.correction?.correctedText
      ? {
          correctedText: session.correction.correctedText,
          status: session.correction.status,
          mode: session.correction.mode,
        }
      : undefined,
  }
}

export function useApiIpcResponder(ready: boolean): void {
  useEffect(() => {
    const api = window.electronAPI
    if (!api || !ready) return

    const store = useSessionStore
    let prevSessionId = store.getState().currentSessionId

    const unsubscribeStore = store.subscribe((state) => {
      const currentId = state.currentSessionId
      if (currentId !== prevSessionId) {
        if (prevSessionId && !currentId) {
          api.apiNotifySessionEnd(prevSessionId)
        } else if (currentId && !prevSessionId) {
          api.apiNotifySessionStart(currentId)
        }
        prevSessionId = currentId
      }
    })

    const cleanups: Array<() => void> = [unsubscribeStore]

    cleanups.push(
      api.onApiGetSessions((_event, requestId) => {
        const sessions = useSessionStore.getState().sessions
        api.apiRespondSessions(requestId, sessions.map(toSessionSummary))
      }),
    )

    cleanups.push(api.onApiReviewExport((requestId, sessionId, options) => {
      const session = store.getState().sessions.find(item => item.id === sessionId)
      if (!session) return api.apiRespondReviewExport(requestId, { status: 404, error: 'Session not found' })
      const version = selectedReviewVersion(session)
      if (!options.allowPending && version.merge?.groups.some(group => group.status === 'pending')) {
        return api.apiRespondReviewExport(requestId, { status: 409, error: 'Review has pending sections. Pass --allow-pending to export them.' })
      }
      if ((options.format === 'srt' || options.format === 'vtt') && !canExportTimed(version)) {
        return api.apiRespondReviewExport(requestId, { status: 422, error: 'Subtitle export requires valid timestamps for every segment.' })
      }
      const content = reviewExport(session, options.format, options.purpose)
      api.apiRespondReviewExport(requestId, { status: 200, content })
    }))

    cleanups.push(
      api.onApiGetSessionDetail((_event, requestId, sessionId) => {
        void (async () => {
          const session = useSessionStore.getState().sessions.find(s => s.id === sessionId)
          if (!session) {
            api.apiRespondSessionDetail(requestId, null)
            return
          }
          let fingerprint: string | undefined
          try {
            const preference = useSettingsStore.getState().settings.aiPostProcess?.preferCorrectedText || 'auto'
            fingerprint = await inputFingerprint(session, preference)
          } catch {
            // Non-fatal if WebCrypto is unavailable in a restricted test context.
          }
          api.apiRespondSessionDetail(requestId, toSessionDetail(session, fingerprint))
        })()
      }),
    )

    cleanups.push(
      api.onApiSearchSessions((_event, requestId, query) => {
        const lowerQuery = query.toLowerCase()
        const sessions = useSessionStore.getState().sessions.filter(s =>
          s.title.toLowerCase().includes(lowerQuery)
          || (s.transcript ?? '').toLowerCase().includes(lowerQuery),
        )
        api.apiRespondSearchSessions(requestId, sessions.map(toSessionSummary))
      }),
    )

    cleanups.push(
      api.onApiGetTopics((_event, requestId) => {
        api.apiRespondTopics(requestId, getTopics())
      }),
    )

    cleanups.push(
      api.onApiGetTags((_event, requestId) => {
        api.apiRespondTags(requestId, getTags())
      }),
    )

    cleanups.push(
      api.onApiGetRecordingStatus((_event, requestId) => {
        const { recordingState, currentSessionId } = useSessionStore.getState()
        const status: ApiRecordingStatus = {
          isRecording: recordingState === 'recording',
          currentSessionId,
          recordingState,
        }
        api.apiRespondRecordingStatus(requestId, status)
      }),
    )

    if (api.onCliTranscribeSubmit && api.cliRespondTranscribeSubmit) {
      const respondSubmit = api.cliRespondTranscribeSubmit
      cleanups.push(
        api.onCliTranscribeSubmit((requestId, payload) => {
          void (async () => {
            try {
              if (restoringBackup) {
                throw new TranscribeError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法发起转写任务，请等待恢复完成后重试')
              }
              const sourceFingerprint = `sha256:${payload.contentSha256}`
              let effectiveKey = payload.idempotencyKey
              let aliasIdempotencyKey: string | undefined
              let pendingSessionId: string | undefined
              if (payload.idempotencyKeyAuto) {
                try {
                  const pending = await fileTaskApi().findPendingReservation?.(sourceFingerprint)
                  if (pending && !isIdempotencyKeyInFlight(pending.idempotencyKey)) {
                    if (payload.idempotencyKey && payload.idempotencyKey !== pending.idempotencyKey) {
                      aliasIdempotencyKey = payload.idempotencyKey
                    }
                    effectiveKey = pending.idempotencyKey
                    pendingSessionId = pending.sessionId
                  }
                } catch {
                  // Non-fatal: continue with the auto-generated key if lookup is unavailable.
                }
              }
              const executeSubmit = async () => {
                for (const checkKey of aliasIdempotencyKey && effectiveKey ? [effectiveKey, aliasIdempotencyKey] : effectiveKey ? [effectiveKey] : []) {
                  const existing = await fileTaskApi().findByIdempotencyKey?.(checkKey)
                  if (existing) {
                    if (!existing.sourceFingerprint || existing.sourceFingerprint !== sourceFingerprint) {
                      throw new TranscribeError('TASK_IN_PROGRESS', '该幂等键已关联其他录音文件，请更换幂等键或查询原任务')
                    }
                    return existing
                  }
                }
                // Bind auto-generated alias key durably on the reservation BEFORE slow file read/decoding
                // so a crash or disconnect during decoding still lets explicit replay of aliasIdempotencyKey locate the reservation.
                if (effectiveKey && aliasIdempotencyKey && pendingSessionId && fileTaskApi().reserveImport) {
                  const bound = await fileTaskApi().reserveImport!(effectiveKey, sourceFingerprint, pendingSessionId, aliasIdempotencyKey)
                  if (bound.existingTask) return bound.existingTask
                }
                if (!api.cliReadImport) {
                  throw new TranscribeError('LIBRARY_UNAVAILABLE', '当前桌面版本不支持 CLI 文件导入')
                }
                const imported = await api.cliReadImport(payload.importToken)
                const bytes = imported.bytes instanceof Uint8Array
                  ? imported.bytes
                  : new Uint8Array(imported.bytes)
                // Avoid copying the entire file buffer on the normal zero-offset ArrayBuffer IPC path.
                const blobPart: BlobPart =
                  bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
                    ? bytes.buffer
                    : bytes.slice().buffer
                const file = new File([blobPart], imported.fileName || payload.fileName)
                return submitVolcAudioFileUnlocked(file, {
                  source: 'cli',
                  title: payload.title,
                  idempotencyKey: effectiveKey,
                  aliasIdempotencyKey,
                  contentSha256: imported.contentSha256 || payload.contentSha256,
                })
              }
              const job = await runWithIdempotencyKey(effectiveKey, sourceFingerprint, () =>
                aliasIdempotencyKey
                  ? runWithIdempotencyKey(aliasIdempotencyKey, sourceFingerprint, executeSubmit)
                  : executeSubmit(),
              )
              respondSubmit(requestId, { ok: true, data: toTranscribeTaskView(job, { includeAdoptedVersion: true }) })
            } catch (error) {
              respondSubmit(requestId, { ok: false, error: classifyThrownError(error) })
            }
          })()
        }),
      )
    }

    if (api.onCliTranscribeList && api.cliRespondTranscribeList) {
      const respondList = api.cliRespondTranscribeList
      cleanups.push(
        api.onCliTranscribeList((requestId, limit) => {
          void (async () => {
            try {
              if (restoringBackup) {
                throw new TranscribeError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法读取转写任务，请等待恢复完成后重试')
              }
              const listed = await listTranscribeTasks(limit)
              respondList(requestId, { ok: true, data: listed })
            } catch (error) {
              respondList(requestId, { ok: false, error: classifyThrownError(error) })
            }
          })()
        }),
      )
    }

    if (api.onCliTranscribeStatus && api.cliRespondTranscribeStatus) {
      const respondStatus = api.cliRespondTranscribeStatus
      cleanups.push(
        api.onCliTranscribeStatus((requestId, taskId) => {
          void (async () => {
            try {
              if (restoringBackup) {
                throw new TranscribeError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法查询转写任务，请等待恢复完成后重试')
              }
              const task = await queryTranscribeTask(taskId)
              respondStatus(requestId, { ok: true, data: task })
            } catch (error) {
              respondStatus(requestId, { ok: false, error: classifyThrownError(error) })
            }
          })()
        }),
      )
    }

    if (api.onCliTranscribeRetry && api.cliRespondTranscribeRetry) {
      const respondRetry = api.cliRespondTranscribeRetry
      cleanups.push(
        api.onCliTranscribeRetry((requestId, taskId) => {
          void (async () => {
            try {
              if (restoringBackup) {
                throw new TranscribeError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法重试转写任务，请等待恢复完成后重试')
              }
              const task = await retryTranscribeTask(taskId)
              respondRetry(requestId, { ok: true, data: task })
            } catch (error) {
              respondRetry(requestId, { ok: false, error: classifyThrownError(error) })
            }
          })()
        }),
      )
    }

    if (api.onCliSessionAction && api.cliRespondSessionAction) {
      const respondAction = api.cliRespondSessionAction
      cleanups.push(
        api.onCliSessionAction((requestId, action) => {
          void (async () => {
            try {
              const data = await executeCliSessionAction(action, toSessionDetail)
              respondAction(requestId, { ok: true, data })
            } catch (error) {
              respondAction(requestId, { ok: false, error: classifyCliWriteError(error) })
            }
          })()
        }),
      )
    }

    const notifyUnready = () => api.apiNotifyResponderReady?.(false)
    window.addEventListener('beforeunload', notifyUnready)
    api.apiNotifyResponderReady?.(true)

    return () => {
      window.removeEventListener('beforeunload', notifyUnready)
      api.apiNotifyResponderReady?.(false)
      cleanups.forEach(fn => fn())
    }
  }, [ready])
}
