import type { AppSettings, Tag, Topic } from '../types'
import {
  allocateNextTagsVersion,
  createTransaction,
  getDefaultSettings,
  getMetaValue,
  getStoredTagsVersion,
  META_KEY_SETTINGS_MIGRATED,
  openAppDatabase,
  readJsonFromLocalStorage,
  readPersistedTagsVersion,
  runSerializedTagIdbWrite,
  setMetaValue,
  SETTINGS_SINGLETON_KEY,
  SETTINGS_STORE,
  STORAGE_KEYS,
  supportsIndexedDb,
  syncInMemoryTagsVersion,
  TAGS_SINGLETON_KEY,
  TAGS_STORE,
  writeJsonToLocalStorage,
} from './storageShared'

async function mirrorSettingsToIdb(settings: AppSettings): Promise<void> {
  if (!supportsIndexedDb()) return

  try {
    const db = await openAppDatabase()
    await createTransaction<void>(db, SETTINGS_STORE, 'readwrite', (store, resolve, reject) => {
      const request = store.put({ id: SETTINGS_SINGLETON_KEY, data: settings })
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    console.warn('Failed to mirror settings to IndexedDB:', error)
  }
}

let tagRevision = 0
let topicRevision = 0

export function getTagRevision(): number {
  return tagRevision
}

export function bumpTagRevision(): number {
  return ++tagRevision
}

export function getTopicRevision(): number {
  return topicRevision
}

export function bumpTopicRevision(): number {
  return ++topicRevision
}

function enqueueTagMirror(tags: Tag[], version: number): Promise<void> {
  return runSerializedTagIdbWrite(() => mirrorTagsToIdb(tags, version))
}

async function mirrorTagsToIdb(tags: Tag[], version: number): Promise<void> {
  if (!supportsIndexedDb()) return

  try {
    const db = await openAppDatabase()
    await createTransaction<void>(db, TAGS_STORE, 'readwrite', (store, resolve, reject) => {
      const request = store.put({ id: TAGS_SINGLETON_KEY, data: tags, version })
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    console.warn('Failed to mirror tags to IndexedDB:', error)
  }
}

async function readSettingsFromIdb(): Promise<AppSettings | null> {
  if (!supportsIndexedDb()) return null

  try {
    const db = await openAppDatabase()
    return createTransaction<AppSettings | null>(db, SETTINGS_STORE, 'readonly', (store, resolve, reject) => {
      const request = store.get(SETTINGS_SINGLETON_KEY)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const result = request.result as { id: string; data: AppSettings } | undefined
        resolve(result?.data ?? null)
      }
    })
  } catch {
    return null
  }
}

async function readTagsRecordFromIdb(): Promise<{ data: Tag[]; version: number } | null> {
  if (!supportsIndexedDb()) return null

  try {
    const db = await openAppDatabase()
    return createTransaction<{ data: Tag[]; version: number } | null>(db, TAGS_STORE, 'readonly', (store, resolve, reject) => {
      const request = store.get(TAGS_SINGLETON_KEY)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const result = request.result as { id: string; data?: Tag[]; version?: number } | undefined
        if (!result || !Array.isArray(result.data)) {
          resolve(null)
          return
        }
        const version = typeof result.version === 'number' && Number.isFinite(result.version) && result.version > 0
          ? result.version
          : 0
        resolve({ data: result.data, version })
      }
    })
  } catch {
    return null
  }
}

function parseLocalTagsSafe(raw: string | null): Tag[] | null {
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as Tag[] : null
  } catch {
    return null
  }
}

async function ensureSettingsTagsMigration(): Promise<void> {
  if (!supportsIndexedDb()) return

  const migrated = await getMetaValue<boolean>(META_KEY_SETTINGS_MIGRATED)
  if (migrated) return

  try {
    const lsSettings = localStorage.getItem(STORAGE_KEYS.SETTINGS)
    if (lsSettings) {
      await mirrorSettingsToIdb(JSON.parse(lsSettings) as AppSettings)
    }
  } catch {
    // ignore parse errors
  }

  try {
    const lsTags = parseLocalTagsSafe(localStorage.getItem(STORAGE_KEYS.TAGS))
    if (lsTags) {
      const lsVersion = Math.max(readPersistedTagsVersion(), 1)
      await mirrorTagsToIdb(lsTags, lsVersion)
      try {
        localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(lsVersion))
      } catch {
        // ignore
      }
      syncInMemoryTagsVersion(lsVersion)
    }
  } catch {
    // ignore parse errors
  }

  await setMetaValue(META_KEY_SETTINGS_MIGRATED, true)
}

export async function initStorage(): Promise<void> {
  if (!supportsIndexedDb()) return
  await ensureSettingsTagsMigration()

  const lsSettings = localStorage.getItem(STORAGE_KEYS.SETTINGS)
  if (!lsSettings) {
    const idbSettings = await readSettingsFromIdb()
    if (idbSettings) {
      localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(idbSettings))
      console.log('[Storage] Restored settings from IndexedDB')
    }
  }

  // R4-F04: Compare persisted versions between localStorage and IndexedDB so confirmed
  // desktop tag edits (where async IDB mirror failed or was interrupted) are NEVER rolled back,
  // while CLI durable IDB writes that failed localStorage mirroring still reconcile cleanly.
  const idbRecord = await readTagsRecordFromIdb()
  const lsRaw = localStorage.getItem(STORAGE_KEYS.TAGS)
  const lsParsed = parseLocalTagsSafe(lsRaw)
  const lsVersion = readPersistedTagsVersion()

  if (idbRecord !== null) {
    const maxVersion = Math.max(idbRecord.version, lsVersion)
    if (lsParsed === null) {
      const targetVersion = Math.max(idbRecord.version, 1)
      localStorage.setItem(STORAGE_KEYS.TAGS, JSON.stringify(idbRecord.data))
      localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(targetVersion))
      syncInMemoryTagsVersion(targetVersion)
      console.log('[Storage] Restored tags from IndexedDB')
    } else if (idbRecord.version > lsVersion) {
      localStorage.setItem(STORAGE_KEYS.TAGS, JSON.stringify(idbRecord.data))
      localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(idbRecord.version))
      syncInMemoryTagsVersion(idbRecord.version)
      console.log('[Storage] Reconciled tags from newer IndexedDB version')
    } else if (lsVersion > idbRecord.version) {
      syncInMemoryTagsVersion(lsVersion)
      await enqueueTagMirror(lsParsed, lsVersion)
      console.log('[Storage] Repaired IndexedDB tags from newer localStorage version')
    } else {
      syncInMemoryTagsVersion(maxVersion)
      if (idbRecord.version === 0 && JSON.stringify(lsParsed) !== JSON.stringify(idbRecord.data)) {
        const upgradedVersion = 1
        localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(upgradedVersion))
        syncInMemoryTagsVersion(upgradedVersion)
        await enqueueTagMirror(lsParsed, upgradedVersion)
      }
    }
  } else if (lsParsed !== null) {
    const targetVersion = Math.max(lsVersion, 1)
    localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(targetVersion))
    syncInMemoryTagsVersion(targetVersion)
    await enqueueTagMirror(lsParsed, targetVersion)
  }
}

export function getTags(): Tag[] {
  return readJsonFromLocalStorage(STORAGE_KEYS.TAGS, [] as Tag[])
}

export function readTagsStrict(): Tag[] {
  const raw = localStorage.getItem(STORAGE_KEYS.TAGS)
  if (raw === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`本地标签存储损坏，拒绝覆盖：${error instanceof Error ? error.message : 'JSON 无效'}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error('本地标签存储格式无效（非数组），拒绝覆盖')
  }
  return parsed as Tag[]
}

export function saveTags(tags: Tag[]): void {
  bumpTagRevision()
  const nextVersion = allocateNextTagsVersion()
  try {
    localStorage.setItem(STORAGE_KEYS.TAGS, JSON.stringify(tags))
    localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(nextVersion))
  } catch (error) {
    console.error('Failed to save tags to localStorage:', error)
  }
  void enqueueTagMirror(tags, nextVersion)
}

export async function saveTagsDurable(tags: Tag[], previousTags?: Tag[]): Promise<void> {
  return runSerializedTagIdbWrite(async () => {
    const serialized = JSON.stringify(tags)
    const previousVersion = getStoredTagsVersion()
    const nextVersion = allocateNextTagsVersion()
    const previousTagsRaw = localStorage.getItem(STORAGE_KEYS.TAGS)
    const previousVersionRaw = localStorage.getItem(STORAGE_KEYS.TAGS_VERSION)
    if (supportsIndexedDb()) {
      const db = await openAppDatabase()
      await createTransaction<void>(db, TAGS_STORE, 'readwrite', (store, resolve, reject) => {
        const request = store.put({ id: TAGS_SINGLETON_KEY, data: tags, version: nextVersion })
        request.onerror = () => reject(request.error ?? new Error('Failed to persist tags to IndexedDB'))
        request.onsuccess = () => resolve()
      })
      try {
        localStorage.setItem(STORAGE_KEYS.TAGS, serialized)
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
        if (previousTags !== undefined) {
          try {
            await createTransaction<void>(db, TAGS_STORE, 'readwrite', (store, resolve, reject) => {
              const req = store.put({ id: TAGS_SINGLETON_KEY, data: previousTags, version: previousVersion })
              req.onerror = () => reject(req.error ?? new Error('Rollback transaction failed'))
              req.onsuccess = () => resolve()
            })
          } catch (rollbackError) {
            const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError ?? '未知错误')
            throw new Error(`标签已写入数据库，但本地镜像更新失败（${mirrorMsg}）且回滚失败（${rollbackMsg}）；请重启应用以从数据库自动对账恢复`)
          }
          throw new Error(`本地标签镜像更新失败，已回滚数据库事务：${mirrorMsg}`)
        }
        throw new Error(`标签已写入数据库，但本地镜像更新失败（${mirrorMsg}）；请重启应用以从数据库自动对账恢复`)
      }
      bumpTagRevision()
      return
    }
    try {
      localStorage.setItem(STORAGE_KEYS.TAGS, serialized)
      localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, String(nextVersion))
    } catch (error) {
      try {
        if (previousTagsRaw === null) localStorage.removeItem(STORAGE_KEYS.TAGS)
        else localStorage.setItem(STORAGE_KEYS.TAGS, previousTagsRaw)
        if (previousVersionRaw === null) localStorage.removeItem(STORAGE_KEYS.TAGS_VERSION)
        else localStorage.setItem(STORAGE_KEYS.TAGS_VERSION, previousVersionRaw)
      } catch {
        // ignore secondary rollback failure
      }
      throw error
    }
    bumpTagRevision()
  })
}

export function getSettings(): AppSettings {
  const settings = readJsonFromLocalStorage<AppSettings | null>(STORAGE_KEYS.SETTINGS, null)
  return settings ?? getDefaultSettings()
}

export function saveSettings(settings: AppSettings, reportFailure = false): void {
  if (settings.aiPostProcess?.apiKey) {
    settings = { ...settings, aiPostProcess: { ...settings.aiPostProcess, apiKey: '{{SAFE_STORAGE}}' } }
  }
  // Resolved Volc credentials only live in memory; provider save encrypts them first.
  if (settings.providerConfigs?.volc) {
    const volc = { ...settings.providerConfigs.volc }
    for (const key of ['apiKey', 'appKey', 'accessKey']) if (volc[key]) volc[key] = '{{SAFE_STORAGE}}'
    settings = { ...settings, providerConfigs: { ...settings.providerConfigs, volc } }
  }
  if (reportFailure) localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settings))
  else writeJsonToLocalStorage(STORAGE_KEYS.SETTINGS, settings, 'Failed to save settings to localStorage:')
  void mirrorSettingsToIdb(settings)
}

export function getTopics(): Topic[] {
  return readJsonFromLocalStorage(STORAGE_KEYS.TOPICS, [] as Topic[])
}

export function readTopicsStrict(): Topic[] {
  const raw = localStorage.getItem(STORAGE_KEYS.TOPICS)
  if (raw === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`本地主题存储损坏，拒绝覆盖：${error instanceof Error ? error.message : 'JSON 无效'}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error('本地主题存储格式无效（非数组），拒绝覆盖')
  }
  return parsed as Topic[]
}

export function saveTopics(topics: Topic[]): void {
  localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify(topics))
  bumpTopicRevision()
}
