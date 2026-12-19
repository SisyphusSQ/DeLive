import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, FileAudio, Loader2, Upload, X } from 'lucide-react'
import {
  ACCEPTED_AUDIO_EXTENSIONS,
  classifyThrownError,
  formatDurationCompact,
  type TranscribeErrorDetail,
} from '../../../shared/transcribeContract'
import { formatFileSize } from '../types/fileTranscription'
import { useUIStore } from '../stores/uiStore'
import {
  checkVolcFileReadiness,
  computeBlobSha256,
  fileTaskApi,
  inspectAudioFileMetadata,
  submitVolcAudioFile,
  type AudioFileMetadata,
} from '../utils/volcFileApi'

interface HomeUploadConfirmDialogProps {
  file: File | null
  droppedExtraCount?: number
  onClose: () => void
  onSubmitted?: (taskId: string) => void
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `home-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function HomeUploadConfirmDialog({
  file,
  droppedExtraCount = 0,
  onClose,
  onSubmitted,
}: HomeUploadConfirmDialogProps) {
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const openSettings = useUIStore(s => s.openSettings)
  const [inspecting, setInspecting] = useState(false)
  const [metadata, setMetadata] = useState<AudioFileMetadata | null>(null)
  const [preflightError, setPreflightError] = useState<TranscribeErrorDetail | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<TranscribeErrorDetail | null>(null)
  const [resumingPending, setResumingPending] = useState(false)
  const idempotencyKeyRef = useRef<string>('')
  const contentSha256Ref = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!file) {
      setInspecting(false)
      setMetadata(null)
      setPreflightError(null)
      setSubmitting(false)
      setSubmitError(null)
      setResumingPending(false)
      idempotencyKeyRef.current = ''
      contentSha256Ref.current = undefined
      return
    }

    let cancelled = false
    idempotencyKeyRef.current = generateIdempotencyKey()
    contentSha256Ref.current = undefined
    setInspecting(true)
    setMetadata(null)
    setPreflightError(null)
    setSubmitError(null)
    setResumingPending(false)

    void (async () => {
      try {
        const meta = await inspectAudioFileMetadata(file)
        if (cancelled) return
        setMetadata(meta)
        const readiness = await checkVolcFileReadiness()
        if (cancelled) return
        if (!readiness.ready) {
          setPreflightError(readiness.error)
          return
        }
        // Check if an earlier pre-task import for this exact file was interrupted; if so, re-link
        // to its reserved idempotency key so confirming resumes the same session instead of duplicating.
        const sha256 = await computeBlobSha256(file)
        if (cancelled) return
        contentSha256Ref.current = sha256
        try {
          const pending = await fileTaskApi().findPendingReservation?.(`sha256:${sha256}`)
          if (!cancelled && pending) {
            idempotencyKeyRef.current = pending.idempotencyKey
            setResumingPending(true)
          }
        } catch {
          // Non-fatal: fall back to the fresh key if reservation lookup is unavailable.
        }
      } catch (error) {
        if (cancelled) return
        setPreflightError(classifyThrownError(error))
      } finally {
        if (!cancelled) setInspecting(false)
      }
    })()

    return () => { cancelled = true }
  }, [file])

  const open = Boolean(file)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const submittingRef = useRef(submitting)
  submittingRef.current = submitting

  useEffect(() => {
    if (!open) return undefined
    const previous = document.activeElement as HTMLElement | null
    const focusables = () =>
      Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
        ) ?? [],
      )
    focusables()[0]?.focus()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submittingRef.current) {
        event.preventDefault()
        closeRef.current()
      } else if (event.key === 'Tab') {
        const items = focusables()
        if (items.length === 0) return
        const first = items[0]
        const last = items[items.length - 1]
        if (event.shiftKey && (!panelRef.current?.contains(document.activeElement) || document.activeElement === first)) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && (!panelRef.current?.contains(document.activeElement) || document.activeElement === last)) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      if (previous?.isConnected) previous.focus()
    }
  }, [open])

  const handleConfirm = useCallback(async () => {
    if (!file || submitting || inspecting || preflightError) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const job = await submitVolcAudioFile(file, {
        source: 'home',
        idempotencyKey: idempotencyKeyRef.current,
        contentSha256: contentSha256Ref.current,
      })
      onSubmitted?.(job.id)
      onClose()
    } catch (error) {
      setSubmitError(classifyThrownError(error))
    } finally {
      setSubmitting(false)
    }
  }, [file, submitting, inspecting, preflightError, onSubmitted, onClose])

  if (!file) return null

  const activeError = submitError || preflightError
  const canConfirm = !inspecting && !submitting && !preflightError && Boolean(metadata)

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onClick={() => { if (!submitting) onClose() }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-[540px] max-h-[calc(100dvh-40px)] overflow-auto rounded-xl border border-border bg-card text-card-foreground shadow-2xl dark:ring-1 dark:ring-white/[0.08]"
        onClick={event => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0 space-y-1">
            <h3 id={titleId} className="text-base font-semibold tracking-tight text-foreground">
              确认上传录音并转写
            </h3>
            <p className="text-xs text-muted-foreground">
              仅在确认后才保存原音并上传临时副本，取消不会产生任何上传或计费。
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭对话框"
            className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          {droppedExtraCount > 0 && (
            <p className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              主页单次提交一个录音文件，已选取第一个文件（其余 {droppedExtraCount} 个未导入；批量导入请使用「文件」页）。
            </p>
          )}

          <div className="flex items-start gap-3 rounded-lg border border-border bg-muted/20 p-3.5">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <FileAudio className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1 text-sm">
              <p className="font-medium text-foreground break-all">{file.name}</p>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>大小：{formatFileSize(file.size)}</span>
                <span>
                  时长：{inspecting ? '正在读取…' : metadata ? formatDurationCompact(metadata.durationMs) : '未读取'}
                </span>
                <span>服务：火山标准文件转写 2.0</span>
              </div>
            </div>
          </div>

          {resumingPending && (
            <p className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground">
              检测到上次未完成的同文件本地导入，确认后将沿用原会议继续完成，不会重复创建会议。
            </p>
          )}

          <div className="rounded-lg border border-border/70 bg-muted/20 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground">
            确认后会将本地原音保存到 DeLive 会议库（源文件保留不变，后续移动源文件不影响原音回放），并上传 16 kHz 单声道 WAV 临时副本至私有对象存储以发起转写，可能产生云端存储与火山转写费用；任务结束后自动清理云端临时副本。
          </div>

          {activeError && (
            <div role="alert" className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3.5 py-3 text-xs text-destructive">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 space-y-1">
                  <p className="font-medium">{activeError.message}</p>
                  <p className="text-muted-foreground">{activeError.remediation}</p>
                </div>
              </div>
              {activeError.code === 'MISSING_VOLC_CREDENTIALS' && (
                <button
                  type="button"
                  data-settings-entry="home-upload-provider"
                  className="font-medium text-primary underline underline-offset-2"
                  onClick={() => { onClose(); openSettings('provider', 'volc') }}
                >
                  前往配置火山凭据
                </button>
              )}
              {activeError.code === 'MISSING_STORAGE_CONFIG' && (
                <button
                  type="button"
                  data-settings-entry="home-upload-storage"
                  className="font-medium text-primary underline underline-offset-2"
                  onClick={() => { onClose(); openSettings('fileStorage') }}
                >
                  前往配置私有存储
                </button>
              )}
            </div>
          )}

          {submitting && (
            <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              正在解码音频、保存本地原音并创建转写任务…
            </p>
          )}
        </div>

        <div className="flex flex-wrap justify-end gap-3 border-t border-border px-5 py-4">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="inline-flex h-10 items-center justify-center rounded-md border border-input bg-background px-4 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canConfirm}
            onClick={() => void handleConfirm()}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            确认上传并转写（可能计费）
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function HomeUploadTrigger({
  disabled = false,
  onPickFile,
}: {
  disabled?: boolean
  onPickFile: (file: File) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0]
    if (picked) onPickFile(picked)
    if (inputRef.current) inputRef.current.value = ''
  }

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        className="inline-flex shrink-0 items-center gap-2 rounded-full border border-border bg-background px-5 py-3 text-sm font-medium text-foreground shadow-sm transition-all duration-200 hover:border-primary/40 hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        <Upload className="h-4 w-4" />
        <span>上传录音转写</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPTED_AUDIO_EXTENSIONS.join(',')}
        onChange={handleChange}
        aria-label="选择要上传转写的录音文件"
        className="hidden"
      />
    </>
  )
}
