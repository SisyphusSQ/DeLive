import { create } from 'zustand'
import type { FileTask, TranscriptVersion } from '../../../shared/fileTranscription'
import type { TranscriptSession } from '../types'
import { fileTaskApi, ingestFileTasks } from '../utils/volcFileApi'
import { needsPostMeetingStructureCheck } from '../utils/versionSchema'
import { restoringBackup } from '../services/completeBackup'
import { useReviewDraftStore } from './reviewDraftStore'
import { useSessionStore } from './sessionStore'

export const useFileTaskStore = create<{ jobs: FileTask[]; error: string; ingestionErrors: Record<string,string> }>(()=>({ jobs: [], error: '', ingestionErrors: {} }))
let refreshing: Promise<void> | undefined
let refreshQueued = false
let refreshQueuedRetry = false

const checkedStructureVersions = new WeakMap<TranscriptVersion, Set<string>>()

function structureCheckToken(job: FileTask): string {
  return `${job.id}:${job.version?.id ?? ''}:${job.updatedAt}`
}

export function hasCheckedPostMeetingStructure(existing: TranscriptVersion, job: FileTask): boolean {
  return Boolean(checkedStructureVersions.get(existing)?.has(structureCheckToken(job)))
}

export function markPostMeetingStructureChecked(job: FileTask): void {
  if (!job.version) return
  const session = useSessionStore.getState().sessions.find(s => s.id === job.sessionId)
  const existing = session?.versions?.find(v => v.id === job.version?.id)
  if (!existing) return
  let tokens = checkedStructureVersions.get(existing)
  if (!tokens) {
    tokens = new Set<string>()
    checkedStructureVersions.set(existing, tokens)
  }
  tokens.add(structureCheckToken(job))
}

export async function syncFileTaskIngestion(jobs: FileTask[], retry = false): Promise<void> {
  if (restoringBackup) return
  const previous = useFileTaskStore.getState().ingestionErrors
  const attempted = jobs.filter(
    job => retry || !previous[job.id] || (previous[job.id].includes('保存或放弃校对草稿') && !useReviewDraftStore.getState().drafts[job.sessionId]),
  )
  const attemptedIds = new Set(attempted.map(j => j.id))
  const validJobIds = new Set(jobs.map(j => j.id))
  const nextErrors = await ingestFileTasks(attempted)
  useFileTaskStore.setState((state) => {
    const merged: Record<string, string> = {}
    for (const [id, msg] of Object.entries(state.ingestionErrors)) {
      if (validJobIds.has(id) && !attemptedIds.has(id)) {
        merged[id] = msg
      }
    }
    return { ingestionErrors: { ...merged, ...nextErrors } }
  })
}

export async function syncSingleFileTask(fresh: FileTask): Promise<void> {
  if (restoringBackup) return
  useFileTaskStore.setState((state) => {
    const existing = state.jobs.find(item => item.id === fresh.id)
    if (existing && existing.updatedAt > fresh.updatedAt && (existing.attempt ?? 1) >= (fresh.attempt ?? 1)) {
      return state
    }
    const next = existing
      ? state.jobs.map(item => (item.id === fresh.id ? fresh : item))
      : [fresh, ...state.jobs].sort((a, b) => b.createdAt - a.createdAt)
    return { jobs: next, error: '' }
  })
  if (fresh.status === 'completed' && fresh.version) {
    const nextErrors = await ingestFileTasks([fresh])
    if (!nextErrors[fresh.id]) {
      markPostMeetingStructureChecked(fresh)
    }
    useFileTaskStore.setState((state) => {
      const updated = { ...state.ingestionErrors }
      if (nextErrors[fresh.id]) updated[fresh.id] = nextErrors[fresh.id]
      else delete updated[fresh.id]
      return { ingestionErrors: updated }
    })
  }
}

export function refreshFileTasks(retry = false): Promise<void> {
  if (refreshing) {
    refreshQueued = true
    if (retry) refreshQueuedRetry = true
    return refreshing
  }
  if (!window.electronAPI?.fileTasks || restoringBackup) return Promise.resolve()
  refreshing = (async()=>{
    try {
      const api = fileTaskApi()
      if (api.listSummary && api.get) {
        const { tasks: jobs } = await api.listSummary()
        useFileTaskStore.setState({ jobs, error: '' })
        const previous = useFileTaskStore.getState().ingestionErrors
        const sessions = useSessionStore.getState().sessions
        const sessionMap = new Map(sessions.map(s => [s.id, s]))
        const candidateIds = new Set<string>()
        const fullJobsToIngest: FileTask[] = []
        for (const job of jobs) {
          if (job.status !== 'completed' || !job.version) continue
          const sess = sessionMap.get(job.sessionId)
          if (!sess) continue
          const existingVersion = sess.versions?.find(v => v.id === job.version?.id)
          const saved = Boolean(existingVersion)
          const needsStructure = Boolean(
            existingVersion
            && needsPostMeetingStructureCheck(existingVersion)
            && (retry || !hasCheckedPostMeetingStructure(existingVersion, job)),
          )
          const needsMerge = Boolean(
            job.reconcileBaseId
            && !sess.versions?.some(v => v.merge?.postVersionId === job.version?.id && v.merge?.baseVersionId === job.reconcileBaseId),
          )
          if (saved && !needsStructure && !needsMerge) continue
          const shouldAttempt = retry
            || !previous[job.id]
            || (previous[job.id].includes('保存或放弃校对草稿') && !useReviewDraftStore.getState().drafts[job.sessionId])
          if (!shouldAttempt) continue
          const full = await api.get(job.id)
          if (full) {
            candidateIds.add(full.id)
            fullJobsToIngest.push(full)
          }
        }
        const validJobIds = new Set(jobs.map(j => j.id))
        const nextErrors = fullJobsToIngest.length > 0 ? await ingestFileTasks(fullJobsToIngest) : {}
        for (const full of fullJobsToIngest) {
          if (!nextErrors[full.id]) markPostMeetingStructureChecked(full)
        }
        useFileTaskStore.setState((state) => {
          const merged: Record<string, string> = {}
          for (const [id, msg] of Object.entries(state.ingestionErrors)) {
            if (validJobIds.has(id) && !candidateIds.has(id)) {
              merged[id] = msg
            }
          }
          return { ingestionErrors: { ...merged, ...nextErrors } }
        })
      } else {
        const jobs = await api.list()
        useFileTaskStore.setState({ jobs, error: '' })
        await syncFileTaskIngestion(jobs, retry)
      }
    } catch (e) { useFileTaskStore.setState({ error: (e as Error).message }) }
  })().finally(()=>{
    refreshing = undefined
    if (refreshQueued) {
      const nextRetry = refreshQueuedRetry
      refreshQueued = false
      refreshQueuedRetry = false
      void refreshFileTasks(nextRetry)
    }
  })
  return refreshing
}

export function shouldPollFileTasks(
  jobs: FileTask[],
  sessions: TranscriptSession[],
  ingestionErrors: Record<string, string>,
  drafts: Record<string, unknown>,
): boolean {
  const sessionMap = new Map(sessions.map(s => [s.id, s]))
  for (const job of jobs) {
    if (job.runtimeActive === true) return true
    if (job.runtimeActive === undefined) {
      if (job.status === 'preparing' || job.status === 'uploading' || job.status === 'submitting') return true
      // Only poll queued/processing while auto-polling is active (no error pause like POLL_PAUSED/QUERY_FAILED/URL_EXPIRED).
      if ((job.status === 'queued' || job.status === 'processing') && !job.error) return true
      // Only poll pending cleanup when the task has reached a terminal state where auto-cleanup actually runs.
      if ((job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') && job.cleanup === 'pending') return true
    }
    // Completed task without an already-recorded ingestion error still waiting to be saved.
    if (job.status === 'completed' && job.version && !ingestionErrors[job.id]) {
      const sess = sessionMap.get(job.sessionId)
      if (sess && !sess.versions?.some(v => v.id === job.version?.id)) return true
    }
    // Resume draft-blocked auto-merge as soon as the user finishes or discards the review draft.
    const err = ingestionErrors[job.id]
    if (err && err.includes('保存或放弃校对草稿') && !drafts[job.sessionId]) return true
  }
  return false
}

export function subscribeFileTaskChanges(): () => void {
  const onChanged = window.electronAPI?.fileTasks?.onChanged
  if (!onChanged) return () => {}
  return onChanged((changed) => {
    if (restoringBackup) return
    if (changed.status === 'completed' && changed.version) {
      // Directly queue serialized ingestion for this completed task so concurrent completions are never dropped.
      void syncSingleFileTask(changed)
      return
    }
    useFileTaskStore.setState((state) => {
      const exists = state.jobs.some(item => item.id === changed.id)
      const next = exists
        ? state.jobs.map(item => (item.id === changed.id ? changed : item))
        : [changed, ...state.jobs].sort((a, b) => b.createdAt - a.createdAt)
      return { jobs: next }
    })
  })
}
