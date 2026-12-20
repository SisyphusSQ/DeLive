import type { Tag, TranscriptSession } from '../types'
import {
  deleteSessionById,
  getSessions,
  saveSessions,
  upsertSession,
  upsertSessionWithTags,
  upsertSessions,
} from './sessionStorage'
import {
  normalizeTranscriptSession,
  upgradeTranscriptSessions,
} from './sessionSchema'
import type { TranscriptPersistenceSnapshot } from './sessionSnapshot'
import { hasPostProcessContent } from './transcriptState'

export type SessionProgressSnapshot = TranscriptPersistenceSnapshot

export interface SessionLaunchState {
  sessions: TranscriptSession[]
  recoverableSession: TranscriptSession | null
}

let cachedSessions: TranscriptSession[] = []
let cacheReady = false
let writesBlocked = false
const pendingWrites = new Set<Promise<unknown>>()
function trackWrite<T>(operation: Promise<T>): Promise<T> { pendingWrites.add(operation); void operation.finally(() => pendingWrites.delete(operation)).catch(() => {}); return operation }
const durableWrites = new Map<string, Promise<TranscriptSession[]>>()
const sessionRevisions = new Map<string, number>()

function getSessionRevision(sessionId: string): number {
  return sessionRevisions.get(sessionId) ?? 0
}

function bumpSessionRevision(sessionId: string): number {
  const next = getSessionRevision(sessionId) + 1
  sessionRevisions.set(sessionId, next)
  return next
}

function normalizeSession(session: TranscriptSession): TranscriptSession {
  return normalizeTranscriptSession(session)
}

function getCachedSessions(): TranscriptSession[] {
  return cachedSessions.map(normalizeSession)
}

function getCachedSessionById(sessionId: string): TranscriptSession | undefined {
  return cachedSessions.find(session => session.id === sessionId)
}

function replaceSingleCachedSession(nextSession: TranscriptSession): TranscriptSession[] {
  const normalized = normalizeSession(nextSession)
  cachedSessions = cachedSessions.map(session => (session.id === normalized.id ? normalized : session))
  bumpSessionRevision(normalized.id)
  cacheReady = true
  return cachedSessions
}

function updateCachedSessions(sessions: TranscriptSession[]): TranscriptSession[] {
  cachedSessions = sessions.map(normalizeSession)
  cacheReady = true
  return cachedSessions
}

function persistSessions(sessions: TranscriptSession[]): TranscriptSession[] {
  const previousById = new Map(cachedSessions.map(s => [s.id, s]))
  const inFlightIds = new Set(durableWrites.keys())
  const priorDurable = Array.from(durableWrites.values())

  // Compute per-session field deltas for sessions that have an in-flight durable write (R3-F02),
  // so deleting a topic/tag never clobbers a concurrent CLI summary/mindMap write!
  const inFlightFieldDeltas = new Map<string, Partial<TranscriptSession>>()
  for (const incoming of sessions) {
    if (!inFlightIds.has(incoming.id)) continue
    const prev = previousById.get(incoming.id)
    if (!prev) continue
    const delta: Partial<TranscriptSession> = {}
    if (incoming.topicId !== prev.topicId) delta.topicId = incoming.topicId
    if (JSON.stringify(incoming.tagIds || []) !== JSON.stringify(prev.tagIds || [])) {
      const removed = (prev.tagIds || []).filter(tid => !(incoming.tagIds || []).includes(tid))
      if (removed.length > 0) delta.tagIds = incoming.tagIds
    }
    if (Object.keys(delta).length > 0) inFlightFieldDeltas.set(incoming.id, delta)
  }

  const nextSessions = updateCachedSessions(sessions.map((incoming) => {
    if (!inFlightIds.has(incoming.id)) return incoming
    const prev = previousById.get(incoming.id)
    if (!prev) return incoming
    const delta = inFlightFieldDeltas.get(incoming.id)
    if (!delta) return prev
    const patched: Partial<TranscriptSession> = {}
    if (Object.prototype.hasOwnProperty.call(delta, 'topicId') && (delta.topicId !== undefined || prev.topicId !== undefined)) {
      patched.topicId = delta.topicId
    }
    if (delta.tagIds !== undefined) {
      const removedSet = new Set((prev.tagIds || []).filter(tid => !delta.tagIds!.includes(tid)))
      patched.tagIds = (prev.tagIds || []).filter(tid => !removedSet.has(tid))
    }
    return { ...prev, ...patched }
  }))
  for (const session of nextSessions) {
    if (!inFlightIds.has(session.id) || inFlightFieldDeltas.has(session.id)) {
      bumpSessionRevision(session.id)
    }
  }

  if (priorDurable.length === 0) {
    void trackWrite(saveSessions(nextSessions)).catch((error) => {
      console.error('[sessionRepository] Failed to persist sessions:', error)
    })
    return nextSessions
  }

  // Wait for in-flight single-session durable writes to finish, then re-apply any tag/topic removals onto fresh cache.
  const operation = (async () => {
    await Promise.allSettled(priorDurable)
    while (durableWrites.size > 0) {
      await Promise.allSettled([...durableWrites.values()])
    }
    const latest = cachedSessions.map((session) => {
      const delta = inFlightFieldDeltas.get(session.id)
      if (!delta) return session
      const prev = previousById.get(session.id)
      const patched: Partial<TranscriptSession> = {}
      if (Object.prototype.hasOwnProperty.call(delta, 'topicId')) {
        if (delta.topicId !== undefined || session.topicId === prev?.topicId) {
          patched.topicId = delta.topicId
        }
      }
      if (delta.tagIds !== undefined) {
        const removedSet = new Set((prev?.tagIds || []).filter(tid => !delta.tagIds!.includes(tid)))
        patched.tagIds = (session.tagIds || []).filter(tid => !removedSet.has(tid))
      }
      return normalizeSession({ ...session, ...patched })
    })
    cachedSessions = latest
    await saveSessions(latest)
  })()
  void trackWrite(operation).catch((error) => {
    console.error('[sessionRepository] Failed to persist sessions:', error)
  })

  return nextSessions
}

function persistSingleSession(sessionId: string, sessions: TranscriptSession[]): TranscriptSession[] {
  const nextSessions = updateCachedSessions(sessions)
  bumpSessionRevision(sessionId)
  const previous = durableWrites.get(sessionId) ?? Promise.resolve([])
  const operation = previous.catch(() => []).then(async () => {
    const target = getCachedSessionById(sessionId)
    if (target) await upsertSession(normalizeSession(target))
    return cachedSessions
  })
  durableWrites.set(sessionId, operation)
  void operation.catch((error) => {
    console.error('[sessionRepository] Failed to persist session:', error)
  }).finally(() => {
    if (durableWrites.get(sessionId) === operation) durableWrites.delete(sessionId)
  })

  return nextSessions
}

function persistSessionBatch(sessionIds: string[], sessions: TranscriptSession[]): TranscriptSession[] {
  const nextSessions = updateCachedSessions(sessions)
  const targets = nextSessions.filter((session) => sessionIds.includes(session.id))

  if (targets.length === 0) {
    return nextSessions
  }

  void trackWrite(upsertSessions(targets)).catch((error) => {
    console.error('[sessionRepository] Failed to persist session batch:', error)
  })

  return nextSessions
}

function persistSessionDeletion(sessionId: string, sessions: TranscriptSession[]): TranscriptSession[] {
  const nextSessions = updateCachedSessions(sessions)
  // R5-F05: Advance revision and serialize deletion on durableWrites so an in-flight
  // CLI async prepare/commit for the same draft session can never resurrect it in IDB.
  bumpSessionRevision(sessionId)
  const previous = durableWrites.get(sessionId) ?? Promise.resolve([])
  const operation = previous.catch(() => []).then(async () => {
    await deleteSessionById(sessionId)
    return cachedSessions
  })
  durableWrites.set(sessionId, operation)
  void trackWrite(operation).catch((error) => {
    console.error('[sessionRepository] Failed to delete session:', error)
  }).finally(() => {
    if (durableWrites.get(sessionId) === operation) durableWrites.delete(sessionId)
  })

  return nextSessions
}

function updateSessionCollection(
  sessions: TranscriptSession[],
  sessionId: string,
  updates: Partial<TranscriptSession>
): TranscriptSession[] {
  const now = Date.now()

  return sessions.map((session) => {
    if (session.id !== sessionId) {
      return session
    }

    return {
      ...session,
      ...updates,
      updatedAt: now,
      lastPersistedAt: updates.lastPersistedAt ?? session.lastPersistedAt ?? now,
    }
  })
}

export const sessionRepository = {
  async waitForSessionWrite(sessionId: string): Promise<void> {
    await durableWrites.get(sessionId)
  },

  async snapshot(): Promise<TranscriptSession[]> {
    await Promise.all([...pendingWrites, ...durableWrites.values()])
    const sessions = cacheReady ? getCachedSessions() : await getSessions()
    // Persist the complete current cache so earlier reported write failures cannot be hidden in a backup.
    await saveSessions(sessions)
    return structuredClone(sessions)
  },
  async loadForLaunch(): Promise<SessionLaunchState> {
    const loadedSessions = await getSessions()
    const upgraded = upgradeTranscriptSessions(loadedSessions)
    let sessions = upgraded.sessions.map(normalizeSession)
    cachedSessions = sessions
    cacheReady = true
    const interruptedSessionIds: string[] = []
    const now = Date.now()

    sessions = sessions.map((session) => {
      const error = 'AI 任务因应用退出而中断，请手动重新生成'
      const interruptedAi = session.postProcess?.status === 'pending' || session.mindMap?.status === 'pending'
        || session.askHistory?.some(turn => turn.status === 'pending')
        || ['detecting', 'correcting'].includes(session.correction?.status || '')
      if (interruptedAi) {
        interruptedSessionIds.push(session.id)
        session = { ...session,
          postProcess: session.postProcess?.status === 'pending' ? { ...session.postProcess, status: 'error', error } : session.postProcess,
          mindMap: session.mindMap?.status === 'pending' ? { ...session.mindMap, status: 'error', error } : session.mindMap,
          askHistory: session.askHistory?.map(turn => turn.status === 'pending' ? { ...turn, status: 'error', error } : turn),
          correction: session.correction && ['detecting', 'correcting'].includes(session.correction.status)
            ? { ...session.correction, status: 'error', error } : session.correction,
        }
      }
      if (session.status !== 'recording') {
        return session
      }

      interruptedSessionIds.push(session.id)
      return {
        ...session,
        realtime: session.realtime?.map(r => r.status === 'streaming' ? { ...r, status: 'incomplete' as const, errorCode: 'APP_INTERRUPTED' } : r),
        status: 'interrupted',
        wasInterrupted: true,
        updatedAt: now,
        lastPersistedAt: session.lastPersistedAt ?? now,
      }
    })

    const sessionIdsToPersist = upgraded.changed
      ? Array.from(new Set([
        ...sessions.map((session) => session.id),
        ...interruptedSessionIds,
      ]))
      : interruptedSessionIds

    if (sessionIdsToPersist.length > 0) {
      sessions = persistSessionBatch(sessionIdsToPersist, sessions)
    }

    const recoverableSession = sessions.find((session) => {
      if (session.status !== 'interrupted') {
        return false
      }

      return Boolean(
        session.transcript
        || session.audioRecordingId
        || session.tokens?.length
        || hasPostProcessContent(session.postProcess),
      )
    }) || null

    return { sessions, recoverableSession }
  },

  createDraft(session: TranscriptSession): TranscriptSession[] {
    const now = Date.now()
    const draftSession = normalizeSession({
      ...session,
      status: 'recording',
      lastPersistedAt: now,
      updatedAt: now,
    })

    const baseSessions = cacheReady ? getCachedSessions() : []
    const sessions = [draftSession, ...baseSessions]
    return persistSingleSession(draftSession.id, sessions)
  },

  setWritesBlocked(blocked: boolean): void {
    writesBlocked = blocked
  },

  isWritesBlocked(): boolean {
    return writesBlocked
  },

  trackExternalWrite<T>(fn: () => Promise<T>): Promise<T> {
    if (writesBlocked) return Promise.reject(new Error('正在恢复备份，暂不能修改会议资料'))
    let operation: Promise<T>
    try {
      operation = fn()
    } catch (error) {
      return Promise.reject(error)
    }
    return trackWrite(operation)
  },

  async waitForPendingWrites(): Promise<void> {
    while (pendingWrites.size > 0 || durableWrites.size > 0) {
      await Promise.allSettled([...pendingWrites, ...durableWrites.values()])
    }
  },

  async addCompletedSession(session: TranscriptSession): Promise<TranscriptSession[]> {
    if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
    const completed = normalizeSession(session)
    await trackWrite(upsertSession(completed))
    const remaining = getCachedSessions().filter(item => item.id !== completed.id)
    return updateCachedSessions([completed, ...remaining])
  },

  updateMetadata(sessionId: string, updates: Partial<TranscriptSession>): TranscriptSession[] {
    const sessions = updateSessionCollection(getCachedSessions(), sessionId, updates)
    return persistSingleSession(sessionId, sessions)
  },

  getLatestCachedSessions(): TranscriptSession[] {
    return cachedSessions
  },

  async mutateDurable(sessionId: string, update: (current: TranscriptSession) => Partial<TranscriptSession>): Promise<TranscriptSession[]> {
    if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
    const previous = durableWrites.get(sessionId) ?? Promise.resolve([])
    const operation = previous.catch(() => []).then(async () => {
      if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
      const current = getCachedSessionById(sessionId)
      if (!current) throw new Error('会话不存在')
      const patch = { ...update(current), updatedAt: Date.now() }
      const nextSession = normalizeSession({ ...current, ...patch })
      await upsertSession(nextSession)
      const latest = getCachedSessionById(sessionId)
      const merged = latest && latest !== current
        ? normalizeSession({ ...latest, ...patch, updatedAt: Math.max(latest.updatedAt, nextSession.updatedAt) })
        : nextSession
      return replaceSingleCachedSession(merged)
    })
    durableWrites.set(sessionId, operation)
    try { return await operation } finally { if (durableWrites.get(sessionId) === operation) durableWrites.delete(sessionId) }
  },

  async updateMetadataDurable(sessionId: string, updates: Partial<TranscriptSession>): Promise<TranscriptSession[]> {
    return this.mutateDurable(sessionId, () => updates)
  },

  async mutateDurableAsync<TResult = void>(
    sessionId: string,
    prepare: (current: TranscriptSession) => Promise<{
      patch: Partial<TranscriptSession>
      resolveTags?: () => {
        nextTags?: Tag[]
        previousTags?: Tag[]
        patchTagIds?: string[]
        tagRevBeforeCommit?: number
      } | undefined
      validateBeforeCommit?: () => void
      reconcileAfterPersist?: (context: {
        latestSession: TranscriptSession
        finalPatch: Partial<TranscriptSession>
        beforePersist: TranscriptSession
        sessionChanged: boolean
        tagsChanged: boolean
        topicsChanged: boolean
        hasCommittedTags: boolean
      }) => Promise<{
        patch: Partial<TranscriptSession>
        nextTags?: Tag[]
        finalTags?: Tag[]
      }> | {
        patch: Partial<TranscriptSession>
        nextTags?: Tag[]
        finalTags?: Tag[]
      }
      mergeAfterPersist?: (latest: TranscriptSession, finalPatch: Partial<TranscriptSession>, beforePersist: TranscriptSession) => Partial<TranscriptSession>
      getTagRevision?: () => number
      getTopicRevision?: () => number
      getCurrentDesktopTags?: () => Tag[]
      restoreTagsOnSessionDeleted?: (tags: Tag[]) => Promise<void>
      bumpTagRevision?: () => void
      result?: TResult
    }>,
  ): Promise<{ sessions: TranscriptSession[]; updated: TranscriptSession; result: TResult; finalTags?: Tag[] }> {
    if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
    const previous = durableWrites.get(sessionId) ?? Promise.resolve([])
    let result!: TResult
    let updated!: TranscriptSession
    let outFinalTags: Tag[] | undefined
    const operation = previous.catch(() => []).then(async () => {
      if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
      let current = getCachedSessionById(sessionId)
      if (!current) throw new Error('会话不存在')
      let startRev = getSessionRevision(sessionId)

      // Re-prepare only when the target session's own revision advanced during async preparation (R3-F07).
      let prepared = await prepare(current)
      let attempts = 0
      while (getSessionRevision(sessionId) !== startRev && attempts < 4) {
        if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
        current = getCachedSessionById(sessionId)
        if (!current) throw new Error('会话不存在')
        startRev = getSessionRevision(sessionId)
        prepared = await prepare(current)
        attempts++
      }
      if (getSessionRevision(sessionId) !== startRev) {
        throw Object.assign(new Error('会议正在被持续并发修改，未能获取稳定快照，请稍后重试'), { code: 'CONFLICT' })
      }
      if (!getCachedSessionById(sessionId)) {
        throw new Error('会话不存在')
      }

      if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
      const resolvedTags = prepared.resolveTags?.()
      prepared.validateBeforeCommit?.()
      const readTagRev = prepared.getTagRevision
      const readTopicRev = prepared.getTopicRevision
      let lastTagRev = resolvedTags?.tagRevBeforeCommit ?? (readTagRev ? readTagRev() : 0)
      let lastTopicRev = readTopicRev ? readTopicRev() : 0
      const finalPatch: Partial<TranscriptSession> = {
        ...prepared.patch,
        ...(resolvedTags?.patchTagIds ? { tagIds: resolvedTags.patchTagIds } : {}),
        updatedAt: Date.now(),
      }
      const beforePersist = current
      let lastSessionRev = startRev
      let committedSession = normalizeSession({ ...beforePersist, ...finalPatch })
      let hasCommittedTags = resolvedTags?.nextTags !== undefined
      let finalTags: Tag[] | undefined = resolvedTags?.nextTags

      await upsertSessionWithTags(committedSession, resolvedTags?.nextTags, {
        previousSession: beforePersist,
        previousTags: resolvedTags?.previousTags,
      })

      const rollbackCommittedState = async (primaryError: unknown): Promise<never> => {
        const latestDesktopSession = getCachedSessionById(sessionId)
        const rollbackTags = hasCommittedTags ? prepared.getCurrentDesktopTags?.() : undefined
        try {
          if (latestDesktopSession) {
            await upsertSessionWithTags(latestDesktopSession, rollbackTags)
          } else {
            await deleteSessionById(sessionId)
            if (rollbackTags && prepared.restoreTagsOnSessionDeleted) {
              await prepared.restoreTagsOnSessionDeleted(rollbackTags)
            }
          }
        } catch (rollbackError) {
          const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError ?? '未知错误')
          const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError ?? '未知错误')
          throw new Error(`并发合并持久化失败（${primaryMsg}），且补偿回滚失败（${rollbackMsg}）`)
        }
        throw primaryError
      }

      // Convergence loop (R4-F01, R4-F02, R4-F03, R5-F01, R5-F03, R5-F04):
      // Re-merge and re-persist atomically whenever desktop mutates the target session, tag catalog,
      // or topic catalog while a persistence round is in flight; only update cachedSessions after a clean round.
      const MAX_CONVERGENCE_ROUNDS = 6
      let convergenceRound = 0
      const hasSessionDelta = () => getSessionRevision(sessionId) !== lastSessionRev
      const hasTagDelta = () => Boolean(readTagRev && readTagRev() !== lastTagRev)
      const hasTopicDelta = () => Boolean(readTopicRev && readTopicRev() !== lastTopicRev)

      while (hasSessionDelta() || hasTagDelta() || hasTopicDelta()) {
        if (writesBlocked) {
          await rollbackCommittedState(new Error('正在恢复备份，暂不能修改会议资料'))
        }
        if (convergenceRound >= MAX_CONVERGENCE_ROUNDS) {
          await rollbackCommittedState(
            Object.assign(new Error('会议或标签正在被持续并发修改，未能收敛到稳定状态，请稍后重试'), { code: 'CONFLICT' }),
          )
        }

        const sessionChanged = hasSessionDelta()
        const tagsChanged = hasTagDelta()
        const topicsChanged = hasTopicDelta()
        const latestSession = getCachedSessionById(sessionId)
        if (!latestSession) {
          await rollbackCommittedState(new Error('会话不存在'))
        }

        const revBeforeRePersist = getSessionRevision(sessionId)
        const tagRevBeforeRePersist = readTagRev ? readTagRev() : lastTagRev
        const topicRevBeforeRePersist = readTopicRev ? readTopicRev() : lastTopicRev

        let reconciled: { patch: Partial<TranscriptSession>; nextTags?: Tag[]; finalTags?: Tag[] }
        try {
          if (prepared.reconcileAfterPersist) {
            reconciled = await prepared.reconcileAfterPersist({
              latestSession: latestSession!,
              finalPatch,
              beforePersist,
              sessionChanged,
              tagsChanged,
              topicsChanged,
              hasCommittedTags,
            })
          } else {
            const mergedPatch = prepared.mergeAfterPersist
              ? prepared.mergeAfterPersist(latestSession!, finalPatch, beforePersist)
              : finalPatch
            reconciled = { patch: mergedPatch }
          }
        } catch (error) {
          await rollbackCommittedState(error)
        }

        const mergedSession = normalizeSession({
          ...latestSession!,
          ...reconciled!.patch,
          updatedAt: Math.max(latestSession!.updatedAt, committedSession.updatedAt),
        })

        try {
          await upsertSessionWithTags(mergedSession, reconciled!.nextTags)
        } catch (error) {
          await rollbackCommittedState(error)
        }

        committedSession = mergedSession
        if (reconciled!.nextTags !== undefined) {
          hasCommittedTags = true
          finalTags = reconciled!.finalTags ?? reconciled!.nextTags
        } else if (reconciled!.finalTags !== undefined) {
          finalTags = reconciled!.finalTags
        }
        lastSessionRev = revBeforeRePersist
        lastTagRev = tagRevBeforeRePersist
        lastTopicRev = topicRevBeforeRePersist
        convergenceRound++
      }

      const nextSessions = replaceSingleCachedSession(committedSession)
      if (hasCommittedTags) {
        prepared.bumpTagRevision?.()
      }
      updated = committedSession
      result = prepared.result as TResult
      outFinalTags = finalTags
      return nextSessions
    })
    durableWrites.set(sessionId, operation)
    try {
      const sessions = await operation
      return { sessions, updated, result, finalTags: outFinalTags }
    } finally {
      if (durableWrites.get(sessionId) === operation) durableWrites.delete(sessionId)
    }
  },

  syncInMemoryProgress(sessionId: string, snapshot: SessionProgressSnapshot): TranscriptSession[] | null {
    // R5-F02: Mirror live recording transcript updates into repository cache & revision
    // immediately (without extra IDB writes) so CLI read/write snapshots stay 100% aligned.
    if (!getCachedSessionById(sessionId)) return null
    const sessions = updateSessionCollection(getCachedSessions(), sessionId, {
      realtime: snapshot.realtime,
      transcript: snapshot.transcript,
      tokens: snapshot.tokens,
      providerId: snapshot.providerId,
      speakers: snapshot.speakers,
      segments: snapshot.segments,
      sourceMeta: snapshot.sourceMeta,
      postProcess: snapshot.postProcess,
      status: 'recording',
    })
    const nextSessions = updateCachedSessions(sessions)
    bumpSessionRevision(sessionId)
    return nextSessions
  },

  saveProgress(sessionId: string, snapshot: SessionProgressSnapshot): TranscriptSession[] {
    const now = Date.now()
    const sessions = updateSessionCollection(getCachedSessions(), sessionId, {
      realtime: snapshot.realtime,
      transcript: snapshot.transcript,
      tokens: snapshot.tokens,
      providerId: snapshot.providerId,
      speakers: snapshot.speakers,
      segments: snapshot.segments,
      sourceMeta: snapshot.sourceMeta,
      postProcess: snapshot.postProcess,
      status: 'recording',
      lastPersistedAt: now,
    })

    return persistSingleSession(sessionId, sessions)
  },

  completeSession(sessionId: string, snapshot: SessionProgressSnapshot): TranscriptSession[] {
    const now = Date.now()
    const sessions = updateSessionCollection(getCachedSessions(), sessionId, {
      realtime: snapshot.realtime,
      transcript: snapshot.transcript,
      tokens: snapshot.tokens,
      providerId: snapshot.providerId,
      speakers: snapshot.speakers,
      segments: snapshot.segments,
      sourceMeta: snapshot.sourceMeta,
      postProcess: snapshot.postProcess,
      status: 'completed',
      lastPersistedAt: now,
    })

    return persistSingleSession(sessionId, sessions)
  },

  acknowledgeInterrupted(sessionId: string): TranscriptSession[] {
    const sessions = updateSessionCollection(getCachedSessions(), sessionId, {
      status: 'completed',
    })

    return persistSingleSession(sessionId, sessions)
  },

  replaceAllSessions(sessions: TranscriptSession[]): TranscriptSession[] {
    return persistSessions(sessions)
  },

  isCacheReady(): boolean {
    return cacheReady
  },

  async withSessionLock<T>(
    sessionId: string,
    fn: (current: TranscriptSession | undefined) => Promise<T>,
  ): Promise<T> {
    if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
    const previous = durableWrites.get(sessionId) ?? Promise.resolve([])
    let result!: T
    const operation = previous.catch(() => []).then(async () => {
      if (writesBlocked) throw new Error('正在恢复备份，暂不能修改会议资料')
      const current = getCachedSessions().find(session => session.id === sessionId)
      result = await fn(current)
      return getCachedSessions()
    })
    durableWrites.set(sessionId, operation)
    try {
      await operation
      return result
    } finally {
      if (durableWrites.get(sessionId) === operation) durableWrites.delete(sessionId)
    }
  },

  deleteSession(sessionId: string): TranscriptSession[] {
    const sessions = getCachedSessions().filter((session) => session.id !== sessionId)
    return persistSessionDeletion(sessionId, sessions)
  },

  async deleteSessionDurable(sessionId: string): Promise<TranscriptSession[]> {
    const previous = durableWrites.get(sessionId) ?? Promise.resolve([])
    const operation = previous.catch(() => []).then(async () => {
      bumpSessionRevision(sessionId)
      await deleteSessionById(sessionId)
      return updateCachedSessions(getCachedSessions().filter(session => session.id !== sessionId))
    })
    durableWrites.set(sessionId, operation)
    try { return await operation } finally { if (durableWrites.get(sessionId) === operation) durableWrites.delete(sessionId) }
  },
}
