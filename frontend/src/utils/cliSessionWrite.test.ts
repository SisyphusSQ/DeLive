import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CliWriteError } from '../../../shared/cliWriteContract'
import type { SessionImage } from '../../../shared/sessionImages'
import type { TranscriptSession } from '../types'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useTagStore } from '../stores/tagStore'
import { useTopicStore } from '../stores/topicStore'
import { useUIStore } from '../stores/uiStore'
import { inputFingerprint } from '../services/aiSessionContext'
import { toSessionDetail } from '../hooks/useApiIpcResponder'
import * as aiPostProcessModule from '../services/aiPostProcess'
import * as sessionStorageModule from './sessionStorage'
import * as settingsStorageModule from './settingsStorage'
import * as storageSharedModule from './storageShared'
import { sessionRepository } from './sessionRepository'
import { editSessionImage } from '../services/sessionImages'
import { getTags } from './settingsStorage'
import { executeCliSessionAction } from './cliSessionWrite'

function makeSession(overrides: Partial<TranscriptSession> = {}): TranscriptSession {
  return {
    id: 'session-cli-1',
    title: '初始会议标题',
    date: '2026-12-20',
    time: '13:00',
    createdAt: 1_766_200_000_000,
    updatedAt: 1_766_200_000_000,
    transcript: '张三：今天讨论 CLI 回填方案和导图导出。李四：确认默认自动建标签。',
    status: 'completed',
    tagIds: [],
    images: [],
    ...overrides,
  }
}

function makeImage(id = '11111111-1111-1111-1111-111111111111', atMs = 10_000): SessionImage {
  return {
    id,
    assetPath: `session-cli-1/${id}.png`,
    name: 'arch.png',
    mimeType: 'image/png',
    bytes: 128,
    sha256: 'a'.repeat(64),
    width: 800,
    height: 600,
    atMs,
    caption: '架构图',
    createdAt: 1_766_200_001_000,
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('executeCliSessionAction (real sessionRepository queue & durability)', () => {
  let storageMap = new Map<string, string>()

  function seedRepository(sessions: TranscriptSession[]) {
    const seeded = sessionRepository.replaceAllSessions(sessions)
    useSessionStore.setState({
      sessions: seeded,
      currentSessionId: null,
      recoverySession: null,
      currentPostProcess: undefined,
    })
  }

  beforeEach(async () => {
    vi.restoreAllMocks()
    await sessionRepository.waitForPendingWrites()
    sessionRepository.setWritesBlocked(false)

    storageMap = new Map<string, string>()
    const mockStorage = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => { storageMap.set(key, String(value)) },
      removeItem: (key: string) => { storageMap.delete(key) },
      clear: () => { storageMap.clear() },
      key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
      get length() { return storageMap.size },
    }
    vi.stubGlobal('localStorage', mockStorage)
    vi.stubGlobal('window', { localStorage: mockStorage })

    useTagStore.setState({ tags: [] })
    useTopicStore.setState({ topics: [] })
    useUIStore.setState({ mindMapDrafts: {} })
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        aiPostProcess: { preferCorrectedText: 'auto' },
      },
    })

    seedRepository([makeSession()])
    await sessionRepository.waitForPendingWrites()
  })

  it('creates tags and topics idempotently and fails cleanly without polluting memory on persistence error', async () => {
    const firstTag = await executeCliSessionAction(
      { type: 'create-tag', payload: { name: 'Product', color: 'purple' } },
      toSessionDetail,
    ) as { tag: { id: string; name: string; color: string }; created: boolean }
    expect(firstTag.created).toBe(true)
    expect(firstTag.tag.color).toBe('purple')
    expect(getTags()).toHaveLength(1)

    const secondTag = await executeCliSessionAction(
      { type: 'create-tag', payload: { name: 'product', color: 'red' } },
      toSessionDetail,
    ) as { tag: { id: string }; created: boolean }
    expect(secondTag.created).toBe(false)
    expect(secondTag.tag.id).toBe(firstTag.tag.id)

    // F05: Simulate localStorage quota failure on create-tag -> must throw SESSION_PERSIST_FAILED and not mutate memory.
    const setItemSpy = vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    await expect(
      executeCliSessionAction(
        { type: 'create-tag', payload: { name: 'FailingTag' } },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'SESSION_PERSIST_FAILED' })
    expect(useTagStore.getState().tags).toHaveLength(1)
    setItemSpy.mockRestore()

    const firstTopic = await executeCliSessionAction(
      { type: 'create-topic', payload: { name: 'DeLive 产品', emoji: '🎙️', description: '会议工具' } },
      toSessionDetail,
    ) as { topic: { id: string; name: string; emoji: string }; created: boolean }
    expect(firstTopic.created).toBe(true)
    expect(firstTopic.topic.emoji).toBe('🎙️')

    const secondTopic = await executeCliSessionAction(
      { type: 'create-topic', payload: { name: 'delive 产品' } },
      toSessionDetail,
    ) as { topic: { id: string }; created: boolean }
    expect(secondTopic.created).toBe(false)
    expect(secondTopic.topic.id).toBe(firstTopic.topic.id)
  })

  it('F01: keeps tags, session, and localStorage untouched when persistence transaction fails during apply/update', async () => {
    const upsertSpy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockRejectedValueOnce(
      new Error('Simulated IndexedDB DiskFull'),
    )

    await expect(
      executeCliSessionAction(
        {
          type: 'apply-meeting',
          sessionId: 'session-cli-1',
          payload: {
            title: '磁盘满时不应落盘',
            tags: ['孤儿标签A', '孤儿标签B'],
            postProcess: { summary: '不应保存的摘要' },
          },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'SESSION_PERSIST_FAILED' })

    expect(upsertSpy).toHaveBeenCalledTimes(1)
    expect(useTagStore.getState().tags).toHaveLength(0)
    expect(getTags()).toHaveLength(0)
    expect(useSessionStore.getState().sessions[0].title).toBe('初始会议标题')
    expect(useSessionStore.getState().sessions[0].postProcess).toBeUndefined()
  })

  it('F02: evaluates optimistic lock inside serialized session queue so concurrent input mutations trigger STALE_INPUT', async () => {
    const img = makeImage()
    seedRepository([makeSession({ images: [img] })])
    await sessionRepository.waitForPendingWrites()

    const oldFp = await inputFingerprint(useSessionStore.getState().sessions[0], 'auto')
    const gate = createDeferred()

    // Block first queued write (updating image caption, which changes inputFingerprint).
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let intercepted = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!intercepted) {
        intercepted = true
        await gate.promise
      }
      return origUpsert(...args)
    })

    const imageUpdatePromise = executeCliSessionAction(
      {
        type: 'update-image',
        sessionId: 'session-cli-1',
        imageId: img.id,
        payload: { caption: '已更新的图片说明' },
      },
      toSessionDetail,
    )

    // Submit summary with stale fingerprint while image update is still queued in-flight.
    const staleSummaryPromise = executeCliSessionAction(
      {
        type: 'set-summary',
        sessionId: 'session-cli-1',
        payload: {
          summary: '基于旧说明的摘要',
          ifMatchFingerprint: oldFp,
        },
      },
      toSessionDetail,
    )

    gate.resolve()
    await expect(imageUpdatePromise).resolves.toBeTruthy()
    await expect(staleSummaryPromise).rejects.toMatchObject({ code: 'STALE_INPUT' })
    expect(useSessionStore.getState().sessions[0].postProcess).toBeUndefined()
    spy.mockRestore()
  })

  it('F03: preserves concurrent non-conflicting incremental updates (tags, summary merge, image fields) and rejects updating deleted image', async () => {
    const img = makeImage()
    seedRepository([makeSession({ images: [img], postProcess: { summary: '初始摘要', keywords: ['K0'], status: 'success' } })])
    await sessionRepository.waitForPendingWrites()

    // 1. Concurrent addTags A & B must preserve both tags.
    await Promise.all([
      executeCliSessionAction(
        { type: 'update-meeting', sessionId: 'session-cli-1', payload: { addTags: ['并发标签A'] } },
        toSessionDetail,
      ),
      executeCliSessionAction(
        { type: 'update-meeting', sessionId: 'session-cli-1', payload: { addTags: ['并发标签B'] } },
        toSessionDetail,
      ),
    ])
    const tagNames = (useSessionStore.getState().sessions[0].tagIds || [])
      .map(id => useTagStore.getState().tags.find(t => t.id === id)?.name)
      .sort()
    expect(tagNames).toEqual(['并发标签A', '并发标签B'])

    // 2. Concurrent summary --merge modifying different fields must preserve both.
    await Promise.all([
      executeCliSessionAction(
        { type: 'set-summary', sessionId: 'session-cli-1', payload: { keywords: ['K1'], merge: true } },
        toSessionDetail,
      ),
      executeCliSessionAction(
        { type: 'set-summary', sessionId: 'session-cli-1', payload: { actionItems: ['A1'], merge: true } },
        toSessionDetail,
      ),
    ])
    const pp = useSessionStore.getState().sessions[0].postProcess
    expect(pp?.summary).toBe('初始摘要')
    expect(pp?.keywords).toEqual(['K1'])
    expect(pp?.actionItems).toEqual(['A1'])

    // 3. Concurrent image atMs + caption updates must preserve both fields.
    await Promise.all([
      executeCliSessionAction(
        { type: 'update-image', sessionId: 'session-cli-1', imageId: img.id, payload: { atMs: 22_000 } },
        toSessionDetail,
      ),
      executeCliSessionAction(
        { type: 'update-image', sessionId: 'session-cli-1', imageId: img.id, payload: { caption: '并发新说明' } },
        toSessionDetail,
      ),
    ])
    const updatedImg = useSessionStore.getState().sessions[0].images?.[0]
    expect(updatedImg?.atMs).toBe(22_000)
    expect(updatedImg?.caption).toBe('并发新说明')

    // 4. Updating an image removed by an earlier queued request must fail with IMAGE_NOT_FOUND.
    const removeMock = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      electronAPI: { sessionImages: { remove: removeMock } },
    })
    const deleteGate = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let blockedOnce = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!blockedOnce) {
        blockedOnce = true
        await deleteGate.promise
      }
      return origUpsert(...args)
    })

    const removePromise = executeCliSessionAction(
      { type: 'remove-image', sessionId: 'session-cli-1', imageId: img.id },
      toSessionDetail,
    )
    const updateAfterRemove = executeCliSessionAction(
      { type: 'update-image', sessionId: 'session-cli-1', imageId: img.id, payload: { caption: '幽灵修改' } },
      toSessionDetail,
    )
    deleteGate.resolve()
    await expect(removePromise).resolves.toMatchObject({ removedImageId: img.id, cleanupPending: false })
    await expect(updateAfterRemove).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })
    spy.mockRestore()
  })

  it('F04: clears runtime currentPostProcess when clearing summary on an actively recording session', async () => {
    const initialPostProcess = { summary: '录制中产生的旧总结', status: 'success' as const }
    seedRepository([makeSession({ status: 'recording', postProcess: initialPostProcess })])
    await sessionRepository.waitForPendingWrites()
    useSessionStore.setState({
      currentSessionId: 'session-cli-1',
      currentPostProcess: initialPostProcess,
    })

    await executeCliSessionAction(
      { type: 'clear-summary', sessionId: 'session-cli-1' },
      toSessionDetail,
    )

    expect(useSessionStore.getState().sessions[0].postProcess).toBeUndefined()
    expect(useSessionStore.getState().currentPostProcess).toBeUndefined()

    // Also verify apply { postProcess: null } clears currentPostProcess.
    useSessionStore.setState({ currentPostProcess: initialPostProcess })
    await executeCliSessionAction(
      { type: 'apply-meeting', sessionId: 'session-cli-1', payload: { postProcess: null } },
      toSessionDetail,
    )
    expect(useSessionStore.getState().currentPostProcess).toBeUndefined()
  })

  it('F06 & F07: strictly validates boolean control flags and rejects empty ifMatchFingerprint', async () => {
    useUIStore.setState({ mindMapDrafts: { 'session-cli-1': '# 用户未保存草稿' } })

    // String "false" must NOT bypass draft protection.
    await expect(
      executeCliSessionAction(
        {
          type: 'apply-meeting',
          sessionId: 'session-cli-1',
          payload: {
            force: 'false' as unknown as boolean,
            mindMap: { markdown: '# 恶意覆盖' },
          },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(useUIStore.getState().mindMapDrafts['session-cli-1']).toBe('# 用户未保存草稿')
    expect(useSessionStore.getState().sessions[0].mindMap).toBeUndefined()

    // Non-boolean createMissingTags / merge / mergeSummary
    await expect(
      executeCliSessionAction(
        {
          type: 'update-meeting',
          sessionId: 'session-cli-1',
          payload: { tags: ['X'], createMissingTags: 'false' as unknown as boolean },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    await expect(
      executeCliSessionAction(
        {
          type: 'set-summary',
          sessionId: 'session-cli-1',
          payload: { summary: 'ok', merge: 'true' as unknown as boolean },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // Explicit empty fingerprint must fail with INVALID_ARGUMENT on clear & set.
    await expect(
      executeCliSessionAction(
        { type: 'clear-summary', sessionId: 'session-cli-1', payload: { ifMatchFingerprint: '   ' } },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  })

  it('F08: surfaces rollback cleanup failure on add-image persistence failure and deferred cleanup error on remove-image', async () => {
    const importedMeta = makeImage('22222222-2222-2222-2222-222222222222', 0)
    const removeMock = vi.fn().mockRejectedValueOnce(new Error('EACCES unlink failed'))
    const importMock = vi.fn().mockResolvedValue({
      id: importedMeta.id,
      assetPath: importedMeta.assetPath,
      name: importedMeta.name,
      mimeType: importedMeta.mimeType,
      bytes: importedMeta.bytes,
      sha256: importedMeta.sha256,
      width: importedMeta.width,
      height: importedMeta.height,
      createdAt: importedMeta.createdAt,
    })

    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      electronAPI: {
        cliReadImport: vi.fn().mockResolvedValue({
          fileName: 'arch.png',
          sizeBytes: 4,
          contentSha256: 'b'.repeat(64),
          bytes: new Uint8Array([137, 80, 78, 71]),
        }),
        sessionImages: {
          import: importMock,
          remove: removeMock,
          read: vi.fn(),
          removeSession: vi.fn(),
          cleanupUnreferenced: vi.fn(),
        },
      },
    })

    // 1. Persist failure + rollback file removal failure must report explicit cleanup error.
    const upsertSpy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockRejectedValueOnce(
      new Error('IDB write failed'),
    )
    await expect(
      executeCliSessionAction(
        {
          type: 'add-image',
          sessionId: 'session-cli-1',
          payload: {
            importToken: 'tok-fail',
            fileName: 'arch.png',
            sizeBytes: 4,
            contentSha256: 'b'.repeat(64),
            atMs: 5000,
            caption: '测试图',
          },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({
      code: 'SESSION_PERSIST_FAILED',
      message: expect.stringContaining('回滚清理失败'),
    })
    expect(removeMock).toHaveBeenCalledWith('session-cli-1', importedMeta.assetPath)
    upsertSpy.mockRestore()

    // 2. remove-image when file deletion fails must NOT silently return success.
    seedRepository([makeSession({ images: [importedMeta] })])
    await sessionRepository.waitForPendingWrites()
    removeMock.mockRejectedValueOnce(new Error('EBUSY locked'))

    await expect(
      executeCliSessionAction(
        { type: 'remove-image', sessionId: 'session-cli-1', imageId: importedMeta.id },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({
      code: 'SESSION_PERSIST_FAILED',
      message: expect.stringContaining('已记录待重试'),
    })
    expect(useSessionStore.getState().sessions[0].images).toHaveLength(0)
  })

  it('rejects writes while backup restore blocks sessionRepository and preserves atomic validation', async () => {
    sessionRepository.setWritesBlocked(true)
    await expect(
      executeCliSessionAction(
        {
          type: 'update-meeting',
          sessionId: 'session-cli-1',
          payload: { title: '恢复期禁止写入', tags: ['恢复期标签'] },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'LIBRARY_UNAVAILABLE' })
    expect(useTagStore.getState().tags).toHaveLength(0)
    sessionRepository.setWritesBlocked(false)

    // Invalid mindMap in apply aborts cleanly with zero side effects.
    await expect(
      executeCliSessionAction(
        {
          type: 'apply-meeting',
          sessionId: 'session-cli-1',
          payload: {
            title: '不应生效',
            tags: ['不应创建'],
            mindMap: { markdown: '   ' },
          },
        },
        toSessionDetail,
      ),
    ).rejects.toBeInstanceOf(CliWriteError)
    expect(useTagStore.getState().tags).toHaveLength(0)
    expect(useSessionStore.getState().sessions[0].title).toBe('初始会议标题')
  })

  it('sets, exports md, protects drafts (and preserves newer draft edited mid-flight), and clears mindMap', async () => {
    const res = await executeCliSessionAction(
      {
        type: 'set-mindmap',
        sessionId: 'session-cli-1',
        payload: {
          title: 'CLI 架构导图',
          markdown: '# DeLive CLI\n## 写操作\n## 做图',
        },
      },
      toSessionDetail,
    ) as { mindMap: { title?: string; inputFingerprint?: string } }
    expect(res.mindMap.title).toBe('CLI 架构导图')
    expect(res.mindMap.inputFingerprint).toMatch(/^[a-f0-9]{64}$/)

    useUIStore.setState({ mindMapDrafts: { 'session-cli-1': '# 草稿 v1' } })
    await expect(
      executeCliSessionAction(
        { type: 'set-mindmap', sessionId: 'session-cli-1', payload: { markdown: '# 覆盖' } },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' })

    // Force overwrite clears draft when unchanged.
    await executeCliSessionAction(
      { type: 'set-mindmap', sessionId: 'session-cli-1', payload: { markdown: '# 覆盖版本\n## 分支', force: true } },
      toSessionDetail,
    )
    expect(useUIStore.getState().mindMapDrafts['session-cli-1']).toBeUndefined()

    const exported = await executeCliSessionAction(
      { type: 'export-mindmap', sessionId: 'session-cli-1', format: 'md' },
      toSessionDetail,
    ) as { mimeType: string; contentBase64: string }
    expect(exported.mimeType).toContain('text/markdown')
    expect(Buffer.from(exported.contentBase64, 'base64').toString('utf8')).toContain('# 覆盖版本')

    await executeCliSessionAction(
      { type: 'clear-mindmap', sessionId: 'session-cli-1' },
      toSessionDetail,
    )
    await expect(
      executeCliSessionAction(
        { type: 'export-mindmap', sessionId: 'session-cli-1', format: 'md' },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'MINDMAP_NOT_FOUND' })
  })

  it('R2-F01 & R2-F02: preserves concurrent desktop title and tag edits made during in-flight CLI async writes', async () => {
    const enteredPersist = createDeferred()
    const gate = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let paused = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!paused) {
        paused = true
        enteredPersist.resolve()
        await gate.promise
      }
      return origUpsert(...args)
    })

    const cliPromise = executeCliSessionAction(
      {
        type: 'apply-meeting',
        sessionId: 'session-cli-1',
        payload: {
          tags: ['CLI标签A'],
          postProcess: { summary: 'CLI 异步写入的总结' },
        },
      },
      toSessionDetail,
    )

    await enteredPersist.promise

    // Desktop concurrently edits title and adds tag B while CLI persistence is in flight!
    useSessionStore.getState().updateSessionTitle('session-cli-1', '桌面端刚修改的标题')
    const desktopTag = useTagStore.getState().addTag('桌面端标签B', 'green')

    gate.resolve()
    await cliPromise
    await sessionRepository.waitForPendingWrites()

    // Both desktop title AND CLI summary must be preserved; both desktop tag B AND CLI tag A must exist.
    const latestSession = useSessionStore.getState().sessions.find(s => s.id === 'session-cli-1')
    expect(latestSession?.title).toBe('桌面端刚修改的标题')
    expect(latestSession?.postProcess?.summary).toBe('CLI 异步写入的总结')

    const allTagNames = useTagStore.getState().tags.map(t => t.name).sort()
    expect(allTagNames).toEqual(['CLI标签A', '桌面端标签B'])
    expect(useTagStore.getState().tags.some(t => t.id === desktopTag.id)).toBe(true)
    spy.mockRestore()
  })

  it('R2-F05: clears unchanged shadow mindMap draft after CLI write while preserving mid-flight new user draft edits', async () => {
    await executeCliSessionAction(
      { type: 'set-mindmap', sessionId: 'session-cli-1', payload: { markdown: '# 原始导图\n## A' } },
      toSessionDetail,
    )

    // User edited and reverted back to exact persisted text -> shadow draft key still exists.
    useUIStore.setState({ mindMapDrafts: { 'session-cli-1': '# 原始导图\n## A' } })
    await executeCliSessionAction(
      { type: 'set-mindmap', sessionId: 'session-cli-1', payload: { markdown: '# 新导图\n## B' } },
      toSessionDetail,
    )
    // Unchanged shadow draft must be cleared so UI displays new CLI mind map immediately.
    expect(useUIStore.getState().mindMapDrafts['session-cli-1']).toBeUndefined()

    // Mid-flight new draft edit during force overwrite must be preserved.
    useUIStore.setState({ mindMapDrafts: { 'session-cli-1': '# 旧草稿' } })
    const enteredPersist = createDeferred()
    const gate = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let blocked = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!blocked) {
        blocked = true
        enteredPersist.resolve()
        await gate.promise
      }
      return origUpsert(...args)
    })

    const forcePromise = executeCliSessionAction(
      { type: 'set-mindmap', sessionId: 'session-cli-1', payload: { markdown: '# 强制覆盖导图\n## C', force: true } },
      toSessionDetail,
    )
    await enteredPersist.promise
    useUIStore.setState({ mindMapDrafts: { 'session-cli-1': '# 写入期间用户刚敲的新草稿' } })
    gate.resolve()
    await forcePromise

    expect(useUIStore.getState().mindMapDrafts['session-cli-1']).toBe('# 写入期间用户刚敲的新草稿')
    spy.mockRestore()
  })

  it('R2-F06 & R2-F07: rejects unknown removeTags in strict mode and refuses to overwrite corrupted localStorage tags/topics', async () => {
    await expect(
      executeCliSessionAction(
        {
          type: 'apply-meeting',
          sessionId: 'session-cli-1',
          payload: {
            title: '严格模式不应落盘',
            removeTags: ['不存在的标签'],
            createMissingTags: false,
          },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'TAG_NOT_FOUND' })
    expect(useSessionStore.getState().sessions[0].title).toBe('初始会议标题')

    // Corrupted desktoplive_tags must reject writes instead of silently overwriting with [].
    localStorage.setItem('desktoplive_tags', '{broken json')
    await expect(
      executeCliSessionAction(
        { type: 'create-tag', payload: { name: '新标签' } },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'SESSION_PERSIST_FAILED' })
    expect(localStorage.getItem('desktoplive_tags')).toBe('{broken json')

    localStorage.removeItem('desktoplive_tags')
    localStorage.setItem('desktoplive_topics', '"not-an-array"')
    await expect(
      executeCliSessionAction(
        { type: 'create-topic', payload: { name: '新主题' } },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'SESSION_PERSIST_FAILED' })
    expect(localStorage.getItem('desktoplive_topics')).toBe('"not-an-array"')
  })

  it('R2-F04: backup restore barrier waits for in-flight image import and blocks subsequent tag creation', async () => {
    const readGate = createDeferred<{
      fileName: string
      sizeBytes: number
      contentSha256: string
      bytes: Uint8Array
    }>()
    const importMock = vi.fn()
    vi.stubGlobal('window', {
      localStorage: globalThis.localStorage,
      electronAPI: {
        cliReadImport: vi.fn(() => readGate.promise),
        sessionImages: {
          import: importMock,
          remove: vi.fn(),
          read: vi.fn(),
          removeSession: vi.fn(),
          cleanupUnreferenced: vi.fn(),
        },
      },
    })

    const addPromise = executeCliSessionAction(
      {
        type: 'add-image',
        sessionId: 'session-cli-1',
        payload: {
          importToken: 'tok-barrier',
          fileName: 'arch.png',
          sizeBytes: 4,
          contentSha256: 'c'.repeat(64),
        },
      },
      toSessionDetail,
    )

    // Restore begins while cliReadImport is still suspended.
    sessionRepository.setWritesBlocked(true)
    let barrierResolved = false
    const barrierPromise = sessionRepository.waitForPendingWrites().then(() => {
      barrierResolved = true
    })
    await Promise.resolve()
    expect(barrierResolved).toBe(false)

    // New tag creation during restore must be rejected immediately.
    await expect(
      executeCliSessionAction({ type: 'create-tag', payload: { name: '恢复期标签' } }, toSessionDetail),
    ).rejects.toMatchObject({ code: 'LIBRARY_UNAVAILABLE' })

    // When read resolves, post-read backup barrier aborts BEFORE physical sessionImages.import runs!
    readGate.resolve({
      fileName: 'arch.png',
      sizeBytes: 4,
      contentSha256: 'c'.repeat(64),
      bytes: new Uint8Array([137, 80, 78, 71]),
    })
    await expect(addPromise).rejects.toMatchObject({ code: 'LIBRARY_UNAVAILABLE' })
    expect(importMock).not.toHaveBeenCalled()

    await barrierPromise
    expect(barrierResolved).toBe(true)
    sessionRepository.setWritesBlocked(false)
  })

  it('R3-F01 & R3-F02: preserves same-field incremental desktop edits (tagIds, action checkboxes) and survives concurrent topic deletion', async () => {
    const tagB = useTagStore.getState().addTag('桌面已有B', 'green')
    const unrelatedTopic = useTopicStore.getState().addTopic('无关主题', '🗂️')
    seedRepository([
      makeSession({
        id: 'session-cli-1',
        tagIds: [],
        postProcess: { summary: '初始摘要', actionItems: ['任务1', '任务2'], completedActionItems: [], keywords: ['K0'], status: 'success' },
      }),
      makeSession({ id: 'session-other', title: '另一会议', topicId: unrelatedTopic.id }),
    ])
    await sessionRepository.waitForPendingWrites()

    // 1. CLI --add-tag A while desktop concurrently attaches tag B to the same session.
    const enteredTagPersist = createDeferred()
    const releaseTagPersist = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let pausedTag = false
    const spy1 = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!pausedTag) {
        pausedTag = true
        enteredTagPersist.resolve()
        await releaseTagPersist.promise
      }
      return origUpsert(...args)
    })

    const cliAddTag = executeCliSessionAction(
      { type: 'update-meeting', sessionId: 'session-cli-1', payload: { addTags: ['CLI增量A'] } },
      toSessionDetail,
    )
    await enteredTagPersist.promise
    useSessionStore.getState().updateSessionTags('session-cli-1', [tagB.id])
    releaseTagPersist.resolve()
    await cliAddTag
    await sessionRepository.waitForPendingWrites()
    spy1.mockRestore()

    const namesAfterTag = (useSessionStore.getState().sessions.find(s => s.id === 'session-cli-1')?.tagIds || [])
      .map(id => useTagStore.getState().tags.find(t => t.id === id)?.name)
      .sort()
    expect(namesAfterTag).toEqual(['CLI增量A', '桌面已有B'])

    // 2. CLI summary --merge keywords while desktop concurrently checks an action item AND deletes unrelated topic.
    const enteredSumPersist = createDeferred()
    const releaseSumPersist = createDeferred()
    let pausedSum = false
    const spy2 = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!pausedSum) {
        pausedSum = true
        enteredSumPersist.resolve()
        await releaseSumPersist.promise
      }
      return origUpsert(...args)
    })

    const cliMergeSummary = executeCliSessionAction(
      { type: 'set-summary', sessionId: 'session-cli-1', payload: { keywords: ['新词'], merge: true } },
      toSessionDetail,
    )
    await enteredSumPersist.promise
    useSessionStore.getState().updateSessionPostProcess('session-cli-1', { completedActionItems: ['任务1'] })
    useTopicStore.getState().deleteTopic(unrelatedTopic.id)
    releaseSumPersist.resolve()
    await cliMergeSummary
    await sessionRepository.waitForPendingWrites()
    spy2.mockRestore()

    // Reload from persistent storage to prove both memory AND persisted DB keep all non-conflicting writes.
    const reloaded = await sessionStorageModule.getSessions()
    const s1 = reloaded.find(s => s.id === 'session-cli-1')
    const s2 = reloaded.find(s => s.id === 'session-other')
    expect(s1?.postProcess?.keywords).toEqual(['新词'])
    expect(s1?.postProcess?.completedActionItems).toEqual(['任务1'])
    expect(s2?.topicId).toBeUndefined()
  })

  it('R3-F03 & R3-F04: preserves concurrent desktop tag rename/delete and surfaces secondary tag re-persist failure', async () => {
    const tagA = useTagStore.getState().addTag('TagA', 'blue')
    const tagD = useTagStore.getState().addTag('TagD', 'red')

    const entered = createDeferred()
    const release = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let paused = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!paused) {
        paused = true
        entered.resolve()
        await release.promise
      }
      return origUpsert(...args)
    })

    const cliPromise = executeCliSessionAction(
      { type: 'update-meeting', sessionId: 'session-cli-1', payload: { addTags: ['NewTagC'] } },
      toSessionDetail,
    )
    await entered.promise
    // Desktop concurrently renames TagA and deletes TagD while CLI commit is in flight.
    useTagStore.getState().updateTag(tagA.id, { name: 'TagA-Renamed', color: 'purple' })
    useTagStore.getState().deleteTag(tagD.id)
    release.resolve()
    await cliPromise
    spy.mockRestore()

    const tags = useTagStore.getState().tags
    expect(tags.find(t => t.id === tagA.id)).toMatchObject({ name: 'TagA-Renamed', color: 'purple' })
    expect(tags.some(t => t.id === tagD.id)).toBe(false)
    expect(tags.some(t => t.name === 'NewTagC')).toBe(true)

    // Secondary atomic re-persist failure must NOT be swallowed (and must compensate so NewTagE does not leak).
    const entered2 = createDeferred()
    const release2 = createDeferred()
    let callNum2 = 0
    const spyUpsert2 = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      callNum2++
      if (callNum2 === 1) {
        entered2.resolve()
        await release2.promise
        return origUpsert(...args)
      }
      if (callNum2 === 2) {
        throw new Error('DiskFull on re-persist')
      }
      return origUpsert(...args)
    })

    const failingCli = executeCliSessionAction(
      { type: 'update-meeting', sessionId: 'session-cli-1', payload: { addTags: ['NewTagE'] } },
      toSessionDetail,
    )
    await entered2.promise
    useTagStore.getState().addTag('DesktopTagF', 'cyan')
    release2.resolve()

    await expect(failingCli).rejects.toMatchObject({ code: 'SESSION_PERSIST_FAILED' })
    expect(useTagStore.getState().tags.some(t => t.name === 'NewTagE')).toBe(false)
    expect(useTagStore.getState().tags.some(t => t.name === 'DesktopTagF')).toBe(true)
    spyUpsert2.mockRestore()
  })

  it('R3-F05, R3-F06, R3-F08: partial desktop image edit preserves CLI timestamp, strict apply rejects unknown keys, and markdown image parser ignores code blocks & catches suffix mismatches', async () => {
    const img = makeImage()
    seedRepository([makeSession({ images: [img] })])
    await sessionRepository.waitForPendingWrites()

    // R3-F05: CLI updates atMs, then desktop edits only caption -> both preserved.
    await executeCliSessionAction(
      { type: 'update-image', sessionId: 'session-cli-1', imageId: img.id, payload: { atMs: 20_000 } },
      toSessionDetail,
    )
    await editSessionImage('session-cli-1', img.id, { caption: '用户只改了说明' })
    const finalImg = useSessionStore.getState().sessions[0].images?.[0]
    expect(finalImg?.atMs).toBe(20_000)
    expect(finalImg?.caption).toBe('用户只改了说明')

    // R3-F06: Unknown top-level or nested keys in apply must fail atomically with zero writes.
    await expect(
      executeCliSessionAction(
        {
          type: 'apply-meeting',
          sessionId: 'session-cli-1',
          payload: {
            title: '拼写错误时不应写入',
            postProces: { summary: 'typo' },
          } as unknown as Record<string, unknown>,
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(useSessionStore.getState().sessions[0].title).toBe('初始会议标题')

    // R3-F08: Inline code & fenced code blocks with #image-fake must NOT trigger false positives.
    const validWithCode = await executeCliSessionAction(
      {
        type: 'set-summary',
        sessionId: 'session-cli-1',
        payload: {
          summary: [
            '代码示例 `#image-example` 和：',
            '```md',
            '[假链接](#image-not-real)',
            '```',
            `真实引用：[架构图](#image-${img.id})`,
          ].join('\n'),
        },
      },
      toSessionDetail,
    ) as { postProcess: { imageIds?: string[] } }
    expect(validWithCode.postProcess.imageIds).toEqual([img.id])

    // R3-F08: Malformed link suffix after valid UUID must be rejected as IMAGE_NOT_FOUND.
    await expect(
      executeCliSessionAction(
        {
          type: 'set-summary',
          sessionId: 'session-cli-1',
          payload: {
            summary: `[坏链接](#image-${img.id}_extra)`,
          },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })
  })

  it('R3-F07: fails with CONFLICT when target session keeps changing across all re-prepare attempts, while ignoring unrelated session updates', async () => {
    seedRepository([
      makeSession({ id: 'session-cli-1', title: '目标会议' }),
      makeSession({ id: 'session-other', title: '无关会议' }),
    ])
    await sessionRepository.waitForPendingWrites()

    // Unrelated session mutation during prepare must NOT cause spurious re-prepare or conflict.
    let unrelatedCalls = 0
    await sessionRepository.mutateDurableAsync('session-cli-1', async () => {
      unrelatedCalls++
      sessionRepository.updateMetadata('session-other', { title: `无关更新-${unrelatedCalls}` })
      return { patch: { title: '目标更新成功' } }
    })
    expect(unrelatedCalls).toBe(1)
    expect(sessionRepository.getLatestCachedSessions().find(s => s.id === 'session-cli-1')?.title).toBe('目标更新成功')

    // Continuous concurrent mutation of the SAME session across >4 retries must fail with CONFLICT without committing stale patch.
    let conflictCalls = 0
    await expect(
      sessionRepository.mutateDurableAsync('session-cli-1', async () => {
        conflictCalls++
        sessionRepository.updateMetadata('session-cli-1', { title: `并发写入-${conflictCalls}` })
        return { patch: { title: '陈旧快照不应落盘' } }
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(conflictCalls).toBe(5)
    expect(sessionRepository.getLatestCachedSessions().find(s => s.id === 'session-cli-1')?.title).toBe('并发写入-5')
  })

  it('R4-F01: preserves desktop edits made during BOTH first commit and second convergence persistence', async () => {
    const firstEntered = createDeferred()
    const firstRelease = createDeferred()
    const secondEntered = createDeferred()
    const secondRelease = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let callCount = 0
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      callCount++
      if (callCount === 1) {
        firstEntered.resolve()
        await firstRelease.promise
      } else if (callCount === 2) {
        secondEntered.resolve()
        await secondRelease.promise
      }
      return origUpsert(...args)
    })

    const cliPromise = executeCliSessionAction(
      { type: 'set-summary', sessionId: 'session-cli-1', payload: { summary: 'CLI 总结' } },
      toSessionDetail,
    )

    // Desktop edits title to A during first persistence.
    await firstEntered.promise
    useSessionStore.getState().updateSessionTitle('session-cli-1', '标题 A')
    firstRelease.resolve()

    // Desktop edits title to B during second persistence.
    await secondEntered.promise
    useSessionStore.getState().updateSessionTitle('session-cli-1', '标题 B')
    secondRelease.resolve()

    await cliPromise
    await sessionRepository.waitForPendingWrites()
    spy.mockRestore()

    const cached = useSessionStore.getState().sessions.find(s => s.id === 'session-cli-1')
    expect(cached?.title).toBe('标题 B')
    expect(cached?.postProcess?.summary).toBe('CLI 总结')

    const reloaded = (await sessionStorageModule.getSessions()).find(s => s.id === 'session-cli-1')
    expect(reloaded?.title).toBe('标题 B')
    expect(reloaded?.postProcess?.summary).toBe('CLI 总结')
  })

  it('R4-F02: compensates initial commit when convergence persistence fails so zero orphan tags remain', async () => {
    const firstEntered = createDeferred()
    const firstRelease = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let callCount = 0
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      callCount++
      if (callCount === 1) {
        firstEntered.resolve()
        await firstRelease.promise
        return origUpsert(...args)
      }
      if (callCount === 2) {
        throw new Error('Injected second persist failure')
      }
      return origUpsert(...args)
    })

    const applyPromise = executeCliSessionAction(
      {
        type: 'apply-meeting',
        sessionId: 'session-cli-1',
        payload: {
          tags: ['孤儿标签检查'],
          postProcess: { summary: '不应残留的总结' },
        },
      },
      toSessionDetail,
    )

    await firstEntered.promise
    useSessionStore.getState().updateSessionTitle('session-cli-1', '桌面并发标题')
    firstRelease.resolve()

    await expect(applyPromise).rejects.toMatchObject({ code: 'SESSION_PERSIST_FAILED' })
    await sessionRepository.waitForPendingWrites()
    spy.mockRestore()

    const reloadedSession = (await sessionStorageModule.getSessions()).find(s => s.id === 'session-cli-1')
    expect(reloadedSession?.title).toBe('桌面并发标题')
    expect(reloadedSession?.postProcess).toBeUndefined()
    expect(reloadedSession?.tagIds).toEqual([])
    expect(getTags()).toEqual([])
    expect(useTagStore.getState().tags).toEqual([])
  })

  it('R4-F03: remaps session tagIds on concurrent case-insensitive tag creation and rejects strict mode on concurrent tag deletion', async () => {
    // Path 1: CLI creates "abc", desktop concurrently creates "ABC".
    const firstEntered = createDeferred()
    const firstRelease = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let paused1 = false
    const spy1 = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!paused1) {
        paused1 = true
        firstEntered.resolve()
        await firstRelease.promise
      }
      return origUpsert(...args)
    })

    const cliPromise1 = executeCliSessionAction(
      { type: 'update-meeting', sessionId: 'session-cli-1', payload: { addTags: ['abc'] } },
      toSessionDetail,
    )
    await firstEntered.promise
    const desktopTag = useTagStore.getState().addTag('ABC', 'green')
    firstRelease.resolve()

    const res1 = await cliPromise1 as { session: TranscriptSession; createdTags: Array<{ id: string }> }
    await sessionRepository.waitForPendingWrites()
    spy1.mockRestore()

    expect(res1.createdTags).toEqual([])
    expect(res1.session.tagIds).toEqual([desktopTag.id])
    expect(useTagStore.getState().tags).toHaveLength(1)
    expect(useTagStore.getState().tags[0].id).toBe(desktopTag.id)

    // Path 2: CLI strict mode (--no-create-tags) attaches existing tag while desktop concurrently deletes it.
    const existingTag = useTagStore.getState().addTag('将被删除标签', 'red')
    const secondEntered = createDeferred()
    const secondRelease = createDeferred()
    let paused2 = false
    const spy2 = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!paused2) {
        paused2 = true
        secondEntered.resolve()
        await secondRelease.promise
      }
      return origUpsert(...args)
    })

    const cliPromise2 = executeCliSessionAction(
      {
        type: 'update-meeting',
        sessionId: 'session-cli-1',
        payload: { addTags: ['将被删除标签'], createMissingTags: false },
      },
      toSessionDetail,
    )
    await secondEntered.promise
    useTagStore.getState().deleteTag(existingTag.id)
    secondRelease.resolve()

    await expect(cliPromise2).rejects.toMatchObject({ code: 'TAG_NOT_FOUND' })
    await sessionRepository.waitForPendingWrites()
    spy2.mockRestore()

    const reloaded = (await sessionStorageModule.getSessions()).find(s => s.id === 'session-cli-1')
    expect(reloaded?.tagIds).not.toContain(existingTag.id)
    expect(useTagStore.getState().tags.some(t => t.id === existingTag.id)).toBe(false)
  })

  it('R4-F04: startup tag reconciliation uses persisted versions so failed desktop IDB mirrors never roll back confirmed local tags', async () => {
    const idbStores = new Map<string, Map<string, unknown>>([
      [storageSharedModule.META_STORE, new Map([[storageSharedModule.META_KEY_SETTINGS_MIGRATED, { key: storageSharedModule.META_KEY_SETTINGS_MIGRATED, value: true }]])],
      [storageSharedModule.SETTINGS_STORE, new Map()],
      [storageSharedModule.TAGS_STORE, new Map([[storageSharedModule.TAGS_SINGLETON_KEY, { id: storageSharedModule.TAGS_SINGLETON_KEY, data: [{ id: 't1', name: 'A', color: 'blue' }], version: 1 }]])],
    ])
    const fakeDb = {
      transaction(storeName: string) {
        const map = idbStores.get(storeName) ?? new Map<string, unknown>()
        const tx: {
          oncomplete: (() => void) | null
          onerror: (() => void) | null
          onabort: (() => void) | null
          error: Error | null
          objectStore: () => {
            get: (k: string) => { result?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null; error: null }
            put: (v: { id?: string; key?: string }) => { onsuccess: (() => void) | null; onerror: (() => void) | null; error: null }
          }
          abort: () => void
        } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
          abort: () => {},
          objectStore: () => ({
            get: (k: string) => {
              const req: { result?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null; error: null } = {
                result: map.get(k),
                onsuccess: null,
                onerror: null,
                error: null,
              }
              queueMicrotask(() => {
                req.onsuccess?.()
                tx.oncomplete?.()
              })
              return req
            },
            put: (v: { id?: string; key?: string }) => {
              const req: { onsuccess: (() => void) | null; onerror: (() => void) | null; error: null } = {
                onsuccess: null,
                onerror: null,
                error: null,
              }
              map.set(String(v.id ?? v.key), v)
              queueMicrotask(() => {
                req.onsuccess?.()
                tx.oncomplete?.()
              })
              return req
            },
          }),
        }
        return tx
      },
    }
    vi.stubGlobal('indexedDB', {
      open() {
        const req: { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null; onupgradeneeded: (() => void) | null } = {
          result: fakeDb,
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
        }
        queueMicrotask(() => req.onsuccess?.())
        return req
      },
    })

    try {
      // Desktop confirmed tag B in localStorage (v=2), while IDB still holds stale [A] (v=1).
      const localTags = [
        { id: 't1', name: 'A', color: 'blue' },
        { id: 't2', name: 'B', color: 'green' },
      ]
      localStorage.setItem(storageSharedModule.STORAGE_KEYS.TAGS, JSON.stringify(localTags))
      localStorage.setItem(storageSharedModule.STORAGE_KEYS.TAGS_VERSION, '2')

      await settingsStorageModule.initStorage()
      expect(getTags()).toEqual(localTags)
      expect(idbStores.get(storageSharedModule.TAGS_STORE)?.get(storageSharedModule.TAGS_SINGLETON_KEY)).toEqual({
        id: storageSharedModule.TAGS_SINGLETON_KEY,
        data: localTags,
        version: 2,
      })

      // Conversely, when IDB is newer (v=3, e.g. CLI durable write where localStorage mirror failed), IDB wins.
      const newerIdbTags = [...localTags, { id: 't3', name: 'CLI-Tag', color: 'purple' }]
      idbStores.get(storageSharedModule.TAGS_STORE)?.set(storageSharedModule.TAGS_SINGLETON_KEY, {
        id: storageSharedModule.TAGS_SINGLETON_KEY,
        data: newerIdbTags,
        version: 3,
      })
      await settingsStorageModule.initStorage()
      expect(getTags()).toEqual(newerIdbTags)
      expect(localStorage.getItem(storageSharedModule.STORAGE_KEYS.TAGS_VERSION)).toBe('3')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('R4-F05: apply --merge-summary updates live currentPostProcess and recoverySession with merged desktop action items', async () => {
    const initialSession = makeSession({
      id: 'session-cli-1',
      status: 'recording',
      postProcess: {
        summary: '原摘要',
        actionItems: ['任务1', '任务2'],
        completedActionItems: [],
        keywords: ['旧词'],
        status: 'success',
      },
    })
    seedRepository([initialSession])
    useSessionStore.setState({
      currentSessionId: 'session-cli-1',
      currentPostProcess: initialSession.postProcess,
      recoverySession: initialSession,
    })
    await sessionRepository.waitForPendingWrites()

    const entered = createDeferred()
    const release = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let paused = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!paused) {
        paused = true
        entered.resolve()
        await release.promise
      }
      return origUpsert(...args)
    })

    const applyPromise = executeCliSessionAction(
      {
        type: 'apply-meeting',
        sessionId: 'session-cli-1',
        payload: {
          mergeSummary: true,
          postProcess: { keywords: ['新词'] },
        },
      },
      toSessionDetail,
    )

    await entered.promise
    useSessionStore.getState().updateSessionPostProcess('session-cli-1', { completedActionItems: ['任务1'] })
    release.resolve()

    await applyPromise
    await sessionRepository.waitForPendingWrites()
    spy.mockRestore()

    const state = useSessionStore.getState()
    expect(state.currentPostProcess?.keywords).toEqual(['新词'])
    expect(state.currentPostProcess?.completedActionItems).toEqual(['任务1'])
    expect(state.recoverySession?.postProcess?.completedActionItems).toEqual(['任务1'])
  })

  it('R4-F06: invalidates in-flight desktop AI summary/mindmap tasks when CLI writes or clears them (both success and error callbacks)', async () => {
    const mmSuccessDeferred = createDeferred<{ mindMap: { markdown: string; title: string; status: 'success' } }>()
    const mmErrorDeferred = createDeferred<{ mindMap: { markdown: string; title: string; status: 'success' } }>()
    const sumSuccessDeferred = createDeferred<{ postProcess: { summary: string; status: 'success' } }>()
    const sumErrorDeferred = createDeferred<{ postProcess: { summary: string; status: 'success' } }>()

    const mmSpy = vi.spyOn(aiPostProcessModule, 'generateSessionMindMap')
      .mockImplementationOnce(() => mmSuccessDeferred.promise as never)
      .mockImplementationOnce(() => mmErrorDeferred.promise as never)
    const sumSpy = vi.spyOn(aiPostProcessModule, 'generateSessionBriefing')
      .mockImplementationOnce(() => sumSuccessDeferred.promise as never)
      .mockImplementationOnce(() => sumErrorDeferred.promise as never)

    try {
      // 1. Desktop starts mindMap generation, then CLI clears it -> delayed AI success must NOT resurrect it.
      const pendingMm1 = useSessionStore.getState().generateSessionMindMap('session-cli-1')
      await executeCliSessionAction({ type: 'clear-mindmap', sessionId: 'session-cli-1' }, toSessionDetail)
      mmSuccessDeferred.resolve({ mindMap: { markdown: '# 过期的AI导图\n## A', title: '过期', status: 'success' } })
      await pendingMm1
      expect(useSessionStore.getState().sessions[0].mindMap).toBeUndefined()

      // 2. Desktop starts mindMap generation, CLI writes a valid mindMap -> delayed AI error must NOT overwrite status to 'error'.
      const pendingMm2 = useSessionStore.getState().generateSessionMindMap('session-cli-1')
      await executeCliSessionAction(
        { type: 'set-mindmap', sessionId: 'session-cli-1', payload: { markdown: '# CLI 新导图\n## 分支' } },
        toSessionDetail,
      )
      mmErrorDeferred.reject(new Error('Network timeout'))
      await expect(pendingMm2).rejects.toThrow('Network timeout')
      expect(useSessionStore.getState().sessions[0].mindMap?.status).toBe('success')
      expect(useSessionStore.getState().sessions[0].mindMap?.markdown).toContain('# CLI 新导图')

      // 3. Desktop starts summary generation, CLI writes summary -> delayed AI success must NOT clobber CLI summary.
      const pendingSum1 = useSessionStore.getState().generateSessionPostProcess('session-cli-1')
      await executeCliSessionAction(
        { type: 'set-summary', sessionId: 'session-cli-1', payload: { summary: 'CLI 最终总结' } },
        toSessionDetail,
      )
      sumSuccessDeferred.resolve({ postProcess: { summary: '过期 AI 总结', status: 'success' } })
      await pendingSum1
      expect(useSessionStore.getState().sessions[0].postProcess?.summary).toBe('CLI 最终总结')

      // 4. Desktop starts summary generation, CLI writes summary -> delayed AI error must NOT mark it error.
      const pendingSum2 = useSessionStore.getState().generateSessionPostProcess('session-cli-1')
      await executeCliSessionAction(
        { type: 'set-summary', sessionId: 'session-cli-1', payload: { summary: 'CLI 稳定总结' } },
        toSessionDetail,
      )
      sumErrorDeferred.reject(new Error('Upstream 500'))
      await expect(pendingSum2).rejects.toThrow('Upstream 500')
      expect(useSessionStore.getState().sessions[0].postProcess?.status).toBe('success')
      expect(useSessionStore.getState().sessions[0].postProcess?.summary).toBe('CLI 稳定总结')
    } finally {
      mmSpy.mockRestore()
      sumSpy.mockRestore()
    }
  })

  it('R4-F07: validates Markdown reference links, angle-bracket links, links after empty code fences, and Markmap links identically to renderers', async () => {
    const img = makeImage()
    seedRepository([makeSession({ images: [] })])
    await sessionRepository.waitForPendingWrites()

    // Reference-style link to missing image must be rejected.
    await expect(
      executeCliSessionAction(
        {
          type: 'set-summary',
          sessionId: 'session-cli-1',
          payload: { summary: '[架构图][ref]\n\n[ref]: #image-unknown' },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })

    // Angle-bracket link to missing image must be rejected.
    await expect(
      executeCliSessionAction(
        {
          type: 'set-summary',
          sessionId: 'session-cli-1',
          payload: { summary: '[架构图](<#image-missing>)' },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })

    // Link after an empty fenced code block must NOT be stripped; missing target must fail.
    await expect(
      executeCliSessionAction(
        {
          type: 'set-summary',
          sessionId: 'session-cli-1',
          payload: { summary: '```\n```\n[真实](#image-after-empty-fence)' },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })

    // Markmap reference link & angle-bracket link to missing image must be rejected.
    await expect(
      executeCliSessionAction(
        {
          type: 'set-mindmap',
          sessionId: 'session-cli-1',
          payload: { markdown: '# 根\n## [导图引用][r]\n\n[r]: #image-mm-missing' },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })

    // Valid reference link, angle-bracket link, and link after empty fence collect imageIds properly.
    seedRepository([makeSession({ images: [img] })])
    await sessionRepository.waitForPendingWrites()

    const sumRes = await executeCliSessionAction(
      {
        type: 'set-summary',
        sessionId: 'session-cli-1',
        payload: {
          summary: [
            '```',
            '```',
            '[参考链接][r]',
            '',
            `[r]: #image-${img.id}`,
          ].join('\n'),
        },
      },
      toSessionDetail,
    ) as { postProcess: { imageIds?: string[] } }
    expect(sumRes.postProcess.imageIds).toEqual([img.id])

    const mmRes = await executeCliSessionAction(
      {
        type: 'set-mindmap',
        sessionId: 'session-cli-1',
        payload: {
          markdown: `# 根\n## [尖括号](<#image-${img.id}>)\n## \`[忽略](#image-ignored)\``,
        },
      },
      toSessionDetail,
    ) as { mindMap: { imageIds?: string[] } }
    expect(mmRes.mindMap.imageIds).toEqual([img.id])
  })

  it('R5-F01: multi-round convergence preserves remapped desktop tag ID across a subsequent session title edit', async () => {
    const firstEntered = createDeferred()
    const firstRelease = createDeferred()
    const secondEntered = createDeferred()
    const secondRelease = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let callCount = 0
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      callCount++
      if (callCount === 1) {
        firstEntered.resolve()
        await firstRelease.promise
      } else if (callCount === 2) {
        secondEntered.resolve()
        await secondRelease.promise
      }
      return origUpsert(...args)
    })

    const cliPromise = executeCliSessionAction(
      { type: 'update-meeting', sessionId: 'session-cli-1', payload: { addTags: ['abc'] } },
      toSessionDetail,
    )

    // Round 1: desktop creates case-insensitive duplicate "ABC".
    await firstEntered.promise
    const desktopTag = useTagStore.getState().addTag('ABC', 'green')
    firstRelease.resolve()

    // Round 2: desktop edits meeting title while remapped session+tags are persisting.
    await secondEntered.promise
    useSessionStore.getState().updateSessionTitle('session-cli-1', '多轮并发新标题')
    secondRelease.resolve()

    const res = await cliPromise as { session: TranscriptSession; createdTags: Array<{ id: string }> }
    await sessionRepository.waitForPendingWrites()
    spy.mockRestore()

    const reloaded = (await sessionStorageModule.getSessions()).find(s => s.id === 'session-cli-1')
    const catalogIds = new Set(getTags().map(t => t.id))
    expect(res.createdTags).toEqual([])
    expect(res.session.tagIds).toEqual([desktopTag.id])
    expect(reloaded?.title).toBe('多轮并发新标题')
    expect(reloaded?.tagIds).toEqual([desktopTag.id])
    expect(reloaded?.tagIds?.every(id => catalogIds.has(id))).toBe(true)
    expect(useTagStore.getState().tags).toEqual([desktopTag])
  })

  it('R5-F02: live recording transcript events sync into repository immediately so read and write optimistic locks share the exact same snapshot', async () => {
    const draftId = useSessionStore.getState().startNewSession()
    const initialSession = useSessionStore.getState().sessions.find(s => s.id === draftId)!
    const fp0 = await inputFingerprint(initialSession, 'auto')

    // Live transcript arrives before debounced autosave fires.
    useSessionStore.getState().applyTranscriptEvent({
      type: 'tokens',
      tokens: [{ text: '刚刚说出的实时转写内容', isFinal: true }],
    })
    const liveSession = useSessionStore.getState().sessions.find(s => s.id === draftId)!
    const fp1 = await inputFingerprint(liveSession, 'auto')
    expect(fp1).not.toBe(fp0)

    // Stale fingerprint F0 must be rejected.
    await expect(
      executeCliSessionAction(
        { type: 'set-summary', sessionId: draftId, payload: { summary: '陈旧总结', ifMatchFingerprint: fp0 } },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'STALE_INPUT' })

    // Fresh fingerprint F1 must succeed AND keep live transcript intact in Zustand.
    const ok = await executeCliSessionAction(
      { type: 'set-summary', sessionId: draftId, payload: { summary: '实时总结', ifMatchFingerprint: fp1 } },
      toSessionDetail,
    ) as { session: TranscriptSession; postProcess: { inputFingerprint?: string } }
    expect(ok.postProcess.inputFingerprint).toBe(fp1)
    const afterStore = useSessionStore.getState().sessions.find(s => s.id === draftId)!
    expect(afterStore.transcript).toContain('刚刚说出的实时转写内容')
    useSessionStore.getState().endCurrentSession()
    await sessionRepository.waitForPendingWrites()
  })

  it('R5-F03: rejects optimistic lock with STALE_INPUT and rolls back if AI input material changes during persistence', async () => {
    const initial = makeSession({
      id: 'session-cli-1',
      transcript: '原始转写文本',
      correction: { mode: 'quick', status: 'done', correctedText: '旧校对稿', requiresAdoption: false },
    })
    seedRepository([initial])
    await sessionRepository.waitForPendingWrites()
    const fpBefore = await inputFingerprint(initial, 'auto')

    const firstEntered = createDeferred()
    const firstRelease = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let paused = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!paused) {
        paused = true
        firstEntered.resolve()
        await firstRelease.promise
      }
      return origUpsert(...args)
    })

    const applyPromise = executeCliSessionAction(
      {
        type: 'apply-meeting',
        sessionId: 'session-cli-1',
        payload: {
          tags: ['不应残留标签'],
          postProcess: { summary: '基于旧校对稿的总结' },
          ifMatchFingerprint: fpBefore,
        },
      },
      toSessionDetail,
    )

    await firstEntered.promise
    // Desktop starts a new correction pass (changes resolveInputText -> aiInputKey changes).
    useSessionStore.getState().updateSessionCorrection('session-cli-1', { status: 'correcting', correctedText: '' })
    firstRelease.resolve()

    await expect(applyPromise).rejects.toMatchObject({ code: 'STALE_INPUT' })
    await sessionRepository.waitForPendingWrites()
    spy.mockRestore()

    const reloaded = (await sessionStorageModule.getSessions()).find(s => s.id === 'session-cli-1')
    expect(reloaded?.postProcess).toBeUndefined()
    expect(reloaded?.tagIds).toEqual([])
    expect(getTags()).toEqual([])
  })

  it('R5-F04: rejects with TOPIC_NOT_FOUND and rolls back when target topic is concurrently deleted during commit', async () => {
    const targetTopic = useTopicStore.getState().addTopic('将被删除主题', '📌')
    seedRepository([makeSession({ id: 'session-cli-1', topicId: undefined })])
    await sessionRepository.waitForPendingWrites()

    const firstEntered = createDeferred()
    const firstRelease = createDeferred()
    const origUpsert = sessionStorageModule.upsertSessionWithTags
    let paused = false
    const spy = vi.spyOn(sessionStorageModule, 'upsertSessionWithTags').mockImplementation(async (...args) => {
      if (!paused) {
        paused = true
        firstEntered.resolve()
        await firstRelease.promise
      }
      return origUpsert(...args)
    })

    const updatePromise = executeCliSessionAction(
      {
        type: 'update-meeting',
        sessionId: 'session-cli-1',
        payload: { topic: targetTopic.id, addTags: ['随主题回滚标签'] },
      },
      toSessionDetail,
    )

    await firstEntered.promise
    useTopicStore.getState().deleteTopic(targetTopic.id)
    firstRelease.resolve()

    await expect(updatePromise).rejects.toMatchObject({ code: 'TOPIC_NOT_FOUND' })
    await sessionRepository.waitForPendingWrites()
    spy.mockRestore()

    const reloaded = (await sessionStorageModule.getSessions()).find(s => s.id === 'session-cli-1')
    expect(reloaded?.topicId).toBeUndefined()
    expect(getTags()).toEqual([])
  })

  it('R5-F05: discarding an empty recording draft during async CLI prepare prevents resurrection in persistent storage', async () => {
    const draftId = useSessionStore.getState().startNewSession()
    await sessionRepository.waitForPendingWrites()

    const origDigest = crypto.subtle.digest.bind(crypto.subtle)
    const digestEntered = createDeferred()
    const digestRelease = createDeferred()
    let blocked = false
    const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (alg, data) => {
      if (!blocked) {
        blocked = true
        digestEntered.resolve()
        await digestRelease.promise
      }
      return origDigest(alg, data)
    })

    const cliPromise = executeCliSessionAction(
      { type: 'set-summary', sessionId: draftId, payload: { summary: '不应复活已丢弃空会话' } },
      toSessionDetail,
    )

    await digestEntered.promise
    useSessionStore.getState().endCurrentSession()
    digestRelease.resolve()

    await expect(cliPromise).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' })
    await sessionRepository.waitForPendingWrites()
    digestSpy.mockRestore()

    expect(useSessionStore.getState().sessions.some(s => s.id === draftId)).toBe(false)
    const reloaded = await sessionStorageModule.getSessions()
    expect(reloaded.some(s => s.id === draftId)).toBe(false)
  })

  it('R5-F06: auxiliary-only --merge (completedActionItems) preserves existing inputFingerprint and generatedAt so stale warning remains accurate', async () => {
    const img = makeImage('22222222-2222-2222-2222-222222222222', 10_000)
    seedRepository([makeSession({ images: [{ ...img, caption: '原图说明 A' }] })])
    await sessionRepository.waitForPendingWrites()

    const initial = await executeCliSessionAction(
      {
        type: 'set-summary',
        sessionId: 'session-cli-1',
        payload: {
          summary: '基于原图说明 A 的总结',
          actionItems: ['事项1', '事项2'],
        },
      },
      toSessionDetail,
    ) as { postProcess: { inputFingerprint?: string; generatedAt?: number } }
    const fpA = initial.postProcess.inputFingerprint!
    const genA = initial.postProcess.generatedAt!

    // Update image caption to B -> current input fingerprint changes to fpB.
    await executeCliSessionAction(
      {
        type: 'update-image',
        sessionId: 'session-cli-1',
        imageId: img.id,
        payload: { caption: '更新后图说明 B' },
      },
      toSessionDetail,
    )
    const fpB = await inputFingerprint(useSessionStore.getState().sessions[0], 'auto')
    expect(fpB).not.toBe(fpA)

    // Merge ONLY completedActionItems -> must NOT mask staleness by stamping fpB!
    const merged = await executeCliSessionAction(
      {
        type: 'set-summary',
        sessionId: 'session-cli-1',
        payload: {
          completedActionItems: ['事项1'],
          merge: true,
        },
      },
      toSessionDetail,
    ) as { postProcess: { inputFingerprint?: string; generatedAt?: number; completedActionItems?: string[] } }

    expect(merged.postProcess.completedActionItems).toEqual(['事项1'])
    expect(merged.postProcess.inputFingerprint).toBe(fpA)
    expect(merged.postProcess.generatedAt).toBe(genA)
  })

  it('R5-F07 & R5-F08: rejects contradictory addTags/removeTags deterministically and rejects empty #image- links in summary and mindMap', async () => {
    // R5-F07: Contradictory add+remove of the same tag fails identically on first and repeated calls.
    await expect(
      executeCliSessionAction(
        {
          type: 'update-meeting',
          sessionId: 'session-cli-1',
          payload: { addTags: ['待跟进'], removeTags: ['待跟进'] },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    const existingTag = useTagStore.getState().addTag('已存在冲突', 'blue')
    await expect(
      executeCliSessionAction(
        {
          type: 'update-meeting',
          sessionId: 'session-cli-1',
          payload: { addTags: [existingTag.id], removeTags: ['已存在冲突'] },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // R5-F08: Empty #image- reference must be rejected in both summary and mindMap.
    await expect(
      executeCliSessionAction(
        {
          type: 'set-summary',
          sessionId: 'session-cli-1',
          payload: { summary: '[会议白板](#image-)' },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })

    await expect(
      executeCliSessionAction(
        {
          type: 'set-mindmap',
          sessionId: 'session-cli-1',
          payload: { markdown: '# 导图\n## [会议白板](#image-)' },
        },
        toSessionDetail,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_NOT_FOUND' })
  })
})
