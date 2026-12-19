import { useEffect, useRef, useState } from 'react'
import { Check, Copy, ExternalLink, RotateCcw } from 'lucide-react'
import type { FileTask } from '../../../shared/fileTranscription'
import { formatDurationCompact, type FileTaskSource, type TranscribeStage } from '../../../shared/transcribeContract'
import { useFileTaskStore, refreshFileTasks } from '../stores/fileTaskStore'
import { useSessionStore } from '../stores/sessionStore'
import { useReviewDraftStore } from '../stores/reviewDraftStore'
import { useUIStore } from '../stores/uiStore'
import { fileTaskApi, queryTranscribeTask, retryTranscribeTask, toTranscribeTaskView } from '../utils/volcFileApi'
import { taskActive } from './RecordingFileActions'
import { ActionDialog } from './ActionDialog'
import { needsTranscriptRecovery } from '../utils/transcriptMerge'

const stageText: Record<TranscribeStage, string> = {
  preparing: '准备音频',
  uploading: '上传临时副本',
  submitting: '正在提交',
  'submission-unknown': '提交结果未知',
  queued: '服务端排队',
  processing: '正在转写',
  saving: '正在保存到会议',
  completed: '已完成',
  failed: '转写失败',
  cancelled: '已停止',
}

const stageTone: Record<TranscribeStage, string> = {
  preparing: 'bg-info/15 text-info',
  uploading: 'bg-info/15 text-info',
  submitting: 'bg-info/15 text-info',
  'submission-unknown': 'bg-warning/15 text-warning',
  queued: 'bg-info/15 text-info',
  processing: 'bg-info/15 text-info',
  saving: 'bg-info/15 text-info',
  completed: 'bg-success/15 text-success',
  failed: 'bg-destructive/15 text-destructive',
  cancelled: 'bg-muted text-muted-foreground',
}

const sourceLabel: Partial<Record<FileTaskSource, string>> = {
  cli: 'CLI',
  home: '主页上传',
  file: '文件导入',
}

export function FileTaskRow({
  job,
  compact = false,
  highlighted = false,
  onOpenInFilePage,
}: {
  job: FileTask
  compact?: boolean
  highlighted?: boolean
  onOpenInFilePage?: () => void
}) {
  const session = useSessionStore(s => s.sessions.find(item => item.id === job.sessionId))
  const ingestionError = useFileTaskStore(s => s.ingestionErrors[job.id])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [copied, setCopied] = useState(false)
  const rowRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (highlighted) {
      rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [highlighted])

  const view = toTranscribeTaskView(job)
  const saved = view.saved
  const merged = job.version && session?.versions?.filter(
    version => version.merge?.postVersionId === job.version?.id && !needsTranscriptRecovery(version),
  ).slice(-1)[0]

  const statusLabel = view.sessionDeleted && job.status === 'completed'
    ? '转写已完成，来源会议已删除'
    : view.stage === 'completed' && !compact
      ? '会后稿已保存'
      : stageText[view.stage]

  const action = async (run: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await run()
      await refreshFileTasks()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const open = async () => {
    if (useReviewDraftStore.getState().drafts[job.sessionId]) {
      useUIStore.getState().openReview(job.sessionId)
      return
    }
    useUIStore.getState().openReview(job.sessionId, job.version?.id)
  }

  const copyTaskId = async () => {
    try {
      await navigator.clipboard.writeText(job.id)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setError('无法复制到剪贴板，可在下方「任务详情」中手动复制任务 ID')
    }
  }

  const titleText = session?.title || job.sourceFileName || (view.sessionDeleted ? '已删除的会议' : job.sessionId)
  const badgeSource = sourceLabel[view.source]
  const primaryError = view.errorMessage ?? job.error?.message
  const alertParts = [error, primaryError, job.cleanupError].filter(
    (msg, idx, arr): msg is string => Boolean(msg) && arr.indexOf(msg) === idx,
  )

  return (
    <article
      ref={rowRef}
      data-task-id={job.id}
      className={`space-y-2 py-3 ${compact ? 'rounded-lg border border-border/60 bg-background/60 px-3' : 'border-t border-border/60'} ${highlighted ? 'ring-2 ring-primary/50 bg-primary/5 rounded-lg px-3' : ''}`}
      aria-label="会后转写任务"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 break-words font-medium text-foreground">{titleText}</span>
          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${stageTone[view.stage]}`}>
            {statusLabel}
          </span>
          {badgeSource && (
            <span className="inline-flex items-center rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
              {badgeSource}
            </span>
          )}
          {merged && <span className="text-xs text-primary">校正版可用</span>}
        </div>
        <span className="text-xs text-muted-foreground shrink-0">{new Date(job.createdAt).toLocaleString()}</span>
      </div>

      {job.status === 'uploading' && (
        <div className="space-y-1">
          <progress aria-label="音频上传进度" className="w-full h-1.5" max={job.sizeBytes || 1} value={job.uploadedBytes} />
          <span className="text-xs text-muted-foreground">
            {(job.uploadedBytes / 1048576).toFixed(1)} / {(job.sizeBytes / 1048576).toFixed(1)} MB
          </span>
        </div>
      )}

      {job.cleanup === 'failed' && <p className="text-xs font-medium text-warning">临时副本清理未确认</p>}

      {alertParts.length > 0 && (
        <div role="alert" className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          <p>{alertParts.join('；')}</p>
          {view.remediation && <p className="text-muted-foreground">建议：{view.remediation}</p>}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        {saved && (
          <button
            type="button"
            disabled={busy}
            className="font-medium text-primary underline underline-offset-2"
            onClick={() => void action(open)}
          >
            {onOpenInFilePage ? '查看转写' : '打开会后稿'}
          </button>
        )}
        {saved && merged && (
          <button
            type="button"
            disabled={busy}
            className="text-primary underline underline-offset-2"
            onClick={() => useUIStore.getState().openReview(job.sessionId, merged.id)}
          >
            打开校正版
          </button>
        )}
        {['submission-unknown', 'queued', 'processing'].includes(job.status) && (
          <button
            type="button"
            disabled={busy}
            className="text-primary underline underline-offset-2"
            onClick={() => void action(() => queryTranscribeTask(job.id))}
          >
            查询 / 继续查询
          </button>
        )}
        {view.retryable && (
          <button
            type="button"
            disabled={busy}
            className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
            onClick={() => void action(() => retryTranscribeTask(job.id))}
          >
            <RotateCcw className="h-3 w-3" />
            {job.status === 'completed' ? '重试保存 / 本地合并' : '重试转写'}
          </button>
        )}
        {!view.retryable && session && ingestionError && (
          <button
            type="button"
            disabled={busy}
            className="text-primary underline underline-offset-2"
            onClick={() => void action(() => refreshFileTasks(true))}
          >
            重试保存 / 本地合并
          </button>
        )}
        {taskActive(job.status) && (
          <button
            type="button"
            disabled={busy}
            className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={() => setConfirm(true)}
          >
            停止并清理
          </button>
        )}
        {!taskActive(job.status) && ['pending', 'failed'].includes(job.cleanup) && (
          <button
            type="button"
            disabled={busy}
            className="text-primary underline underline-offset-2"
            onClick={() => void action(() => fileTaskApi().cleanup(job.id))}
          >
            重试清理
          </button>
        )}
        {onOpenInFilePage && (
          <button
            type="button"
            className="inline-flex items-center gap-1 text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={onOpenInFilePage}
          >
            <ExternalLink className="h-3 w-3" />
            在文件页查看
          </button>
        )}
        <button
          type="button"
          className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
          onClick={() => void copyTaskId()}
          aria-label={`复制任务 ID ${job.id}`}
        >
          {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          {copied ? '已复制任务 ID' : '复制任务 ID'}
        </button>
        <details className="min-w-0 text-muted-foreground">
          <summary className="cursor-pointer">任务详情</summary>
          <div className="mt-2 space-y-1 break-all">
            <p>任务 ID：{job.id}{job.durationMs ? ` · ${formatDurationCompact(job.durationMs)}` : ''}{(job.attempt ?? 1) > 1 ? ` · 第 ${job.attempt} 次尝试` : ''}</p>
            <p>会议 ID：{job.sessionId}</p>
            {job.sourceFileName && <p>来源文件：{job.sourceFileName}</p>}
            <p>临时副本：{({ none: '尚未上传', pending: '保留中', done: '已清理确认', failed: '清理未确认' })[job.cleanup]}</p>
            {job.expiresAt && job.cleanup !== 'done' && <p>访问到期 {new Date(job.expiresAt).toLocaleString()}（到期不等于删除）</p>}
            <p>火山标准文件转写 2.0 · SSD {job.ssdVersion} · {job.audioAvailable === false ? '本地原音已删除' : '本地原音保留'}</p>
            {view.errorCode && <p>错误码：{view.errorCode}</p>}
          </div>
        </details>
      </div>

      <ActionDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="停止本地任务并清理？"
        description="删除云端临时副本并停止本机跟踪，无法撤销服务端已经接受的任务或计费。本地原音和稿件继续保留。"
        actions={[
          { label: '保留任务', onClick: () => setConfirm(false) },
          {
            label: '停止并清理',
            variant: 'danger',
            onClick: () => {
              setConfirm(false)
              void action(() => fileTaskApi().cancel(job.id))
            },
          },
        ]}
      />
    </article>
  )
}
