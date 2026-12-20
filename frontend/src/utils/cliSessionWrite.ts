import {
  CliWriteError,
  MAX_ACTION_ITEMS_COUNT,
  MAX_CHAPTERS_COUNT,
  MAX_IMAGE_CAPTION_LENGTH,
  MAX_KEYWORDS_COUNT,
  MAX_MINDMAP_MARKDOWN_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TAG_NAME_LENGTH,
  MAX_TAG_SUGGESTIONS_COUNT,
  MAX_TITLE_LENGTH,
  MAX_TOPIC_DESCRIPTION_LENGTH,
  MAX_TOPIC_NAME_LENGTH,
  VALID_TAG_COLORS,
  type CliChapterInput,
  type CliClearOptions,
  type CliCreateTagPayload,
  type CliCreateTopicPayload,
  type CliImageAddPayload,
  type CliImageUpdatePayload,
  type CliMeetingApplyPayload,
  type CliMeetingUpdatePayload,
  type CliMindMapExportFormat,
  type CliMindMapExportResult,
  type CliMindMapSetPayload,
  type CliSessionAction,
  type CliSummarySetPayload,
} from '../../../shared/cliWriteContract'
import type { SessionImage } from '../../../shared/sessionImages'
import type {
  AiPostProcessConfig,
  Tag,
  Topic,
  TranscriptChapter,
  TranscriptMindMap,
  TranscriptPostProcess,
  TranscriptSession,
} from '../types'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkRehype from 'remark-rehype'
import { aiInputKey, inputFingerprint } from '../services/aiSessionContext'
import { restoringBackup } from '../services/completeBackup'
import { flushImageRemovals, queueImageRemoval } from '../services/imageCleanup'
import {
  invalidateSessionMindMapGeneration,
  invalidateSessionPostProcessGeneration,
  useSessionStore,
} from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useTagStore } from '../stores/tagStore'
import { useTopicStore } from '../stores/topicStore'
import { useUIStore } from '../stores/uiStore'
import { mergeSessionPostProcess } from './sessionLifecycle'
import { sessionRepository } from './sessionRepository'
import {
  bumpTagRevision,
  getTagRevision,
  getTopicRevision,
  readTagsStrict,
  readTopicsStrict,
  saveTagsDurable,
  saveTopics,
} from './settingsStorage'
import { generateId } from './storageUtils'
import { renderMindMapExportBytes, validateMarkmapMarkdown } from './mindMapExport'

const markdownLinkProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype)

const ALLOWED_UPDATE_KEYS = new Set(['title', 'topic', 'tags', 'addTags', 'removeTags', 'createMissingTags'])
const ALLOWED_SUMMARY_KEYS = new Set([
  'summary', 'actionItems', 'completedActionItems', 'keywords', 'chapters',
  'titleSuggestion', 'tagSuggestions', 'imageIds', 'model', 'merge', 'ifMatchFingerprint',
])
const ALLOWED_APPLY_SUMMARY_KEYS = new Set([
  'summary', 'actionItems', 'completedActionItems', 'keywords', 'chapters',
  'titleSuggestion', 'tagSuggestions', 'imageIds', 'model',
])
const ALLOWED_CHAPTER_KEYS = new Set(['title', 'summary', 'startMs', 'endMs'])
const ALLOWED_MINDMAP_KEYS = new Set(['markdown', 'title', 'imageIds', 'model', 'force', 'ifMatchFingerprint'])
const ALLOWED_APPLY_MINDMAP_KEYS = new Set(['markdown', 'title', 'imageIds', 'model'])
const ALLOWED_APPLY_KEYS = new Set([
  'title', 'topic', 'tags', 'addTags', 'removeTags', 'createMissingTags',
  'postProcess', 'mindMap', 'mergeSummary', 'force', 'ifMatchFingerprint',
])
const ALLOWED_IMAGE_UPDATE_KEYS = new Set(['atMs', 'caption'])
const ALLOWED_CREATE_TAG_KEYS = new Set(['name', 'color'])
const ALLOWED_CREATE_TOPIC_KEYS = new Set(['name', 'emoji', 'description'])

let tagWriteQueue: Promise<unknown> = Promise.resolve()

function withTagWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tagWriteQueue.catch(() => undefined).then(fn)
  tagWriteQueue = run.catch(() => undefined)
  return run
}

function assertAllowedKeys(
  raw: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliWriteError('INVALID_ARGUMENT', `${label} 必须是 JSON 对象`)
  }
  const obj = raw as Record<string, unknown>
  const unknownKeys = Object.keys(obj).filter(key => !allowed.has(key))
  if (unknownKeys.length > 0) {
    throw new CliWriteError(
      'INVALID_ARGUMENT',
      `${label} 包含不支持的字段：${unknownKeys.join(', ')}`,
    )
  }
  return obj
}

interface HastNodeLike {
  type?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNodeLike[]
}

function extractMarkdownImageLinkIds(text: string): string[] {
  // R4-F07: Parse with the exact remark + remark-gfm + remark-rehype pipeline used by MarkdownRenderer
  // so inline links, reference links, angle-bracket links, and code blocks match actual rendered <a> semantics.
  const hast = markdownLinkProcessor.runSync(markdownLinkProcessor.parse(text)) as unknown as HastNodeLike
  const ids: string[] = []
  const walk = (node: HastNodeLike | undefined) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'element' && node.tagName === 'a') {
      const href = node.properties?.href
      if (typeof href === 'string' && href.startsWith('#image-')) {
        ids.push(href.slice(7))
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child)
      }
    }
  }
  walk(hast)
  return ids
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

function loadTagsStrict(): Tag[] {
  let stored: Tag[]
  try {
    stored = readTagsStrict()
  } catch (error) {
    throw new CliWriteError('SESSION_PERSIST_FAILED', error instanceof Error ? error.message : '本地标签存储损坏')
  }
  const state = useTagStore.getState()
  if (state.tags.length === 0 && stored.length > 0) {
    useTagStore.setState({ tags: stored })
    return stored
  }
  return state.tags
}

function loadTopicsStrict(): Topic[] {
  let stored: Topic[]
  try {
    stored = readTopicsStrict()
  } catch (error) {
    throw new CliWriteError('SESSION_PERSIST_FAILED', error instanceof Error ? error.message : '本地主题存储损坏')
  }
  const state = useTopicStore.getState()
  if (state.topics.length === 0 && stored.length > 0) {
    useTopicStore.setState({ topics: stored })
    return stored
  }
  return state.topics
}

function getPreference(): NonNullable<AiPostProcessConfig['preferCorrectedText']> {
  return useSettingsStore.getState().settings.aiPostProcess?.preferCorrectedText || 'auto'
}

function getSessionOrThrow(sessionId: string): TranscriptSession {
  const session = useSessionStore.getState().sessions.find(item => item.id === sessionId)
  if (!session) {
    throw new CliWriteError('SESSION_NOT_FOUND', `找不到会议：${sessionId}`)
  }
  return session
}

function assertNotRestoringBackup(): void {
  if (restoringBackup || sessionRepository.isWritesBlocked()) {
    throw new CliWriteError('LIBRARY_UNAVAILABLE', '正在恢复备份，暂时无法修改会议资料，请等待恢复完成后重试')
  }
}

function validateOptionalBoolean(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'boolean') {
    throw new CliWriteError('INVALID_ARGUMENT', `${fieldName} 必须是布尔值 (true/false)`)
  }
  return raw
}

function validateOptionalFingerprintArg(expected: unknown): string | undefined {
  if (expected === undefined) return undefined
  if (typeof expected !== 'string' || !expected.trim()) {
    throw new CliWriteError('INVALID_ARGUMENT', 'ifMatchFingerprint 必须是非空字符串')
  }
  return expected.trim()
}

async function computeCurrentFingerprint(session: TranscriptSession): Promise<{
  fingerprint: string
  preference: NonNullable<AiPostProcessConfig['preferCorrectedText']>
}> {
  const preference = getPreference()
  const fingerprint = await inputFingerprint(session, preference)
  return { fingerprint, preference }
}

async function assertFingerprintMatch(session: TranscriptSession, expected?: unknown): Promise<{
  fingerprint: string
  preference: NonNullable<AiPostProcessConfig['preferCorrectedText']>
}> {
  const normalizedExpected = validateOptionalFingerprintArg(expected)
  const current = await computeCurrentFingerprint(session)
  if (normalizedExpected !== undefined && normalizedExpected !== current.fingerprint) {
    throw new CliWriteError(
      'STALE_INPUT',
      `输入指纹不匹配（期望 ${normalizedExpected}，当前 ${current.fingerprint}）`,
    )
  }
  return current
}

function validateTitle(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CliWriteError('INVALID_ARGUMENT', 'title 必须是字符串')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new CliWriteError('INVALID_ARGUMENT', '会议标题不能为空')
  }
  if (trimmed.length > MAX_TITLE_LENGTH) {
    throw new CliWriteError('INVALID_ARGUMENT', `会议标题不能超过 ${MAX_TITLE_LENGTH} 个字符`)
  }
  return trimmed
}

function validateStringList(
  raw: unknown,
  fieldName: string,
  maxItems: number,
  maxItemLength = 1000,
): string[] {
  if (!Array.isArray(raw)) {
    throw new CliWriteError('INVALID_ARGUMENT', `${fieldName} 必须是字符串数组`)
  }
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new CliWriteError('INVALID_ARGUMENT', `${fieldName} 中的每一项都必须是字符串`)
    }
    const trimmed = item.trim()
    if (!trimmed) continue
    if (trimmed.length > maxItemLength) {
      throw new CliWriteError('INVALID_ARGUMENT', `${fieldName} 单项不能超过 ${maxItemLength} 个字符`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  if (result.length > maxItems) {
    throw new CliWriteError('INVALID_ARGUMENT', `${fieldName} 数量不能超过 ${maxItems} 条`)
  }
  return result
}

function validateChapters(raw: unknown): TranscriptChapter[] {
  if (!Array.isArray(raw)) {
    throw new CliWriteError('INVALID_ARGUMENT', 'chapters 必须是数组')
  }
  if (raw.length > MAX_CHAPTERS_COUNT) {
    throw new CliWriteError('INVALID_ARGUMENT', `chapters 数量不能超过 ${MAX_CHAPTERS_COUNT} 条`)
  }
  const chapters: TranscriptChapter[] = []
  for (let i = 0; i < raw.length; i++) {
    const entry = assertAllowedKeys(raw[i], ALLOWED_CHAPTER_KEYS, `chapters[${i}]`) as unknown as CliChapterInput
    const title = typeof entry.title === 'string' ? entry.title.trim() : ''
    if (!title) {
      throw new CliWriteError('INVALID_ARGUMENT', `chapters[${i}].title 不能为空`)
    }
    if (title.length > MAX_TITLE_LENGTH) {
      throw new CliWriteError('INVALID_ARGUMENT', `chapters[${i}].title 不能超过 ${MAX_TITLE_LENGTH} 个字符`)
    }
    let summary: string | undefined
    if (entry.summary !== undefined) {
      if (typeof entry.summary !== 'string') {
        throw new CliWriteError('INVALID_ARGUMENT', `chapters[${i}].summary 必须是字符串`)
      }
      summary = entry.summary.trim() || undefined
    }
    let startMs: number | undefined
    if (entry.startMs !== undefined) {
      if (typeof entry.startMs !== 'number' || !Number.isFinite(entry.startMs) || entry.startMs < 0) {
        throw new CliWriteError('INVALID_ARGUMENT', `chapters[${i}].startMs 必须是非负数字`)
      }
      startMs = Math.round(entry.startMs)
    }
    let endMs: number | undefined
    if (entry.endMs !== undefined) {
      if (typeof entry.endMs !== 'number' || !Number.isFinite(entry.endMs) || entry.endMs < 0) {
        throw new CliWriteError('INVALID_ARGUMENT', `chapters[${i}].endMs 必须是非负数字`)
      }
      endMs = Math.round(entry.endMs)
    }
    if (startMs !== undefined && endMs !== undefined && endMs < startMs) {
      throw new CliWriteError('INVALID_ARGUMENT', `chapters[${i}].endMs 不能小于 startMs`)
    }
    chapters.push({
      title,
      ...(summary !== undefined ? { summary } : {}),
      ...(startMs !== undefined ? { startMs } : {}),
      ...(endMs !== undefined ? { endMs } : {}),
    })
  }
  return chapters
}

function validateAndCollectImageIds(
  session: TranscriptSession,
  explicitImageIds: unknown,
  textsToScan: Array<string | undefined>,
  preExtractedImageIds: string[] = [],
): string[] | undefined {
  const validIds = new Set((session.images || []).map(img => img.id))
  const collected = new Set<string>()

  if (explicitImageIds !== undefined) {
    if (!Array.isArray(explicitImageIds)) {
      throw new CliWriteError('INVALID_ARGUMENT', 'imageIds 必须是字符串数组')
    }
    for (const id of explicitImageIds) {
      if (typeof id !== 'string' || !id.trim()) {
        throw new CliWriteError('INVALID_ARGUMENT', 'imageIds 中的图片 ID 必须是非空字符串')
      }
      const trimmed = id.trim()
      if (!validIds.has(trimmed)) {
        throw new CliWriteError('IMAGE_NOT_FOUND', `引用的图片不存在于当前会议：${trimmed}`)
      }
      collected.add(trimmed)
    }
  }

  for (const text of textsToScan) {
    if (!text) continue
    for (const refId of extractMarkdownImageLinkIds(text)) {
      if (!refId || !validIds.has(refId)) {
        throw new CliWriteError(
          'IMAGE_NOT_FOUND',
          refId ? `正文中引用的图片不存在于当前会议：${refId}` : '正文中存在空的图片引用链接 (#image-)',
        )
      }
      collected.add(refId)
    }
  }

  for (const refId of preExtractedImageIds) {
    if (!refId || !validIds.has(refId)) {
      throw new CliWriteError(
        'IMAGE_NOT_FOUND',
        refId ? `正文中引用的图片不存在于当前会议：${refId}` : '正文中存在空的图片引用链接 (#image-)',
      )
    }
    collected.add(refId)
  }

  return collected.size > 0 ? Array.from(collected) : (explicitImageIds !== undefined ? [] : undefined)
}

interface ResolvedTagCommit {
  mode: 'replace' | 'incremental'
  finalTagIds: string[]
  addedTagIds: string[]
  removedTagIds: string[]
  createdTags: Tag[]
  matchedNameById: Map<string, string>
  nextTags?: Tag[]
  previousTags?: Tag[]
  tagRevBeforeCommit: number
}

function validateTagInputShape(
  input: Pick<CliMeetingUpdatePayload, 'tags' | 'addTags' | 'removeTags' | 'createMissingTags'>,
): boolean {
  validateOptionalBoolean(input.createMissingTags, 'createMissingTags')
  const hasReplace = input.tags !== undefined
  const hasAdd = input.addTags !== undefined
  const hasRemove = input.removeTags !== undefined
  if (!hasReplace && !hasAdd && !hasRemove) return false

  if (hasReplace && (hasAdd || hasRemove)) {
    throw new CliWriteError('INVALID_ARGUMENT', 'tags 不能与 addTags 或 removeTags 同时使用')
  }
  if (hasReplace) {
    if (!Array.isArray(input.tags)) throw new CliWriteError('INVALID_ARGUMENT', 'tags 必须是字符串数组')
    for (const item of input.tags) {
      if (typeof item !== 'string' || !item.trim()) throw new CliWriteError('INVALID_ARGUMENT', 'tags 中不能包含空值或非字符串')
    }
  }
  if (hasAdd) {
    if (!Array.isArray(input.addTags)) throw new CliWriteError('INVALID_ARGUMENT', 'addTags 必须是字符串数组')
    for (const item of input.addTags) {
      if (typeof item !== 'string' || !item.trim()) throw new CliWriteError('INVALID_ARGUMENT', 'addTags 中不能包含空值或非字符串')
    }
  }
  if (hasRemove) {
    if (!Array.isArray(input.removeTags)) throw new CliWriteError('INVALID_ARGUMENT', 'removeTags 必须是字符串数组')
    for (const item of input.removeTags) {
      if (typeof item !== 'string' || !item.trim()) throw new CliWriteError('INVALID_ARGUMENT', 'removeTags 中不能包含空值或非字符串')
    }
  }
  if (hasAdd && hasRemove) {
    // R5-F07: Reject contradictory add+remove of the same tag within one request so execution is deterministic and idempotent.
    const addLower = new Set(input.addTags!.map(item => item.trim().toLowerCase()))
    for (const item of input.removeTags!) {
      if (addLower.has(item.trim().toLowerCase())) {
        throw new CliWriteError('INVALID_ARGUMENT', `addTags 与 removeTags 不能同时指定同一个标签：${item.trim()}`)
      }
    }
  }
  return true
}

function resolveTagUpdateFromLatestStore(
  currentTagIds: string[],
  input: Pick<CliMeetingUpdatePayload, 'tags' | 'addTags' | 'removeTags' | 'createMissingTags'>,
): ResolvedTagCommit {
  const createMissing = (validateOptionalBoolean(input.createMissingTags, 'createMissingTags')) ?? true
  const tagRevBeforeCommit = getTagRevision()
  const existingTags = loadTagsStrict()
  const byId = new Map(existingTags.map(tag => [tag.id, tag]))
  const byLowerName = new Map(existingTags.map(tag => [tag.name.trim().toLowerCase(), tag]))

  const createdTags: Tag[] = []
  const createdByLower = new Map<string, Tag>()
  const matchedNameById = new Map<string, string>()

  const resolveOrCreate = (rawValue: string): string => {
    const trimmed = rawValue.trim()
    if (!trimmed) {
      throw new CliWriteError('INVALID_ARGUMENT', '标签名或 ID 不能为空')
    }
    const existingById = byId.get(trimmed)
    if (existingById) {
      matchedNameById.set(existingById.id, existingById.name)
      return existingById.id
    }
    const lower = trimmed.toLowerCase()
    const existingByName = byLowerName.get(lower)
    if (existingByName) return existingByName.id
    if (!createMissing) {
      throw new CliWriteError('TAG_NOT_FOUND', `找不到标签：${trimmed}`)
    }
    if (trimmed.length > MAX_TAG_NAME_LENGTH) {
      throw new CliWriteError('INVALID_ARGUMENT', `标签名不能超过 ${MAX_TAG_NAME_LENGTH} 个字符：${trimmed}`)
    }
    const alreadyPrepared = createdByLower.get(lower)
    if (alreadyPrepared) return alreadyPrepared.id
    const color = VALID_TAG_COLORS[(existingTags.length + createdTags.length) % VALID_TAG_COLORS.length]
    const newTag: Tag = { id: generateId(), name: trimmed, color }
    createdTags.push(newTag)
    createdByLower.set(lower, newTag)
    return newTag.id
  }

  let finalTagIds: string[]
  const addedTagIds: string[] = []
  const removedTagIds: string[] = []
  let mode: 'replace' | 'incremental'

  if (input.tags !== undefined) {
    mode = 'replace'
    const next: string[] = []
    const seen = new Set<string>()
    for (const item of input.tags) {
      const resolved = resolveOrCreate(item)
      if (!seen.has(resolved)) {
        seen.add(resolved)
        next.push(resolved)
      }
    }
    finalTagIds = next
  } else {
    mode = 'incremental'
    const nextSet = new Set(currentTagIds)
    if (input.addTags !== undefined) {
      for (const item of input.addTags) {
        const resolved = resolveOrCreate(item)
        nextSet.add(resolved)
        addedTagIds.push(resolved)
      }
    }
    if (input.removeTags !== undefined) {
      const addedSet = new Set(addedTagIds)
      for (const item of input.removeTags) {
        const trimmed = item.trim()
        const matched = byId.get(trimmed) || byLowerName.get(trimmed.toLowerCase()) || createdByLower.get(trimmed.toLowerCase())
        if (matched) {
          if (addedSet.has(matched.id)) {
            throw new CliWriteError('INVALID_ARGUMENT', `addTags 与 removeTags 不能同时指定同一个标签：${trimmed}`)
          }
          nextSet.delete(matched.id)
          removedTagIds.push(matched.id)
        } else if (!createMissing) {
          throw new CliWriteError('TAG_NOT_FOUND', `找不到要移除的标签：${trimmed}`)
        }
      }
    }
    finalTagIds = Array.from(nextSet)
  }

  return {
    mode,
    finalTagIds,
    addedTagIds,
    removedTagIds,
    createdTags,
    matchedNameById,
    tagRevBeforeCommit,
    ...(createdTags.length > 0 ? { nextTags: [...existingTags, ...createdTags], previousTags: existingTags } : {}),
  }
}

function mergeIncrementalTagsOnLatest(latestTagIds: string[], resolved: ResolvedTagCommit): string[] {
  if (resolved.mode === 'replace') return resolved.finalTagIds
  const merged = new Set(latestTagIds)
  for (const id of resolved.addedTagIds) merged.add(id)
  for (const id of resolved.removedTagIds) merged.delete(id)
  return Array.from(merged)
}

function reconcileTagsAndSessionTagIds(
  latestSession: TranscriptSession,
  input: Pick<CliMeetingUpdatePayload, 'tags' | 'addTags' | 'removeTags' | 'createMissingTags'>,
  currentResolved: ResolvedTagCommit,
  tagsChanged: boolean,
  hasCommittedTags: boolean,
): {
  tagIds: string[]
  createdTags: Tag[]
  nextResolved: ResolvedTagCommit
  nextTags?: Tag[]
  finalTags?: Tag[]
} {
  if (!tagsChanged) {
    // R5-F01: Reuse the latest reconciled ResolvedTagCommit (not Round 0) so remapped IDs survive multi-round convergence.
    const mergedTagIds = mergeIncrementalTagsOnLatest(latestSession.tagIds || [], currentResolved)
    return {
      tagIds: mergedTagIds,
      createdTags: currentResolved.createdTags,
      nextResolved: { ...currentResolved, finalTagIds: mergedTagIds },
      ...(hasCommittedTags ? { finalTags: currentResolved.nextTags } : {}),
    }
  }

  // R4-F03 & R5-F01 & R5-F07: Re-resolve tag references against desktop's latest catalog so concurrent
  // duplicate creations remap session tagIds cleanly, concurrent deletions enforce strict TAG_NOT_FOUND
  // or auto-recreate without dangling tagIds, and subsequent convergence rounds carry forward the new mapping.
  const createMissing = (validateOptionalBoolean(input.createMissingTags, 'createMissingTags')) ?? true
  const desktopTags = useTagStore.getState().tags
  const byId = new Map(desktopTags.map(tag => [tag.id, tag]))
  const byLowerName = new Map(desktopTags.map(tag => [tag.name.trim().toLowerCase(), tag]))
  const initialCreatedByLower = new Map(
    currentResolved.createdTags.map(tag => [tag.name.trim().toLowerCase(), tag]),
  )

  const effectiveCreated: Tag[] = []
  const effectiveCreatedByLower = new Map<string, Tag>()
  const matchedNameById = new Map(currentResolved.matchedNameById)

  const resolveAgain = (rawValue: string): string => {
    const trimmed = rawValue.trim()
    const existingById = byId.get(trimmed)
    if (existingById) {
      matchedNameById.set(existingById.id, existingById.name)
      return existingById.id
    }
    const resolvedName = currentResolved.matchedNameById.get(trimmed) ?? trimmed
    const lower = resolvedName.toLowerCase()
    const existingByName = byLowerName.get(lower)
    if (existingByName) return existingByName.id
    if (!createMissing) {
      throw new CliWriteError('TAG_NOT_FOUND', `标签在写入期间已被删除或不存在：${trimmed}`)
    }
    const alreadyCreated = effectiveCreatedByLower.get(lower)
    if (alreadyCreated) return alreadyCreated.id
    const prevCreated = initialCreatedByLower.get(lower)
    const nextTag: Tag = prevCreated ?? {
      id: generateId(),
      name: resolvedName,
      color: VALID_TAG_COLORS[(desktopTags.length + effectiveCreated.length) % VALID_TAG_COLORS.length],
    }
    effectiveCreated.push(nextTag)
    effectiveCreatedByLower.set(lower, nextTag)
    return nextTag.id
  }

  let tagIds: string[]
  const addedTagIds: string[] = []
  const removedTagIds: string[] = []
  const mode: 'replace' | 'incremental' = input.tags !== undefined ? 'replace' : 'incremental'

  if (input.tags !== undefined) {
    const next: string[] = []
    const seen = new Set<string>()
    for (const item of input.tags) {
      const id = resolveAgain(item)
      if (!seen.has(id)) {
        seen.add(id)
        next.push(id)
      }
    }
    tagIds = next
  } else {
    const reconciledCatalogIds = new Set(desktopTags.map(tag => tag.id))
    const nextSet = new Set((latestSession.tagIds || []).filter(id => reconciledCatalogIds.has(id)))
    if (input.addTags !== undefined) {
      for (const item of input.addTags) {
        const id = resolveAgain(item)
        nextSet.add(id)
        addedTagIds.push(id)
      }
    }
    if (input.removeTags !== undefined) {
      const addedSet = new Set(addedTagIds)
      for (const item of input.removeTags) {
        const trimmed = item.trim()
        const matched = byId.get(trimmed) || byLowerName.get(trimmed.toLowerCase()) || effectiveCreatedByLower.get(trimmed.toLowerCase())
        if (matched) {
          if (addedSet.has(matched.id)) {
            throw new CliWriteError('INVALID_ARGUMENT', `addTags 与 removeTags 不能同时指定同一个标签：${trimmed}`)
          }
          nextSet.delete(matched.id)
          removedTagIds.push(matched.id)
        } else if (!createMissing) {
          throw new CliWriteError('TAG_NOT_FOUND', `找不到要移除的标签：${trimmed}`)
        }
      }
    }
    tagIds = Array.from(nextSet)
  }

  const reconciledTags = [...desktopTags, ...effectiveCreated]
  const needsCatalogPersist = hasCommittedTags || effectiveCreated.length > 0
  const nextResolved: ResolvedTagCommit = {
    mode,
    finalTagIds: tagIds,
    addedTagIds,
    removedTagIds,
    createdTags: effectiveCreated,
    matchedNameById,
    tagRevBeforeCommit: currentResolved.tagRevBeforeCommit,
    nextTags: reconciledTags,
    previousTags: currentResolved.previousTags,
  }
  return {
    tagIds,
    createdTags: effectiveCreated,
    nextResolved,
    ...(needsCatalogPersist ? { nextTags: reconciledTags, finalTags: reconciledTags } : { finalTags: reconciledTags }),
  }
}

function assertTargetTopicStillExists(topicId?: string): void {
  if (!topicId) return
  const topics = loadTopicsStrict()
  if (!topics.some(topic => topic.id === topicId)) {
    throw new CliWriteError('TOPIC_NOT_FOUND', `目标主题在写入期间已被删除：${topicId}`)
  }
}

function resolveTopicUpdate(raw: string | null | undefined): { hasUpdate: boolean; topicId: string | undefined } {
  if (raw === undefined) return { hasUpdate: false, topicId: undefined }
  if (raw === null) return { hasUpdate: true, topicId: undefined }
  if (typeof raw !== 'string') {
    throw new CliWriteError('INVALID_ARGUMENT', 'topic 必须是字符串或 null')
  }
  const trimmed = raw.trim()
  if (!trimmed) return { hasUpdate: true, topicId: undefined }
  const topics = loadTopicsStrict()
  const byId = topics.find(topic => topic.id === trimmed)
  if (byId) return { hasUpdate: true, topicId: byId.id }
  const lower = trimmed.toLowerCase()
  const byName = topics.find(topic => topic.name.trim().toLowerCase() === lower)
  if (byName) return { hasUpdate: true, topicId: byName.id }
  throw new CliWriteError('TOPIC_NOT_FOUND', `找不到主题：${trimmed}`)
}

interface BuiltPostProcess {
  postProcess: TranscriptPostProcess
  merge: boolean
  refreshesStamp: boolean
  explicitPatch: Partial<TranscriptPostProcess>
}

function buildNextPostProcess(
  session: TranscriptSession,
  payload: Omit<CliSummarySetPayload, 'ifMatchFingerprint'>,
  stamp: { fingerprint: string; preference: NonNullable<AiPostProcessConfig['preferCorrectedText']> },
): BuiltPostProcess {
  const merge = validateOptionalBoolean(payload.merge, 'merge') ?? false
  const patch: Partial<TranscriptPostProcess> = {}
  let hasContentField = false
  let hasAnalyticalFieldProvided = false

  if (payload.summary !== undefined) {
    hasAnalyticalFieldProvided = true
    if (typeof payload.summary !== 'string') {
      throw new CliWriteError('INVALID_ARGUMENT', 'summary 必须是字符串')
    }
    const trimmed = payload.summary.trim()
    if (trimmed.length > MAX_SUMMARY_LENGTH) {
      throw new CliWriteError('INVALID_ARGUMENT', `summary 不能超过 ${MAX_SUMMARY_LENGTH} 个字符`)
    }
    patch.summary = trimmed || undefined
    if (trimmed) hasContentField = true
  }

  if (payload.actionItems !== undefined) {
    hasAnalyticalFieldProvided = true
    const items = validateStringList(payload.actionItems, 'actionItems', MAX_ACTION_ITEMS_COUNT)
    patch.actionItems = items.length > 0 ? items : undefined
    if (items.length > 0) hasContentField = true
  }

  if (payload.completedActionItems !== undefined) {
    const completed = validateStringList(payload.completedActionItems, 'completedActionItems', MAX_ACTION_ITEMS_COUNT)
    patch.completedActionItems = completed.length > 0 ? completed : undefined
  }

  if (payload.keywords !== undefined) {
    hasAnalyticalFieldProvided = true
    const keywords = validateStringList(payload.keywords, 'keywords', MAX_KEYWORDS_COUNT, 100)
    patch.keywords = keywords.length > 0 ? keywords : undefined
    if (keywords.length > 0) hasContentField = true
  }

  if (payload.chapters !== undefined) {
    hasAnalyticalFieldProvided = true
    const chapters = validateChapters(payload.chapters)
    patch.chapters = chapters.length > 0 ? chapters : undefined
    if (chapters.length > 0) hasContentField = true
  }

  if (payload.titleSuggestion !== undefined) {
    hasAnalyticalFieldProvided = true
    if (typeof payload.titleSuggestion !== 'string') {
      throw new CliWriteError('INVALID_ARGUMENT', 'titleSuggestion 必须是字符串')
    }
    const trimmed = payload.titleSuggestion.trim()
    if (trimmed.length > MAX_TITLE_LENGTH) {
      throw new CliWriteError('INVALID_ARGUMENT', `titleSuggestion 不能超过 ${MAX_TITLE_LENGTH} 个字符`)
    }
    patch.titleSuggestion = trimmed || undefined
    if (trimmed) hasContentField = true
  }

  if (payload.tagSuggestions !== undefined) {
    hasAnalyticalFieldProvided = true
    const tags = validateStringList(payload.tagSuggestions, 'tagSuggestions', MAX_TAG_SUGGESTIONS_COUNT, MAX_TAG_NAME_LENGTH)
    patch.tagSuggestions = tags.length > 0 ? tags : undefined
    if (tags.length > 0) hasContentField = true
  }

  if (payload.imageIds !== undefined) {
    hasAnalyticalFieldProvided = true
  }

  if (payload.model !== undefined) {
    if (typeof payload.model !== 'string' || payload.model.trim().length > 120) {
      throw new CliWriteError('INVALID_ARGUMENT', 'model 必须是不超过 120 字符的字符串')
    }
  }

  const providedAny = Object.keys(patch).length > 0
    || payload.imageIds !== undefined
    || payload.model !== undefined

  if (!merge && !hasContentField) {
    throw new CliWriteError('INVALID_ARGUMENT', '至少需要提供 summary、actionItems、keywords、chapters、titleSuggestion 或 tagSuggestions 中的一项有效内容')
  }
  if (merge && !providedAny) {
    throw new CliWriteError('INVALID_ARGUMENT', 'merge 模式下至少需要提供一个待更新字段')
  }

  const base: TranscriptPostProcess = merge
    ? mergeSessionPostProcess(session.postProcess, patch)
    : { ...patch }

  if (base.completedActionItems?.length) {
    const actionSet = new Set(base.actionItems || [])
    const invalidCompleted = base.completedActionItems.filter(item => !actionSet.has(item))
    if (invalidCompleted.length > 0) {
      throw new CliWriteError('INVALID_ARGUMENT', `completedActionItems 包含不在 actionItems 中的项：${invalidCompleted[0]}`)
    }
  }

  const textsToScan: Array<string | undefined> = [
    base.summary,
    ...(base.actionItems || []),
    ...(base.chapters?.map(ch => ch.summary) || []),
  ]
  const imageIds = validateAndCollectImageIds(
    session,
    payload.imageIds !== undefined ? payload.imageIds : (merge ? session.postProcess?.imageIds : undefined),
    textsToScan,
  )

  // R5-F06: Auxiliary-only --merge (e.g. toggling completedActionItems or updating model without touching
  // analytical content) must NOT overwrite an existing summary's inputFingerprint/generatedAt and hide staleness.
  const refreshesStamp = !merge || hasAnalyticalFieldProvided || !session.postProcess
  const now = Date.now()
  const resolvedModel = payload.model?.trim() || (merge ? session.postProcess?.model : undefined) || 'cli-agent'
  const postProcess: TranscriptPostProcess = refreshesStamp
    ? {
        ...base,
        ...(imageIds !== undefined ? { imageIds } : {}),
        inputFingerprint: stamp.fingerprint,
        inputPreference: stamp.preference,
        model: resolvedModel,
        generatedAt: now,
        status: 'success',
        error: undefined,
      }
    : {
        ...base,
        ...(imageIds !== undefined ? { imageIds } : {}),
        model: resolvedModel,
      }
  const explicitPatch: Partial<TranscriptPostProcess> = refreshesStamp
    ? {
        ...patch,
        ...(imageIds !== undefined ? { imageIds } : {}),
        inputFingerprint: postProcess.inputFingerprint,
        inputPreference: postProcess.inputPreference,
        model: postProcess.model,
        generatedAt: postProcess.generatedAt,
        status: 'success',
        error: undefined,
      }
    : {
        ...patch,
        ...(payload.model !== undefined ? { model: resolvedModel } : {}),
      }
  return { postProcess, merge, refreshesStamp, explicitPatch }
}

function mergePostProcessOnLatest(
  latestPostProcess: TranscriptPostProcess | undefined,
  built: BuiltPostProcess,
): TranscriptPostProcess {
  if (!built.merge) return built.postProcess
  // R3-F01: Preserve fields modified concurrently on desktop (e.g. completedActionItems) during --merge.
  const merged = mergeSessionPostProcess(latestPostProcess, built.explicitPatch)
  if (merged.completedActionItems?.length && merged.actionItems) {
    const valid = new Set(merged.actionItems)
    merged.completedActionItems = merged.completedActionItems.filter(item => valid.has(item))
  }
  return merged
}

async function buildNextMindMap(
  session: TranscriptSession,
  payload: Omit<CliMindMapSetPayload, 'ifMatchFingerprint' | 'force'>,
  stamp: { fingerprint: string; preference: NonNullable<AiPostProcessConfig['preferCorrectedText']> },
): Promise<TranscriptMindMap> {
  if (typeof payload.markdown !== 'string') {
    throw new CliWriteError('INVALID_MINDMAP', 'markdown 必须是字符串')
  }
  const markdown = payload.markdown.trim()
  if (!markdown) {
    throw new CliWriteError('INVALID_MINDMAP', '思维导图 markdown 不能为空')
  }
  if (markdown.length > MAX_MINDMAP_MARKDOWN_LENGTH) {
    throw new CliWriteError('INVALID_MINDMAP', `思维导图 markdown 不能超过 ${MAX_MINDMAP_MARKDOWN_LENGTH} 个字符`)
  }
  let parsedMindMap: { imageLinkIds: string[] }
  try {
    parsedMindMap = await validateMarkmapMarkdown(markdown)
  } catch (error) {
    throw new CliWriteError('INVALID_MINDMAP', error instanceof Error ? error.message : '思维导图 Markdown 格式无效')
  }

  let title: string | undefined
  if (payload.title !== undefined) {
    if (typeof payload.title !== 'string') {
      throw new CliWriteError('INVALID_ARGUMENT', 'mindMap.title 必须是字符串')
    }
    const trimmed = payload.title.trim()
    if (trimmed.length > MAX_TITLE_LENGTH) {
      throw new CliWriteError('INVALID_ARGUMENT', `mindMap.title 不能超过 ${MAX_TITLE_LENGTH} 个字符`)
    }
    title = trimmed || undefined
  } else {
    title = session.mindMap?.title || session.title
  }

  if (payload.model !== undefined) {
    if (typeof payload.model !== 'string' || payload.model.trim().length > 120) {
      throw new CliWriteError('INVALID_ARGUMENT', 'mindMap.model 必须是不超过 120 字符的字符串')
    }
  }

  // R4-F07: Validate image links using Markmap's own transformed HTML output.
  const imageIds = validateAndCollectImageIds(session, payload.imageIds, [], parsedMindMap.imageLinkIds)
  const now = Date.now()
  return {
    markdown,
    title,
    ...(imageIds !== undefined ? { imageIds } : {}),
    inputFingerprint: stamp.fingerprint,
    inputPreference: stamp.preference,
    model: payload.model?.trim() || 'cli-agent',
    generatedAt: now,
    updatedAt: now,
    status: 'success',
    error: undefined,
  }
}

function checkMindMapDraftConflict(session: TranscriptSession, force: boolean): string | undefined {
  const draft = useUIStore.getState().mindMapDrafts[session.id]
  if (draft === undefined) return undefined
  const persisted = session.mindMap?.markdown ?? ''
  if (draft.trim() === persisted.trim()) {
    return draft
  }
  if (!force) {
    throw new CliWriteError('DRAFT_CONFLICT', '桌面端导图编辑器存在未保存的草稿，请先保存或传入 --force 覆盖')
  }
  return draft
}

function clearMindMapDraftIfUnchanged(sessionId: string, expectedDraft?: string): void {
  if (expectedDraft === undefined) return
  useUIStore.setState(state => {
    if (state.mindMapDrafts[sessionId] !== expectedDraft) return state
    const mindMapDrafts = { ...state.mindMapDrafts }
    delete mindMapDrafts[sessionId]
    return { mindMapDrafts }
  })
}

function syncStoresAfterCommit(
  sessionId: string,
  updates: Partial<TranscriptSession>,
  finalTags?: Tag[],
): void {
  if (finalTags !== undefined) {
    useTagStore.setState({ tags: finalTags })
  }
  const latestSessions = sessionRepository.getLatestCachedSessions()
  const storeState = useSessionStore.getState()
  const nextRecoverySession = storeState.recoverySession?.id === sessionId
    ? { ...storeState.recoverySession, ...updates }
    : storeState.recoverySession
  const nextCurrentPostProcess = storeState.currentSessionId === sessionId
    && Object.prototype.hasOwnProperty.call(updates, 'postProcess')
    ? updates.postProcess
    : storeState.currentPostProcess
  useSessionStore.setState({
    sessions: latestSessions,
    recoverySession: nextRecoverySession,
    currentPostProcess: nextCurrentPostProcess,
  })
}

function wrapPersistError(error: unknown): never {
  if (error instanceof CliWriteError) throw error
  if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'CONFLICT') {
    throw new CliWriteError('CONFLICT', error instanceof Error ? error.message : '并发写入冲突，请稍后重试')
  }
  const message = error instanceof Error ? error.message : String(error ?? '未知错误')
  if (/正在恢复备份|资料库/.test(message)) {
    throw new CliWriteError('LIBRARY_UNAVAILABLE', message)
  }
  if (/会话不存在/.test(message)) {
    throw new CliWriteError('SESSION_NOT_FOUND', message)
  }
  throw new CliWriteError('SESSION_PERSIST_FAILED', `持久化失败：${message}`)
}

async function handleCreateTag(payload: CliCreateTagPayload): Promise<{ tag: Tag; created: boolean }> {
  assertNotRestoringBackup()
  assertAllowedKeys(payload, ALLOWED_CREATE_TAG_KEYS, 'create-tag')
  if (typeof payload.name !== 'string') {
    throw new CliWriteError('INVALID_ARGUMENT', '标签名必须是字符串')
  }
  const name = payload.name.trim()
  if (!name) {
    throw new CliWriteError('INVALID_ARGUMENT', '标签名不能为空')
  }
  if (name.length > MAX_TAG_NAME_LENGTH) {
    throw new CliWriteError('INVALID_ARGUMENT', `标签名不能超过 ${MAX_TAG_NAME_LENGTH} 个字符`)
  }
  const color = payload.color?.trim() || 'blue'
  if (!(VALID_TAG_COLORS as readonly string[]).includes(color)) {
    throw new CliWriteError('INVALID_ARGUMENT', `标签颜色仅支持：${VALID_TAG_COLORS.join(', ')}`)
  }

  return sessionRepository.trackExternalWrite(() => withTagWriteLock(async () => {
    assertNotRestoringBackup()
    const tagRevBefore = getTagRevision()
    const existingTags = loadTagsStrict()
    const existing = existingTags.find(tag => tag.name.trim().toLowerCase() === name.toLowerCase())
    if (existing) {
      return { tag: existing, created: false }
    }
    const created: Tag = { id: generateId(), name, color }
    let nextTags = [...existingTags, created]
    let effectiveTag: Tag = created
    let wasCreated = true
    try {
      await saveTagsDurable(nextTags, existingTags)
    } catch (error) {
      wrapPersistError(error)
    }
    // Converge if desktop modified tags while saveTagsDurable was in flight.
    let expectedRev = tagRevBefore + 1
    let rounds = 0
    while (getTagRevision() !== expectedRev && rounds < 6) {
      const desktopLatest = useTagStore.getState().tags
      const revBeforeRound = getTagRevision()
      const dup = desktopLatest.find(tag => tag.name.trim().toLowerCase() === name.toLowerCase())
      if (dup) {
        effectiveTag = dup
        wasCreated = false
        nextTags = [...desktopLatest]
      } else {
        effectiveTag = created
        wasCreated = true
        nextTags = [...desktopLatest, created]
      }
      try {
        await saveTagsDurable(nextTags)
      } catch (error) {
        wrapPersistError(error)
      }
      expectedRev = revBeforeRound + 1
      rounds++
    }
    if (getTagRevision() !== expectedRev) {
      throw new CliWriteError('CONFLICT', '标签正在被持续并发修改，请稍后重试')
    }
    useTagStore.setState({ tags: nextTags })
    return { tag: effectiveTag, created: wasCreated }
  }))
}

async function handleCreateTopic(payload: CliCreateTopicPayload): Promise<{ topic: Topic; created: boolean }> {
  assertNotRestoringBackup()
  assertAllowedKeys(payload, ALLOWED_CREATE_TOPIC_KEYS, 'create-topic')
  if (typeof payload.name !== 'string') {
    throw new CliWriteError('INVALID_ARGUMENT', '主题名必须是字符串')
  }
  const name = payload.name.trim()
  if (!name) {
    throw new CliWriteError('INVALID_ARGUMENT', '主题名不能为空')
  }
  if (name.length > MAX_TOPIC_NAME_LENGTH) {
    throw new CliWriteError('INVALID_ARGUMENT', `主题名不能超过 ${MAX_TOPIC_NAME_LENGTH} 个字符`)
  }
  const emoji = typeof payload.emoji === 'string' && payload.emoji.trim() ? payload.emoji.trim().slice(0, 16) : '📁'
  let description: string | undefined
  if (payload.description !== undefined) {
    if (typeof payload.description !== 'string') {
      throw new CliWriteError('INVALID_ARGUMENT', 'description 必须是字符串')
    }
    const trimmedDesc = payload.description.trim()
    if (trimmedDesc.length > MAX_TOPIC_DESCRIPTION_LENGTH) {
      throw new CliWriteError('INVALID_ARGUMENT', `主题说明不能超过 ${MAX_TOPIC_DESCRIPTION_LENGTH} 个字符`)
    }
    description = trimmedDesc || undefined
  }

  return sessionRepository.trackExternalWrite(async () => {
    assertNotRestoringBackup()
    const existingTopics = loadTopicsStrict()
    const existing = existingTopics.find(topic => topic.name.trim().toLowerCase() === name.toLowerCase())
    if (existing) {
      return { topic: existing, created: false }
    }
    const now = Date.now()
    const created: Topic = { id: generateId(), name, emoji, description, createdAt: now, updatedAt: now }
    const nextTopics = [...existingTopics, created]
    try {
      saveTopics(nextTopics)
    } catch (error) {
      wrapPersistError(error)
    }
    useTopicStore.setState({ topics: nextTopics })
    return { topic: created, created: true }
  })
}

async function handleUpdateMeeting(
  sessionId: string,
  payload: CliMeetingUpdatePayload,
): Promise<{ session: TranscriptSession; createdTags: Tag[] }> {
  assertNotRestoringBackup()
  assertAllowedKeys(payload, ALLOWED_UPDATE_KEYS, 'update')
  const hasTagOp = validateTagInputShape(payload)
  const run = async () => {
    try {
      let resolvedTagRef: ResolvedTagCommit | undefined
      let effectiveCreatedTags: Tag[] = []
      const { updated, finalTags } = await sessionRepository.mutateDurableAsync(sessionId, async (current) => {
        assertNotRestoringBackup()
        const patch: Partial<TranscriptSession> = {}
        if (payload.title !== undefined) {
          patch.title = validateTitle(payload.title)
        }
        const topicRes = resolveTopicUpdate(payload.topic)
        const targetTopicId = topicRes.hasUpdate ? topicRes.topicId : undefined
        if (topicRes.hasUpdate) {
          patch.topicId = topicRes.topicId
        }
        if (Object.keys(patch).length === 0 && !hasTagOp) {
          throw new CliWriteError('INVALID_ARGUMENT', '至少需要提供 title、topic、tags、addTags 或 removeTags 中的一项')
        }
        return {
          patch,
          getTagRevision: hasTagOp ? getTagRevision : undefined,
          getTopicRevision: targetTopicId ? getTopicRevision : undefined,
          getCurrentDesktopTags: hasTagOp ? () => useTagStore.getState().tags : undefined,
          restoreTagsOnSessionDeleted: hasTagOp ? (tags) => saveTagsDurable(tags) : undefined,
          bumpTagRevision: hasTagOp ? () => { bumpTagRevision() } : undefined,
          validateBeforeCommit: targetTopicId ? () => assertTargetTopicStillExists(targetTopicId) : undefined,
          resolveTags: hasTagOp
            ? () => {
                const resolved = resolveTagUpdateFromLatestStore(current.tagIds || [], payload)
                resolvedTagRef = resolved
                effectiveCreatedTags = resolved.createdTags
                return {
                  nextTags: resolved.nextTags,
                  previousTags: resolved.previousTags,
                  patchTagIds: resolved.finalTagIds,
                  tagRevBeforeCommit: resolved.tagRevBeforeCommit,
                }
              }
            : undefined,
          reconcileAfterPersist: ({ latestSession, finalPatch, tagsChanged, topicsChanged, hasCommittedTags }) => {
            if (targetTopicId && (topicsChanged || topicRes.hasUpdate)) {
              assertTargetTopicStillExists(targetTopicId)
            }
            if (!resolvedTagRef) {
              return { patch: finalPatch }
            }
            const rec = reconcileTagsAndSessionTagIds(
              latestSession,
              payload,
              resolvedTagRef,
              tagsChanged,
              hasCommittedTags,
            )
            // R5-F01: Carry forward updated tag mapping so subsequent convergence rounds never revert to stale IDs.
            resolvedTagRef = rec.nextResolved
            effectiveCreatedTags = rec.createdTags
            return {
              patch: { ...finalPatch, tagIds: rec.tagIds },
              nextTags: rec.nextTags,
              finalTags: rec.finalTags,
            }
          },
        }
      })
      const syncPatch: Partial<TranscriptSession> = { updatedAt: updated.updatedAt }
      if (payload.title !== undefined) syncPatch.title = updated.title
      if (payload.topic !== undefined) syncPatch.topicId = updated.topicId
      if (hasTagOp) syncPatch.tagIds = updated.tagIds
      syncStoresAfterCommit(sessionId, syncPatch, finalTags)
      return { session: updated, createdTags: effectiveCreatedTags }
    } catch (error) {
      wrapPersistError(error)
    }
  }
  return sessionRepository.trackExternalWrite(() => (hasTagOp ? withTagWriteLock(run) : run()))
}

async function handleSetSummary(
  sessionId: string,
  payload: CliSummarySetPayload,
): Promise<{ session: TranscriptSession; postProcess: TranscriptPostProcess }> {
  assertNotRestoringBackup()
  assertAllowedKeys(payload, ALLOWED_SUMMARY_KEYS, 'summary')
  validateOptionalBoolean(payload.merge, 'merge')
  const normalizedExpectedFp = validateOptionalFingerprintArg(payload.ifMatchFingerprint)
  return sessionRepository.trackExternalWrite(async () => {
    try {
      const { updated } = await sessionRepository.mutateDurableAsync<{
        built: BuiltPostProcess
      }>(sessionId, async (current) => {
        assertNotRestoringBackup()
        const stamp = await assertFingerprintMatch(current, normalizedExpectedFp)
        const preparedInputKey = aiInputKey(current, stamp.preference)
        const built = buildNextPostProcess(current, payload, stamp)
        return {
          patch: { postProcess: built.postProcess },
          reconcileAfterPersist: async ({ latestSession, finalPatch }) => {
            // R5-F03: Re-check AI input material & optimistic lock if session changed during persistence.
            const latestKey = aiInputKey(latestSession, getPreference())
            if (latestKey !== preparedInputKey) {
              const freshStamp = await assertFingerprintMatch(latestSession, normalizedExpectedFp)
              const rebuilt = buildNextPostProcess(latestSession, payload, freshStamp)
              return { patch: { ...finalPatch, postProcess: rebuilt.postProcess } }
            }
            return {
              patch: {
                ...finalPatch,
                postProcess: mergePostProcessOnLatest(latestSession.postProcess, built),
              },
            }
          },
          result: { built },
        }
      })
      invalidateSessionPostProcessGeneration(sessionId)
      const committedPostProcess = updated.postProcess!
      syncStoresAfterCommit(sessionId, { postProcess: committedPostProcess, updatedAt: updated.updatedAt })
      return { session: updated, postProcess: committedPostProcess }
    } catch (error) {
      wrapPersistError(error)
    }
  })
}

async function handleClearSummary(
  sessionId: string,
  payload?: CliClearOptions,
): Promise<{ session: TranscriptSession; currentInputFingerprint: string }> {
  assertNotRestoringBackup()
  const normalizedExpectedFp = validateOptionalFingerprintArg(payload?.ifMatchFingerprint)
  return sessionRepository.trackExternalWrite(async () => {
    try {
      let currentFingerprintRef = ''
      const { updated } = await sessionRepository.mutateDurableAsync(sessionId, async (current) => {
        assertNotRestoringBackup()
        const stamp = await assertFingerprintMatch(current, normalizedExpectedFp)
        const preparedInputKey = aiInputKey(current, stamp.preference)
        currentFingerprintRef = stamp.fingerprint
        return {
          patch: { postProcess: undefined },
          reconcileAfterPersist: async ({ latestSession, finalPatch }) => {
            const latestKey = aiInputKey(latestSession, getPreference())
            if (latestKey !== preparedInputKey) {
              const freshStamp = await assertFingerprintMatch(latestSession, normalizedExpectedFp)
              currentFingerprintRef = freshStamp.fingerprint
            }
            return { patch: finalPatch }
          },
        }
      })
      invalidateSessionPostProcessGeneration(sessionId)
      syncStoresAfterCommit(sessionId, { postProcess: undefined, updatedAt: updated.updatedAt })
      return { session: updated, currentInputFingerprint: currentFingerprintRef }
    } catch (error) {
      wrapPersistError(error)
    }
  })
}

async function handleSetMindMap(
  sessionId: string,
  payload: CliMindMapSetPayload,
): Promise<{ session: TranscriptSession; mindMap: TranscriptMindMap }> {
  assertNotRestoringBackup()
  assertAllowedKeys(payload, ALLOWED_MINDMAP_KEYS, 'mindmap')
  const force = validateOptionalBoolean(payload.force, 'force') ?? false
  const normalizedExpectedFp = validateOptionalFingerprintArg(payload.ifMatchFingerprint)
  return sessionRepository.trackExternalWrite(async () => {
    try {
      const { updated, result } = await sessionRepository.mutateDurableAsync<{
        mindMap: TranscriptMindMap
        draftSnapshot?: string
      }>(sessionId, async (current) => {
        assertNotRestoringBackup()
        const draftSnapshot = checkMindMapDraftConflict(current, force)
        const stamp = await assertFingerprintMatch(current, normalizedExpectedFp)
        const preparedInputKey = aiInputKey(current, stamp.preference)
        const mindMap = await buildNextMindMap(current, payload, stamp)
        return {
          patch: { mindMap },
          reconcileAfterPersist: async ({ latestSession, finalPatch }) => {
            const latestKey = aiInputKey(latestSession, getPreference())
            if (latestKey !== preparedInputKey) {
              const freshStamp = await assertFingerprintMatch(latestSession, normalizedExpectedFp)
              const rebuiltMindMap = await buildNextMindMap(latestSession, payload, freshStamp)
              return { patch: { ...finalPatch, mindMap: rebuiltMindMap } }
            }
            return { patch: finalPatch }
          },
          result: { mindMap, draftSnapshot },
        }
      })
      invalidateSessionMindMapGeneration(sessionId)
      const committedMindMap = updated.mindMap ?? result.mindMap
      syncStoresAfterCommit(sessionId, { mindMap: committedMindMap, updatedAt: updated.updatedAt })
      clearMindMapDraftIfUnchanged(sessionId, result.draftSnapshot)
      return { session: updated, mindMap: committedMindMap }
    } catch (error) {
      wrapPersistError(error)
    }
  })
}

async function handleClearMindMap(
  sessionId: string,
  payload?: CliClearOptions,
): Promise<{ session: TranscriptSession; currentInputFingerprint: string }> {
  assertNotRestoringBackup()
  const force = validateOptionalBoolean(payload?.force, 'force') ?? false
  const normalizedExpectedFp = validateOptionalFingerprintArg(payload?.ifMatchFingerprint)
  return sessionRepository.trackExternalWrite(async () => {
    try {
      let currentFingerprintRef = ''
      const { updated, result } = await sessionRepository.mutateDurableAsync<{
        draftSnapshot?: string
      }>(sessionId, async (current) => {
        assertNotRestoringBackup()
        const draftSnapshot = checkMindMapDraftConflict(current, force)
        const stamp = await assertFingerprintMatch(current, normalizedExpectedFp)
        const preparedInputKey = aiInputKey(current, stamp.preference)
        currentFingerprintRef = stamp.fingerprint
        return {
          patch: { mindMap: undefined },
          reconcileAfterPersist: async ({ latestSession, finalPatch }) => {
            const latestKey = aiInputKey(latestSession, getPreference())
            if (latestKey !== preparedInputKey) {
              const freshStamp = await assertFingerprintMatch(latestSession, normalizedExpectedFp)
              currentFingerprintRef = freshStamp.fingerprint
            }
            return { patch: finalPatch }
          },
          result: { draftSnapshot },
        }
      })
      invalidateSessionMindMapGeneration(sessionId)
      syncStoresAfterCommit(sessionId, { mindMap: undefined, updatedAt: updated.updatedAt })
      clearMindMapDraftIfUnchanged(sessionId, result.draftSnapshot)
      return { session: updated, currentInputFingerprint: currentFingerprintRef }
    } catch (error) {
      wrapPersistError(error)
    }
  })
}

async function handleExportMindMap(
  sessionId: string,
  format: CliMindMapExportFormat,
): Promise<CliMindMapExportResult> {
  const session = getSessionOrThrow(sessionId)
  const markdown = session.mindMap?.markdown?.trim()
  if (!markdown) {
    throw new CliWriteError('MINDMAP_NOT_FOUND', `会议 ${sessionId} 暂无思维导图`)
  }
  const { mimeType, bytes } = await renderMindMapExportBytes(markdown, format)
  return {
    sessionId,
    format,
    mimeType,
    contentBase64: bytesToBase64(bytes),
    byteLength: bytes.byteLength,
  }
}

async function handleAddImage(
  sessionId: string,
  payload: CliImageAddPayload,
): Promise<{ image: SessionImage; images: SessionImage[] }> {
  assertNotRestoringBackup()
  getSessionOrThrow(sessionId)

  const atMs = payload.atMs === undefined ? 0 : payload.atMs
  if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs < 0) {
    throw new CliWriteError('INVALID_ARGUMENT', 'atMs 必须是非负数字（毫秒）')
  }
  const caption = payload.caption === undefined ? '' : payload.caption
  if (typeof caption !== 'string') {
    throw new CliWriteError('INVALID_ARGUMENT', 'caption 必须是字符串')
  }
  if (caption.trim().length > MAX_IMAGE_CAPTION_LENGTH) {
    throw new CliWriteError('INVALID_ARGUMENT', `caption 不能超过 ${MAX_IMAGE_CAPTION_LENGTH} 个字符`)
  }

  const api = window.electronAPI
  if (!api?.cliReadImport || !api.sessionImages) {
    throw new CliWriteError('LIBRARY_UNAVAILABLE', '当前桌面版本不支持 CLI 图片导入')
  }

  return sessionRepository.trackExternalWrite(async () => {
    assertNotRestoringBackup()
    const importedFile = await api.cliReadImport!(payload.importToken)
    assertNotRestoringBackup()
    const bytes = importedFile.bytes instanceof Uint8Array
      ? importedFile.bytes
      : new Uint8Array(importedFile.bytes)

    const stored = await api.sessionImages.import(sessionId, bytes, importedFile.fileName || payload.fileName)
    const newImage: SessionImage = {
      ...stored,
      atMs: Math.round(atMs),
      caption: caption.trim(),
    }

    try {
      const { updated } = await sessionRepository.mutateDurableAsync(sessionId, async (current) => {
        assertNotRestoringBackup()
        return {
          patch: {
            images: [...(current.images || []), newImage].sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id)),
          },
          mergeAfterPersist: (latest, finalPatch) => ({
            ...finalPatch,
            images: [...(latest.images || []).filter(img => img.id !== newImage.id), newImage]
              .sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id)),
          }),
        }
      })
      useSessionStore.setState({ sessions: sessionRepository.getLatestCachedSessions() })
      return { image: newImage, images: updated.images || [newImage] }
    } catch (error) {
      const baseMessage = error instanceof Error ? error.message : String(error ?? '写入失败')
      let cleanupFailedMessage: string | undefined
      try {
        queueImageRemoval({ sessionId, assetPath: newImage.assetPath })
        await flushImageRemovals(useSessionStore.getState().sessions)
      } catch (cleanupError) {
        cleanupFailedMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError ?? '清理失败')
      }
      if (cleanupFailedMessage) {
        throw new CliWriteError(
          'SESSION_PERSIST_FAILED',
          `${baseMessage}；未保存图片素材回滚清理失败（待重试）：${cleanupFailedMessage}`,
        )
      }
      wrapPersistError(error)
    }
  })
}

async function handleUpdateImage(
  sessionId: string,
  imageId: string,
  payload: CliImageUpdatePayload,
): Promise<{ image: SessionImage; images: SessionImage[] }> {
  assertNotRestoringBackup()
  assertAllowedKeys(payload, ALLOWED_IMAGE_UPDATE_KEYS, 'images update')
  if (payload.atMs === undefined && payload.caption === undefined) {
    throw new CliWriteError('INVALID_ARGUMENT', '至少需要提供 atMs 或 caption 中的一项')
  }
  if (payload.atMs !== undefined) {
    if (typeof payload.atMs !== 'number' || !Number.isFinite(payload.atMs) || payload.atMs < 0) {
      throw new CliWriteError('INVALID_ARGUMENT', 'atMs 必须是非负数字（毫秒）')
    }
  }
  if (payload.caption !== undefined) {
    if (typeof payload.caption !== 'string') {
      throw new CliWriteError('INVALID_ARGUMENT', 'caption 必须是字符串')
    }
    if (payload.caption.trim().length > MAX_IMAGE_CAPTION_LENGTH) {
      throw new CliWriteError('INVALID_ARGUMENT', `caption 不能超过 ${MAX_IMAGE_CAPTION_LENGTH} 个字符`)
    }
  }

  return sessionRepository.trackExternalWrite(async () => {
    try {
      const { updated, result } = await sessionRepository.mutateDurableAsync<{
        image: SessionImage
      }>(sessionId, async (current) => {
        assertNotRestoringBackup()
        const target = (current.images || []).find(img => img.id === imageId)
        if (!target) {
          throw new CliWriteError('IMAGE_NOT_FOUND', `找不到图片：${imageId}`)
        }
        const nextImage: SessionImage = {
          ...target,
          atMs: payload.atMs !== undefined ? Math.round(payload.atMs) : target.atMs,
          caption: payload.caption !== undefined ? payload.caption.trim() : target.caption,
        }
        const nextImages = (current.images || [])
          .map(img => (img.id === imageId ? nextImage : img))
          .sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id))
        return {
          patch: { images: nextImages },
          mergeAfterPersist: (latest, finalPatch) => ({
            ...finalPatch,
            images: (latest.images || [])
              .map(img => (img.id === imageId ? {
                ...img,
                ...(payload.atMs !== undefined ? { atMs: Math.round(payload.atMs) } : {}),
                ...(payload.caption !== undefined ? { caption: payload.caption.trim() } : {}),
              } : img))
              .sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id)),
          }),
          result: { image: nextImage },
        }
      })
      useSessionStore.setState({ sessions: sessionRepository.getLatestCachedSessions() })
      const finalImg = updated.images?.find(img => img.id === imageId) ?? result.image
      return { image: finalImg, images: updated.images || [] }
    } catch (error) {
      wrapPersistError(error)
    }
  })
}

async function handleRemoveImage(
  sessionId: string,
  imageId: string,
): Promise<{ removedImageId: string; images: SessionImage[]; cleanupPending: boolean }> {
  assertNotRestoringBackup()
  return sessionRepository.trackExternalWrite(async () => {
    let updatedSession: TranscriptSession
    try {
      const committed = await sessionRepository.mutateDurableAsync(sessionId, async (current) => {
        assertNotRestoringBackup()
        const target = (current.images || []).find(img => img.id === imageId)
        if (!target) {
          throw new CliWriteError('IMAGE_NOT_FOUND', `找不到图片：${imageId}`)
        }
        queueImageRemoval({ sessionId, assetPath: target.assetPath })
        return {
          patch: {
            images: (current.images || []).filter(img => img.id !== imageId),
          },
          mergeAfterPersist: (latest, finalPatch) => ({
            ...finalPatch,
            images: (latest.images || []).filter(img => img.id !== imageId),
          }),
        }
      })
      updatedSession = committed.updated
    } catch (error) {
      wrapPersistError(error)
    }

    const latestSessions = sessionRepository.getLatestCachedSessions()
    useSessionStore.setState({ sessions: latestSessions })
    try {
      await flushImageRemovals(latestSessions)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? '未知错误')
      throw new CliWriteError(
        'SESSION_PERSIST_FAILED',
        `图片已从会议移除，但素材文件清理失败（已记录待重试）：${message}`,
      )
    }
    return { removedImageId: imageId, images: updatedSession.images || [], cleanupPending: false }
  })
}

async function handleApplyMeeting(
  sessionId: string,
  payload: CliMeetingApplyPayload,
): Promise<{ session: TranscriptSession; createdTags: Tag[]; appliedFields: string[]; currentInputFingerprint: string }> {
  assertNotRestoringBackup()
  assertAllowedKeys(payload, ALLOWED_APPLY_KEYS, 'apply')
  const hasTagOp = validateTagInputShape(payload)
  const mergeSummary = validateOptionalBoolean(payload.mergeSummary, 'mergeSummary') ?? false
  const force = validateOptionalBoolean(payload.force, 'force') ?? false
  validateOptionalFingerprintArg(payload.ifMatchFingerprint)

  if (payload.postProcess !== undefined && payload.postProcess !== null) {
    assertAllowedKeys(payload.postProcess, ALLOWED_APPLY_SUMMARY_KEYS, 'apply.postProcess')
  }
  if (payload.mindMap !== undefined && payload.mindMap !== null) {
    assertAllowedKeys(payload.mindMap, ALLOWED_APPLY_MINDMAP_KEYS, 'apply.mindMap')
  }

  const normalizedExpectedFp = validateOptionalFingerprintArg(payload.ifMatchFingerprint)
  const run = async () => {
    try {
      let resolvedTagRef: ResolvedTagCommit | undefined
      let effectiveCreatedTags: Tag[] = []
      let builtSummaryRef: BuiltPostProcess | undefined
      let currentFingerprintRef = ''
      const { updated, result, finalTags } = await sessionRepository.mutateDurableAsync<{
        appliedFields: string[]
        draftSnapshot?: string
      }>(sessionId, async (current) => {
        assertNotRestoringBackup()
        const patch: Partial<TranscriptSession> = {}
        const appliedFields: string[] = []

        if (payload.title !== undefined) {
          patch.title = validateTitle(payload.title)
          appliedFields.push('title')
        }

        const topicRes = resolveTopicUpdate(payload.topic)
        const targetTopicId = topicRes.hasUpdate ? topicRes.topicId : undefined
        if (topicRes.hasUpdate) {
          patch.topicId = topicRes.topicId
          appliedFields.push('topic')
        }

        if (hasTagOp) {
          appliedFields.push('tags')
        }

        let draftSnapshot: string | undefined
        if (payload.mindMap !== undefined) {
          draftSnapshot = checkMindMapDraftConflict(current, force)
        }

        const stamp = await assertFingerprintMatch(current, normalizedExpectedFp)
        const preparedInputKey = aiInputKey(current, stamp.preference)
        currentFingerprintRef = stamp.fingerprint

        if (payload.postProcess !== undefined) {
          if (payload.postProcess === null) {
            patch.postProcess = undefined
            builtSummaryRef = undefined
          } else {
            const built = buildNextPostProcess(
              current,
              { ...payload.postProcess, merge: mergeSummary },
              stamp,
            )
            patch.postProcess = built.postProcess
            builtSummaryRef = built
          }
          appliedFields.push('postProcess')
        }

        if (payload.mindMap !== undefined) {
          if (payload.mindMap === null) {
            patch.mindMap = undefined
          } else {
            const effectiveSession = patch.title ? { ...current, title: patch.title } : current
            patch.mindMap = await buildNextMindMap(
              effectiveSession,
              payload.mindMap,
              stamp,
            )
          }
          appliedFields.push('mindMap')
        }

        if (appliedFields.length === 0) {
          throw new CliWriteError('INVALID_ARGUMENT', 'apply 至少需要提供 title、topic、tags、addTags、removeTags、postProcess 或 mindMap 中的一项')
        }

        return {
          patch,
          getTagRevision: hasTagOp ? getTagRevision : undefined,
          getTopicRevision: targetTopicId ? getTopicRevision : undefined,
          getCurrentDesktopTags: hasTagOp ? () => useTagStore.getState().tags : undefined,
          restoreTagsOnSessionDeleted: hasTagOp ? (tags) => saveTagsDurable(tags) : undefined,
          bumpTagRevision: hasTagOp ? () => { bumpTagRevision() } : undefined,
          validateBeforeCommit: targetTopicId ? () => assertTargetTopicStillExists(targetTopicId) : undefined,
          resolveTags: hasTagOp
            ? () => {
                const resolved = resolveTagUpdateFromLatestStore(current.tagIds || [], payload)
                resolvedTagRef = resolved
                effectiveCreatedTags = resolved.createdTags
                return {
                  nextTags: resolved.nextTags,
                  previousTags: resolved.previousTags,
                  patchTagIds: resolved.finalTagIds,
                  tagRevBeforeCommit: resolved.tagRevBeforeCommit,
                }
              }
            : undefined,
          reconcileAfterPersist: async ({ latestSession, finalPatch, tagsChanged, topicsChanged, hasCommittedTags }) => {
            if (targetTopicId && (topicsChanged || topicRes.hasUpdate)) {
              assertTargetTopicStillExists(targetTopicId)
            }
            const merged: Partial<TranscriptSession> = { ...finalPatch }
            let nextTags: Tag[] | undefined
            let reconciledFinalTags: Tag[] | undefined
            if (resolvedTagRef) {
              const rec = reconcileTagsAndSessionTagIds(
                latestSession,
                payload,
                resolvedTagRef,
                tagsChanged,
                hasCommittedTags,
              )
              // R5-F01: Persist updated tag mapping across multi-round convergence.
              resolvedTagRef = rec.nextResolved
              effectiveCreatedTags = rec.createdTags
              merged.tagIds = rec.tagIds
              nextTags = rec.nextTags
              reconciledFinalTags = rec.finalTags
            }

            // R5-F03: Re-validate AI input materials & optimistic lock if materials changed during persistence.
            const latestKey = aiInputKey(latestSession, getPreference())
            if (latestKey !== preparedInputKey) {
              const freshStamp = await assertFingerprintMatch(latestSession, normalizedExpectedFp)
              currentFingerprintRef = freshStamp.fingerprint
              if (payload.postProcess !== undefined && payload.postProcess !== null) {
                const rebuilt = buildNextPostProcess(
                  latestSession,
                  { ...payload.postProcess, merge: mergeSummary },
                  freshStamp,
                )
                builtSummaryRef = rebuilt
                merged.postProcess = rebuilt.postProcess
              }
              if (payload.mindMap !== undefined && payload.mindMap !== null) {
                const effectiveSession = patch.title ? { ...latestSession, title: patch.title } : latestSession
                merged.mindMap = await buildNextMindMap(effectiveSession, payload.mindMap, freshStamp)
              }
            } else if (builtSummaryRef && builtSummaryRef.merge) {
              merged.postProcess = mergePostProcessOnLatest(latestSession.postProcess, builtSummaryRef)
            }

            return { patch: merged, nextTags, finalTags: reconciledFinalTags }
          },
          result: {
            appliedFields,
            draftSnapshot,
          },
        }
      })

      if (result.appliedFields.includes('postProcess')) {
        invalidateSessionPostProcessGeneration(sessionId)
      }
      if (result.appliedFields.includes('mindMap')) {
        invalidateSessionMindMapGeneration(sessionId)
      }
      // R4-F05: Build store sync patch from the post-merge committed session so currentPostProcess
      // and recoverySession receive desktop's concurrently merged fields (e.g. completedActionItems).
      const syncPatch: Partial<TranscriptSession> = { updatedAt: updated.updatedAt }
      if (result.appliedFields.includes('title')) syncPatch.title = updated.title
      if (result.appliedFields.includes('topic')) syncPatch.topicId = updated.topicId
      if (result.appliedFields.includes('tags')) syncPatch.tagIds = updated.tagIds
      if (result.appliedFields.includes('postProcess')) syncPatch.postProcess = updated.postProcess
      if (result.appliedFields.includes('mindMap')) syncPatch.mindMap = updated.mindMap

      syncStoresAfterCommit(sessionId, syncPatch, finalTags)
      clearMindMapDraftIfUnchanged(sessionId, result.draftSnapshot)
      return {
        session: updated,
        createdTags: effectiveCreatedTags,
        appliedFields: result.appliedFields,
        currentInputFingerprint: currentFingerprintRef,
      }
    } catch (error) {
      wrapPersistError(error)
    }
  }

  return sessionRepository.trackExternalWrite(() => (hasTagOp ? withTagWriteLock(run) : run()))
}

export async function executeCliSessionAction(
  action: CliSessionAction,
  formatSession: (session: TranscriptSession, currentInputFingerprint?: string) => unknown,
): Promise<unknown> {
  switch (action.type) {
    case 'create-tag':
      return handleCreateTag(action.payload)
    case 'create-topic':
      return handleCreateTopic(action.payload)
    case 'update-meeting': {
      const { session, createdTags } = await handleUpdateMeeting(action.sessionId, action.payload)
      const { fingerprint } = await computeCurrentFingerprint(session)
      return {
        session: formatSession(session, fingerprint),
        createdTags,
      }
    }
    case 'set-summary': {
      const { session, postProcess } = await handleSetSummary(action.sessionId, action.payload)
      return {
        sessionId: session.id,
        currentInputFingerprint: postProcess.inputFingerprint,
        postProcess,
      }
    }
    case 'clear-summary': {
      const { session, currentInputFingerprint } = await handleClearSummary(action.sessionId, action.payload)
      return {
        sessionId: session.id,
        currentInputFingerprint,
        cleared: true,
      }
    }
    case 'set-mindmap': {
      const { session, mindMap } = await handleSetMindMap(action.sessionId, action.payload)
      return {
        sessionId: session.id,
        currentInputFingerprint: mindMap.inputFingerprint,
        mindMap,
      }
    }
    case 'clear-mindmap': {
      const { session, currentInputFingerprint } = await handleClearMindMap(action.sessionId, action.payload)
      return {
        sessionId: session.id,
        currentInputFingerprint,
        cleared: true,
      }
    }
    case 'export-mindmap':
      return handleExportMindMap(action.sessionId, action.format)
    case 'add-image':
      return handleAddImage(action.sessionId, action.payload)
    case 'update-image':
      return handleUpdateImage(action.sessionId, action.imageId, action.payload)
    case 'remove-image':
      return handleRemoveImage(action.sessionId, action.imageId)
    case 'apply-meeting': {
      const { session, createdTags, appliedFields, currentInputFingerprint } = await handleApplyMeeting(action.sessionId, action.payload)
      return {
        session: formatSession(session, currentInputFingerprint),
        createdTags,
        appliedFields,
      }
    }
  }
}
