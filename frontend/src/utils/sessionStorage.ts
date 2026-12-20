import type { Tag, TranscriptSession } from '../types'
import {
  allocateNextTagsVersion,
  createTransaction,
  getMetaValue,
  getStoredTagsVersion,
  META_KEY_SESSIONS_MIGRATED,
  openAppDatabase,
  removeLocalStorageItem,
  runSerializedTagIdbWrite,
  SESSION_STORE,
  SESSION_UPDATED_AT_INDEX,
  setMetaValue,
  STORAGE_KEYS,
  supportsIndexedDb,
  TAGS_SINGLETON_KEY,
  TAGS_STORE,
} from './storageShared'

function getLegacySessionsFromLocalStorage(): TranscriptSession[] {
  const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.SESSIONS) || '[]')
  if (!Array.isArray(value)) throw new Error('会话存储格式无效，原数据未修改')
  return value
}

function saveLegacySessionsToLocalStorage(sessions: TranscriptSession[]): void {
  localStorage.setItem(STORAGE_KEYS.SESSIONS, JSON.stringify(sessions))
}

function clearLegacySessionsFromLocalStorage(): void {
  removeLocalStorageItem(
    STORAGE_KEYS.SESSIONS,
    'Failed to clear sessions from localStorage:',
  )
}

function upsertLegacySessionInLocalStorage(session: TranscriptSession): void {
  const sessions = getLegacySessionsFromLocalStorage()
  const index = sessions.findIndex((item) => item.id === session.id)

  if (index === -1) {
    sessions.unshift(session)
  } else {
    sessions[index] = session
  }

  saveLegacySessionsToLocalStorage(sortSessions(sessions))
}

function deleteLegacySessionFromLocalStorage(id: string): void {
  saveLegacySessionsToLocalStorage(
    sortSessions(getLegacySessionsFromLocalStorage().filter((session) => session.id !== id)),
  )
}

function sortSessions(sessions: TranscriptSession[]): TranscriptSession[] {
  return [...sessions].sort((left, right) => {
    const leftTs = Math.max(left.createdAt || 0, left.updatedAt || 0)
    const rightTs = Math.max(right.createdAt || 0, right.updatedAt || 0)
    return rightTs - leftTs
  })
}

async function readSessionsFromIndexedDb(): Promise<TranscriptSession[]> {
  const db = await openAppDatabase()
  return createTransaction<TranscriptSession[]>(db, SESSION_STORE, 'readonly', (store, resolve, reject) => {
    const sessions: TranscriptSession[] = []
    const source = store.indexNames.contains(SESSION_UPDATED_AT_INDEX)
      ? store.index(SESSION_UPDATED_AT_INDEX)
      : store
    const request = source.openCursor(null, 'prev')

    request.onerror = () => reject(request.error ?? new Error('Failed to read sessions from IndexedDB'))
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        resolve(source === store ? sortSessions(sessions) : sessions)
        return
      }

      sessions.push(cursor.value as TranscriptSession)
      cursor.continue()
    }
  })
}

async function replaceSessionsInIndexedDb(sessions: TranscriptSession[]): Promise<void> {
  const db = await openAppDatabase()
  const sortedSessions = sortSessions(sessions)

  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(SESSION_STORE, 'readwrite')
    const store = transaction.objectStore(SESSION_STORE)
    const clearRequest = store.clear()

    clearRequest.onerror = () => reject(clearRequest.error ?? new Error('Failed to clear IndexedDB sessions'))
    clearRequest.onsuccess = () => {
      for (const session of sortedSessions) {
        store.put(session)
      }
    }

    transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('Failed to replace IndexedDB sessions'))
    transaction.oncomplete = () => resolve()
  })
}

async function upsertSessionInIndexedDb(session: TranscriptSession): Promise<void> {
  const db = await openAppDatabase()
  await createTransaction<void>(db, SESSION_STORE, 'readwrite', (store, resolve, reject) => {
    const request = store.put(session)
    request.onerror = () => reject(request.error ?? new Error('Failed to upsert session in IndexedDB'))
    request.onsuccess = () => resolve()
  })
}

async function upsertSessionsInIndexedDb(sessions: TranscriptSession[]): Promise<void> {
  if (sessions.length === 0) {
    return
  }

  const db = await openAppDatabase()
  const sortedSessions = sortSessions(sessions)

  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(SESSION_STORE, 'readwrite')
    const store = transaction.objectStore(SESSION_STORE)

    for (const session of sortedSessions) {
      store.put(session)
    }

    transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('Failed to upsert sessions in IndexedDB'))
    transaction.oncomplete = () => resolve()
  })
}

async function deleteSessionFromIndexedDb(id: string): Promise<void> {
  const db = await openAppDatabase()
  await createTransaction<void>(db, SESSION_STORE, 'readwrite', (store, resolve, reject) => {
    const request = store.delete(id)
    request.onerror = () => reject(request.error ?? new Error('Failed to delete session from IndexedDB'))
    request.onsuccess = () => resolve()
  })
}

async function ensureSessionMigration(): Promise<void> {
  if (!supportsIndexedDb()) {
    return
  }

  const migrated = await getMetaValue<boolean>(META_KEY_SESSIONS_MIGRATED)
  if (migrated) {
    return
  }

  const legacySessions = getLegacySessionsFromLocalStorage()
  if (legacySessions.length > 0) {
    await replaceSessionsInIndexedDb(legacySessions)
    clearLegacySessionsFromLocalStorage()
  }

  await setMetaValue(META_KEY_SESSIONS_MIGRATED, true)
}

export async function getSessions(): Promise<TranscriptSession[]> {
  if (!supportsIndexedDb()) return getLegacySessionsFromLocalStorage()
  await ensureSessionMigration()
  return readSessionsFromIndexedDb()
}

export async function saveSessions(sessions: TranscriptSession[]): Promise<void> {
  const sorted = sortSessions(sessions)
  if (!supportsIndexedDb()) { saveLegacySessionsToLocalStorage(sorted); return }
  await ensureSessionMigration()
  await replaceSessionsInIndexedDb(sorted)
}

async function upsertSessionWithTagsInIndexedDb(
  session: TranscriptSession,
  tags: Tag[],
  version: number,
): Promise<void> {
  const db = await openAppDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction([SESSION_STORE, TAGS_STORE], 'readwrite')
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error('Failed to atomically persist session and tags in IndexedDB'))
    transaction.oncomplete = () => resolve()
    try {
      transaction.objectStore(SESSION_STORE).put(session)
      transaction.objectStore(TAGS_STORE).put({ id: TAGS_SINGLETON_KEY, data: tags, version })
    } catch (error) {
      transaction.abort()
      reject(error)
    }
  })
}

export async function upsertSession(session: TranscriptSession): Promise<void> {
  if (!supportsIndexedDb()) { upsertLegacySessionInLocalStorage(session); return }
  await ensureSessionMigration()
  await upsertSessionInIndexedDb(session)
}

export async function upsertSessionWithTags(
  session: TranscriptSession,
  tags?: Tag[],
  rollback?: { previousSession?: TranscriptSession; previousTags?: Tag[] },
): Promise<void> {
  if (!tags) {
    await upsertSession(session)
    return
  }
  return runSerializedTagIdbWrite(async () => {
    const serializedTags = JSON.stringify(tags)
    const previousVersion = getStoredTagsVersion()
    const nextVersion = allocateNextTagsVersion()
    const previousTagsRaw = localStorage.getItem(STORAGE_KEYS.TAGS)
    const previousVersionRaw = localStorage.getItem(STORAGE_KEYS.TAGS_VERSION)
    if (!supportsIndexedDb()) {
      const previousSessionsRaw = localStorage.getItem(STORAGE_KEYS.SESSIONS)
      try {
        upsertLegacySessionInLocalStorage(session)
        localStorage.setItem(STORAGE_KEYS.TAGS, serializedTags)
        localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(nextVersion))
      } catch (error) {
        const writeMsg = error instanceof Error ? error.message : String(error ?? '未知错误')
        try {
          if (previousSessionsRaw === null) localStorage.removeItem(STORAGE_KEYS.SESSIONS)
          else localStorage.setItem(STORAGE_KEYS.SESSIONS, previousSessionsRaw)
          if (previousTagsRaw === null) localStorage.removeItem(STORAGE_KEYS.TAGS)
          else localStorage.setItem(STORAGE_KEYS.TAGS, previousTagsRaw)
          if (previousVersionRaw === null) localStorage.removeItem(STORAGE_KEYS.TAGS_VERSION)
          else localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, previousVersionRaw)
        } catch (rollbackError) {
          const rbMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError ?? '未知错误')
          throw new Error(`会议与标签写入失败（${writeMsg}），且本地回滚失败（${rbMsg}）`)
        }
        throw new Error(`会议与标签写入失败，已回滚原数据：${writeMsg}`)
      }
      return
    }

    await ensureSessionMigration()
    await upsertSessionWithTagsInIndexedDb(session, tags, nextVersion)
    try {
      localStorage.setItem(STORAGE_KEYS.TAGS, serializedTags)
      localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(nextVersion))
    } catch (error) {
      const mirrorMsg = error instanceof Error ? error.message : String(error ?? '未知错误')
      try {
        if (previousTagsRaw === null) localStorage.removeItem(STORAGE_KEYS.TAGS)
        else localStorage.setItem(STORAGE_KEYS.TAGS, previousTagsRaw)
        if (previousVersionRaw === null) localStorage.removeItem(STORAGE_KEYS.TAGS_VERSION)
        else localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, previousVersionRaw)
      } catch {
        // best effort restore of localStorage before IDB rollback
      }
      if (rollback?.previousSession && rollback?.previousTags) {
        try {
          await upsertSessionWithTagsInIndexedDb(rollback.previousSession, rollback.previousTags, previousVersion)
        } catch (rollbackError) {
          const rbMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError ?? '未知错误')
          throw new Error(`会议与标签已提交至数据库，但本地镜像更新失败（${mirrorMsg}）且回滚失败（${rbMsg}）；请重启应用以从数据库自动对账恢复`)
        }
        throw new Error(`本地标签镜像更新失败，已回滚数据库事务：${mirrorMsg}`)
      }
      throw new Error(`会议与标签已提交至数据库，但本地镜像更新失败（${mirrorMsg}）；请重启应用以从数据库自动对账恢复`)
    }
  })
}

export async function upsertSessions(sessions: TranscriptSession[]): Promise<void> {
  if (!supportsIndexedDb()) {
    const current = getLegacySessionsFromLocalStorage(), ids = new Set(sessions.map(s=>s.id))
    saveLegacySessionsToLocalStorage(sortSessions([...current.filter(s=>!ids.has(s.id)), ...sessions])); return
  }
  await ensureSessionMigration()
  await upsertSessionsInIndexedDb(sessions)
}

export async function deleteSessionById(id: string): Promise<void> {
  if (!supportsIndexedDb()) { deleteLegacySessionFromLocalStorage(id); return }
  await ensureSessionMigration()
  await deleteSessionFromIndexedDb(id)
}

export async function addSession(session: TranscriptSession): Promise<void> {
  await upsertSession(session)
}

export async function updateSession(
  id: string,
  updates: Partial<TranscriptSession>,
): Promise<void> {
  const sessions = await getSessions()
  const index = sessions.findIndex((session) => session.id === id)
  if (index !== -1) {
    await upsertSession({ ...sessions[index], ...updates, updatedAt: Date.now() })
  }
}

export async function deleteSession(id: string): Promise<void> {
  await deleteSessionById(id)
}
