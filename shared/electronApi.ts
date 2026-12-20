export interface DesktopSource {
  id: string
  name: string
  thumbnail: string
  appIcon: string | null
  isScreen: boolean
}

export interface UpdateInfo {
  version: string
  releaseDate?: string
  releaseNotes?: string
}

export interface DownloadProgress {
  percent: number
  bytesPerSecond: number
  transferred: number
  total: number
}

export type LocalRuntimeStatus = 'stopped' | 'starting' | 'running' | 'error'

export interface LocalRuntimeLaunchOptions {
  binaryPath?: string
  modelPath?: string
  port?: number
}

export interface LocalRuntimeSnapshot {
  runtimeId: string
  displayName: string
  status: LocalRuntimeStatus
  available: boolean
  modelsPath: string
  binaryPath: string | null
  baseUrl: string
  message?: string
}

export interface FilePickerOptions {
  title?: string
  filters?: Array<{
    name: string
    extensions: string[]
  }>
}

export interface PathOperationResult {
  success: boolean
  path: string
  error?: string
}

export interface RuntimeCommandResult {
  success: boolean
  status: LocalRuntimeSnapshot
  error?: string
}

export interface UpdateCheckResult {
  success?: boolean
  version?: string
  error?: string
}

export interface DownloadUpdateResult {
  success?: boolean
  error?: string
}

export interface DiagnosticsExportResult {
  success: boolean
  path?: string
  reason?: string
}

export interface DiagnosticsExportPayload {
  settings: Record<string, unknown>
  localStorageKeys: string[]
}

// ─── Open API types ───

export interface SessionSummary {
  id: string
  title: string
  date: string
  time: string
  createdAt: number
  updatedAt: number
  duration?: number
  status?: string
  topicId?: string
  tagIds?: string[]
  providerId?: string
  hasSummary: boolean
  hasMindMap: boolean
  transcriptLength: number
}

export interface ReviewExportOptions {
  format: 'txt' | 'md' | 'srt' | 'vtt'
  purpose: 'reading' | 'proofreading'
  allowPending: boolean
}

export type ReviewExportResult =
  | { status: 200; content: string }
  | { status: 404 | 409 | 422; error: string }

export interface SessionDetail {
  adoptedVersionId: string
  currentInputFingerprint?: string
  versions: { id: string; kind: string; createdAt: number }[]
  images: import('./sessionImages').SessionImage[]
  id: string
  title: string
  date: string
  time: string
  createdAt: number
  updatedAt: number
  duration?: number
  status?: string
  topicId?: string
  tagIds?: string[]
  providerId?: string
  transcript: string
  tokens?: Array<{
    text: string
    isFinal?: boolean
    startMs?: number
    endMs?: number
    speaker?: string
  }>
  speakers?: Array<{
    id: string
    label: string
    displayName?: string
  }>
  segments?: Array<{
    text: string
    startMs?: number
    endMs?: number
    speakerId?: string
  }>
  postProcess?: {
    summary?: string
    actionItems?: string[]
    completedActionItems?: string[]
    keywords?: string[]
    chapters?: Array<{
      title: string
      summary?: string
      startMs?: number
      endMs?: number
    }>
    titleSuggestion?: string
    tagSuggestions?: string[]
    imageIds?: string[]
    inputFingerprint?: string
    inputPreference?: string
    model?: string
    generatedAt?: number
    status?: string
  }
  mindMap?: {
    markdown: string
    title?: string
    imageIds?: string[]
    inputFingerprint?: string
    inputPreference?: string
    model?: string
    generatedAt?: number
    updatedAt?: number
    status?: string
  }
  askHistory?: Array<{
    id: string
    question: string
    answer?: string
    createdAt: number
    status: string
  }>
  correction?: {
    correctedText?: string
    status: string
    mode: string
  }
}

export interface ApiRecordingStatus {
  isRecording: boolean
  currentSessionId: string | null
  recordingState: string
}

export interface ApiTopicData {
  id: string
  name: string
  emoji: string
  description?: string
  createdAt: number
  updatedAt: number
}

export interface ApiTagData {
  id: string
  name: string
  color: string
}

// ─── Private CLI Transcribe types (never exposed on public Open API) ───

export interface CliTranscribeSubmitRequest {
  importToken: string
  fileName: string
  sizeBytes: number
  contentSha256: string
  title?: string
  idempotencyKey?: string
  idempotencyKeyAuto?: boolean
}

export interface CliImportPayload {
  fileName: string
  sizeBytes: number
  contentSha256: string
  bytes: Uint8Array
}

export interface CliTranscribeListData {
  tasks: import('./transcribeContract').TranscribeTaskView[]
  total: number
}

export type CliTranscribeResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: import('./transcribeContract').TranscribeErrorDetail }

// ─── Cloud Backup types ───

export interface CloudBackupIpcConfig {
  provider: 's3' | 'webdav' | 'quark'
  quark?: import('./backup').QuarkConfig
  s3?: {
    endpoint: string
    region: string
    bucket: string
    prefix: string
    accessKeyId: string
    secretAccessKey: string
    forcePathStyle?: boolean
  }
  webdav?: {
    url: string
    username: string
    password: string
    basePath: string
  }
}

export interface CloudBackupIpcFileInfo {
  name?: string
  includeAudio?: boolean
  legacy?: boolean
  key: string
  lastModified: string
  size: number
}

// ─── Core types ───

export interface ElectronAPI {
  completeBackup: import('./backup').CompleteBackupAPI
  sessionImages: import('./sessionImages').SessionImagesAPI
  codex: import('./ai').CodexAPI
  fileTasks: import('./fileTranscription').FileTasksAPI
  recording: import('./recording').RecordingAPI
  getAppVersion: () => Promise<string>
  minimizeToTray: () => Promise<void>
  windowMinimize: (source?: string) => Promise<void>
  windowMaximize: () => Promise<void>
  windowClose: () => Promise<void>
  windowIsMaximized: () => Promise<boolean>
  getAutoLaunch: () => Promise<boolean>
  setAutoLaunch: (enable: boolean) => Promise<boolean>
  pickFilePath: (options?: FilePickerOptions) => Promise<string | null>
  pathExists: (targetPath: string) => Promise<boolean>
  localRuntimeGetStatus: (runtimeId: string, options?: LocalRuntimeLaunchOptions) => Promise<LocalRuntimeSnapshot>
  localRuntimeOpenModelsPath: (runtimeId: string) => Promise<PathOperationResult>
  localRuntimeListModels: (runtimeId: string) => Promise<string[]>
  localRuntimeImportModel: (runtimeId: string, sourcePath: string) => Promise<PathOperationResult>
  localRuntimeImportBinary: (runtimeId: string, sourcePath: string) => Promise<PathOperationResult>
  localRuntimeDownloadModel: (runtimeId: string, urlString: string) => Promise<PathOperationResult>
  localRuntimeDownloadBinary: (runtimeId: string, urlString: string) => Promise<PathOperationResult>
  localRuntimeStart: (runtimeId: string, options?: LocalRuntimeLaunchOptions) => Promise<RuntimeCommandResult>
  localRuntimeStop: (runtimeId: string, options?: LocalRuntimeLaunchOptions) => Promise<RuntimeCommandResult>
  ensureRecordingPermissions: (sources: { system: boolean; microphone: boolean }) => Promise<string | null>
  getDesktopSources: () => Promise<DesktopSource[]>
  selectSource: (sourceId: string) => Promise<boolean>
  cancelSourceSelection: () => Promise<void>
  onShowSourcePicker: (callback: () => void) => () => void
  checkForUpdates: () => Promise<UpdateCheckResult>
  downloadUpdate: () => Promise<DownloadUpdateResult>
  installUpdate: () => void
  onCheckingForUpdate: (callback: () => void) => () => void
  onUpdateAvailable: (callback: (info: UpdateInfo) => void) => () => void
  onUpdateNotAvailable: (callback: (info: { version: string }) => void) => () => void
  onDownloadProgress: (callback: (progress: DownloadProgress) => void) => () => void
  onUpdateDownloaded: (callback: (info: { version: string }) => void) => () => void
  onUpdateError: (callback: (error: string) => void) => () => void
  exportDiagnostics: (payload: DiagnosticsExportPayload) => Promise<DiagnosticsExportResult>
  safeStorageSet: (key: string, value: string) => Promise<boolean>
  safeStorageGet: (key: string) => Promise<string | null>
  safeStorageDelete: (key: string) => Promise<boolean>
  safeStorageAvailable: () => Promise<boolean>
  onToggleRecording: (callback: () => void) => () => void
  apiNotifyResponderReady?: (ready: boolean) => void
  apiNotifySessionStart: (sessionId: string) => void
  apiNotifySessionEnd: (sessionId: string) => void

  onApiGetSessions: (callback: (event: unknown, requestId: number) => void) => () => void
  apiRespondSessions: (requestId: number, sessions: SessionSummary[]) => void
  onApiReviewExport: (callback: (requestId: number, sessionId: string, options: ReviewExportOptions) => void) => () => void
  apiRespondReviewExport: (requestId: number, result: ReviewExportResult) => void
  onApiGetSessionDetail: (callback: (event: unknown, requestId: number, sessionId: string) => void) => () => void
  apiRespondSessionDetail: (requestId: number, session: SessionDetail | null) => void
  onApiSearchSessions: (callback: (event: unknown, requestId: number, query: string) => void) => () => void
  apiRespondSearchSessions: (requestId: number, sessions: SessionSummary[]) => void
  onApiGetTopics: (callback: (event: unknown, requestId: number) => void) => () => void
  apiRespondTopics: (requestId: number, topics: ApiTopicData[]) => void
  onApiGetTags: (callback: (event: unknown, requestId: number) => void) => () => void
  apiRespondTags: (requestId: number, tags: ApiTagData[]) => void
  onApiGetRecordingStatus: (callback: (event: unknown, requestId: number) => void) => () => void
  apiRespondRecordingStatus: (requestId: number, status: ApiRecordingStatus) => void

  cliReadImport?: (token: string) => Promise<CliImportPayload>
  onCliTranscribeSubmit?: (callback: (requestId: number, payload: CliTranscribeSubmitRequest) => void) => () => void
  cliRespondTranscribeSubmit?: (requestId: number, result: CliTranscribeResult<import('./transcribeContract').TranscribeTaskView>) => void
  onCliTranscribeList?: (callback: (requestId: number, limit?: number) => void) => () => void
  cliRespondTranscribeList?: (requestId: number, result: CliTranscribeResult<CliTranscribeListData>) => void
  onCliTranscribeStatus?: (callback: (requestId: number, taskId: string) => void) => () => void
  cliRespondTranscribeStatus?: (requestId: number, result: CliTranscribeResult<import('./transcribeContract').TranscribeTaskView>) => void
  onCliTranscribeRetry?: (callback: (requestId: number, taskId: string) => void) => () => void
  cliRespondTranscribeRetry?: (requestId: number, result: CliTranscribeResult<import('./transcribeContract').TranscribeTaskView>) => void
  onCliSessionAction?: (callback: (requestId: number, action: import('./cliWriteContract').CliSessionAction) => void) => () => void
  cliRespondSessionAction?: (requestId: number, result: import('./cliWriteContract').CliActionResult) => void

  apiUpdateOpenApiConfig: (config: { enabled: boolean; token: string }) => void

  cloudBackupTest: (config: CloudBackupIpcConfig) => Promise<{ ok: boolean; error?: string }>
  cloudBackupUpload: (config: CloudBackupIpcConfig, jsonData: string) => Promise<{ ok: boolean; key?: string; error?: string }>
  cloudBackupList: (config: CloudBackupIpcConfig) => Promise<{ ok: boolean; files?: CloudBackupIpcFileInfo[]; error?: string }>
  cloudBackupDownload: (config: CloudBackupIpcConfig, key: string) => Promise<{ ok: boolean; data?: string; error?: string }>
  cloudBackupDelete: (config: CloudBackupIpcConfig, key: string) => Promise<{ ok: boolean; error?: string }>

  langChange: (lang: string) => Promise<void>
  getProxyPort: () => Promise<number>

  isElectron: boolean
  platform: 'win32' | 'darwin' | 'linux'
  supportsAutoLaunch: boolean
  supportsAutoUpdate: boolean
}
