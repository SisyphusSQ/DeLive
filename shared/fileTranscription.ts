export interface FileTaskConfig {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  forcePathStyle: boolean
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  urlTtlSeconds: number
}
export interface TranscriptMergeGroup {
  id: string
  baseIds: string[]
  postIds: string[]
  currentIds: string[]
  outputIds: string[]
  status: 'automatic' | 'added' | 'manual' | 'pending' | 'confirmed'
  reason?: string
  comparisonOnly?: true
  decision?: 'original' | 'incoming' | 'edited' | 'reviewed' | 'keep-current'
}
export interface TranscriptMerge {
  key: string
  strategy: 1 | 2
  baseVersionId: string
  postVersionId: string
  currentVersionId: string
  groups: TranscriptMergeGroup[]
}
export interface TranscriptVersion {
  id: string
  kind: 'realtime' | 'post-meeting' | 'edited' | 'legacy' | 'reconciled'
  createdAt: number
  text: string
  segments: Array<{ id?: string; text: string; startMs?: number; endMs?: number; speakerId?: string; isFinal?: boolean }>
  speakers: Array<{ id: string; label: string; displayName?: string }>
  editNote?: string
  parentVersionId?: string
  sourceJobId?: string
  resource?: string
  ssdVersion?: '200' | '300'
  response?: FileRecognitionResult
  merge?: TranscriptMerge
  speakerMapping?: { sourceVersionId: string; confirmedAt: number; pairs: Record<string, string> }
}
export interface FileRecognitionResult {
  text: string
  durationMs: number
  utterances: Array<{ text: string; startMs: number; endMs: number; speaker?: string; words?: Array<{ text: string; startMs: number; endMs: number }> }>
}
export type FileTaskStatus = 'preparing' | 'uploading' | 'submitting' | 'submission-unknown' | 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled'
export interface FileTaskStartOptions {
  source?: 'home' | 'file' | 'cli' | 'recording'
  sourceFileName?: string
  sourceFingerprint?: string
  idempotencyKey?: string
  aliasIdempotencyKeys?: string[]
}
export interface FileTask {
  id: string
  taskId: string
  sessionId: string
  recordingId: string
  createdAt: number
  updatedAt: number
  attemptStartedAt?: number
  status: FileTaskStatus
  durationMs: number
  sizeBytes: number
  uploadedBytes: number
  objectKey: string
  expiresAt?: number
  ssdVersion: '200' | '300'
  enableDdc: boolean
  reconcileBaseId?: string
  source?: 'home' | 'file' | 'cli' | 'recording'
  sourceFileName?: string
  sourceFingerprint?: string
  attempt?: number
  idempotencyKey?: string
  aliasIdempotencyKeys?: string[]
  submitAttempted?: boolean
  /** Transient runtime flag (not persisted): false when local original recording has been deleted. */
  audioAvailable?: boolean
  /** Transient runtime flag (not persisted): true only when current main process has an active worker/timer/cleanup for this task. */
  runtimeActive?: boolean
  cleanup: 'none' | 'pending' | 'done' | 'failed'
  error?: { code: string; message: string }
  cleanupError?: string
  version?: TranscriptVersion
}
export interface ImportReservationResult {
  existingTask?: FileTask
  sessionId?: string
}
export interface PendingImportReservation {
  idempotencyKey: string
  sessionId: string
}
export interface FileTasksAPI {
  settings(): Promise<Omit<FileTaskConfig, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'> & { configured: boolean }>
  configure(config: Partial<FileTaskConfig>): Promise<void>
  list(): Promise<FileTask[]>
  listSummary?(limit?: number): Promise<{ tasks: FileTask[]; total: number }>
  get?(id: string): Promise<FileTask | null>
  findByIdempotencyKey?(key: string): Promise<FileTask | null>
  findPendingReservation?(sourceFingerprint: string): Promise<PendingImportReservation | null>
  reserveImport?(idempotencyKey: string, sourceFingerprint: string, proposedSessionId: string, aliasKey?: string, sessionPersisted?: boolean): Promise<ImportReservationResult>
  releaseImportReservation?(idempotencyKey: string): Promise<void>
  start(sessionId: string, recordingId: string, credentials: { apiKey?: string; appKey?: string; accessKey?: string }, enableDdc?: boolean, reconcileBaseId?: string, options?: FileTaskStartOptions): Promise<FileTask>
  query(id: string, credentials: { apiKey?: string; appKey?: string; accessKey?: string }): Promise<FileTask>
  retry?(id: string, credentials: { apiKey?: string; appKey?: string; accessKey?: string }): Promise<FileTask>
  cleanup(id: string): Promise<FileTask>
  cancel(id: string): Promise<FileTask>
  onChanged?(callback: (job: FileTask) => void): () => void
}
