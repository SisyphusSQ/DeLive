import { ActionDialog } from './ActionDialog'
import { DEFAULT_ASR_VENDOR } from '../types/asr/common'
import { FileTaskPanel } from './FileTaskPanel'
import { useCallback, useMemo, useState, useEffect } from 'react'
import { ChevronDown, Check, Cloud, HardDrive, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import { FileDropZone } from './FileDropZone'
import { FileTranscriptionProgress } from './FileTranscriptionProgress'
import { useFileTranscription } from '../hooks/useFileTranscription'
import { useFileTranscriptionStore } from '../stores/fileTranscriptionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useUIStore } from '../stores/uiStore'
import { supportsProviderWorkload, type ASRProviderInfo } from '../types/asr/common'
import { buildProviderConnectConfig, isProviderConfigured } from '../utils/providerConfig'
import { getProviderName, getProviderDescription } from '../utils/providerI18n'
import { getProviderLogo } from './icons/ProviderLogos'
import { hasFileTranscriptionExecutor } from '../utils/fileTranscriptionRouting'
import type { FileTranscriptionConfig } from '../types/fileTranscription'

export function FileTranscriptionView() {
  const { jobs, submitFile, cancelJob, openResult } = useFileTranscription()
  const removeJob = useFileTranscriptionStore((s) => s.removeJob)
  const { t } = useUIStore()
  const { settings, availableProviders } = useSettingsStore()

  const fileProviders = useMemo(
    () => availableProviders.filter((p) =>
      supportsProviderWorkload(p.capabilities, 'file-transcription') && hasFileTranscriptionExecutor(p.id)),
    [availableProviders],
  )

  const fileForceVolcOnce = useUIStore(state => state.fileForceVolcOnce)
  const [selectedProviderId, setSelectedProviderId] = useState<string>(() => {
    if (useUIStore.getState().fileForceVolcOnce) return 'volc'
    const saved = localStorage.getItem('delive_file_provider')
    if (fileProviders.some(p=>p.id===saved)) return saved!
    return DEFAULT_ASR_VENDOR
  })
  useEffect(() => {
    if (!fileForceVolcOnce) return
    // Temporarily show Volc file task list when navigating from Home without overwriting user's saved local provider preference.
    setSelectedProviderId('volc')
    useUIStore.setState({ fileForceVolcOnce: false })
  }, [fileForceVolcOnce])
  const nativeError = useUIStore(state => state.audioImportError)
  const importing = useUIStore(state => state.importingAudio)
  const [confirmFiles, setConfirmFiles] = useState<File[]>([])
  const [isOpen, setIsOpen] = useState(false)

  const selectedProvider = fileProviders.find((p) => p.id === selectedProviderId) ?? fileProviders[0]
  const providerConfig = useSettingsStore((s) => s.getProviderConfig(selectedProviderId))
  const normalizedProviderConfig = useMemo(
    () => buildProviderConnectConfig(providerConfig, settings),
    [providerConfig, settings],
  )
  const hasApiKey = isProviderConfigured(selectedProvider, normalizedProviderConfig)

  const activeJobs = useFileTranscriptionStore((s) => s.getActiveJobs())
  const isProcessing = activeJobs.length > 0

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && isOpen) setIsOpen(false)
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen])

  const handleSelect = (vendorId: string) => {
    localStorage.setItem('delive_file_provider',vendorId)
    setSelectedProviderId(vendorId)
    setIsOpen(false)
  }

  const handleFilesSelected = useCallback((files: File[]) => {
    if (useUIStore.getState().importingAudio) return
    const rawHints: unknown = providerConfig?.languageHints
    let languageHints: string[] | undefined
    if (Array.isArray(rawHints)) {
      languageHints = (rawHints as string[]).filter(Boolean)
    } else if (typeof rawHints === 'string' && rawHints.trim()) {
      languageHints = rawHints.split(',').map(s => s.trim()).filter(Boolean)
    }

    const config: FileTranscriptionConfig = {
      provider: selectedProviderId as FileTranscriptionConfig['provider'],
      languageHints: languageHints?.length ? languageHints : undefined,
    }

    useUIStore.setState({ audioImportError: '', importingAudio: true })
    void (async () => {
      for (const file of files) {
        try {
          await submitFile(file, config)
          useUIStore.setState(state => ({ pendingAudioFiles: state.pendingAudioFiles.filter(pending => pending !== file) }))
        }
        catch (err) { useUIStore.setState({ audioImportError: (err as Error).message }); break }
      }
    })().finally(() => useUIStore.setState({ importingAudio: false }))
  }, [submitFile, providerConfig, selectedProviderId])

  const getExecutionModeBadge = (provider: ASRProviderInfo): { label: string; className: string } | null => {
    const workloads = provider.capabilities.workloads
    const ft = workloads?.fileTranscription
    if (!ft || ft.availability === 'unsupported') return null
    switch (ft.executionMode) {
      case 'native-job':
        return { label: t.file?.modeAsync || 'Async', className: 'bg-info/20 text-info' }
      case 'single-request':
        return { label: t.file?.modeSync || 'Sync', className: 'bg-success/20 text-success' }
      case 'local-runtime':
        return { label: t.file?.modeLocal || 'Local', className: 'bg-warning/20 text-warning' }
      default:
        return null
    }
  }

  const renderProviderItem = (provider: ASRProviderInfo) => {
    const isSelected = provider.id === selectedProviderId
    const config = buildProviderConnectConfig(settings.providerConfigs?.[provider.id], settings)
    const hasConfig = isProviderConfigured(provider, config)
    const badge = getExecutionModeBadge(provider)

    return (
      <button
        key={provider.id}
        onClick={() => handleSelect(provider.id)}
        className={`
          w-full flex items-center gap-3 px-4 py-3 text-left rounded-lg transition-all
          ${isSelected
            ? 'bg-primary/10 text-primary ring-1 ring-primary/30'
            : 'hover:bg-muted/80 text-foreground'
          }
        `}
      >
        <div className="flex items-center justify-center w-10 h-10 rounded-xl bg-muted/50">
          {getProviderLogo(provider.id, 24) || (
            provider.type === 'cloud'
              ? <Cloud className="w-5 h-5 text-info" />
              : <HardDrive className="w-5 h-5 text-success" />
          )}
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm">{getProviderName(provider, t)}</span>
            {badge && (
              <span className={`px-1.5 py-0.5 text-xs font-medium rounded-full ${badge.className}`}>
                {badge.label}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
            {getProviderDescription(provider, t)}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!hasConfig && (
            <span className="px-2 py-1 text-xs font-medium rounded-full bg-warning/20 text-warning">
              {t.provider?.needConfig || '需配置'}
            </span>
          )}
          {isSelected && (
            <div className="w-5 h-5 rounded-full bg-primary flex items-center justify-center">
              <Check className="w-3 h-3 text-primary-foreground" />
            </div>
          )}
        </div>
      </button>
    )
  }

  const cloudProviders = fileProviders.filter((p) => p.type === 'cloud')
  const localProviders = fileProviders.filter((p) => p.type === 'local')

  const renderModal = () => {
    if (!isOpen) return null
    return createPortal(
      <div className="fixed inset-0 z-[100]">
        <div
          className="absolute inset-0 bg-background/80 backdrop-blur-sm animate-in fade-in duration-200"
          onClick={() => setIsOpen(false)}
        />
        <div className="absolute inset-0 flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="file-provider-selector-title"
            className="relative w-full max-w-md bg-card border border-border rounded-2xl shadow-2xl animate-in zoom-in-95 fade-in duration-200 overflow-hidden dark:ring-1 dark:ring-white/[0.08]"
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-border bg-muted/30">
              <div>
                <h3 id="file-provider-selector-title" className="text-base font-semibold">
                  {t.file?.selectProviderTitle || 'Select File Transcription Service'}
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {t.file?.selectProviderSubtitle || 'Choose a transcription engine that fits your needs'}
                </p>
              </div>
              <button
                onClick={() => setIsOpen(false)}
                className="p-2 hover:bg-muted rounded-lg transition-colors text-muted-foreground hover:text-foreground"
                aria-label={t.common.close}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 max-h-[60vh] overflow-y-auto">
              {cloudProviders.length > 0 && (
                <div className="mb-3">
                  <div className="flex items-center gap-2 px-3 py-2">
                    <Cloud className="w-4 h-4 text-info" />
                    <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      {t.provider?.cloudProviders || '云端服务'}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {cloudProviders.map(renderProviderItem)}
                  </div>
                </div>
              )}

              {localProviders.length > 0 && (
                <div>
                  <div className="flex items-center gap-2 px-3 py-2 border-t border-border mt-2 pt-3">
                    <HardDrive className="w-4 h-4 text-success" />
                    <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      {t.provider?.localProviders || '本地模型'}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {localProviders.map(renderProviderItem)}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>,
      document.body,
    )
  }

  return (
    <div className="flex flex-col h-full overflow-y-auto">
      <div className="app-page-content w-full">
        {/* Header */}
        <div className="app-page-heading">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{t.file?.title || 'File Transcription'}</h1>
            <p className="text-sm text-muted-foreground">
              {t.file?.subtitle || 'Upload audio/video files and transcribe with AI'}
            </p>
          </div>
        </div>

        {/* Provider Selector Button */}
        <button
          onClick={() => setIsOpen(true)}
          disabled={isProcessing}
          className={`
            w-full flex items-center gap-3 px-4 py-3 rounded-xl border transition-all
            border-input hover:border-primary/50 hover:bg-muted/50
            bg-background text-foreground
            ${isProcessing ? 'opacity-50 cursor-not-allowed' : ''}
          `}
        >
          <div className="flex items-center justify-center w-10 h-10 rounded-xl bg-muted/50">
            {selectedProvider && getProviderLogo(selectedProvider.id, 24) || (
              selectedProvider?.type === 'cloud'
                ? <Cloud className="w-5 h-5 text-info" />
                : <HardDrive className="w-5 h-5 text-success" />
            )}
          </div>
          <div className="flex-1 text-left">
            <div className="font-semibold text-sm">
              {selectedProvider ? getProviderName(selectedProvider, t) : selectedProviderId}
            </div>
            <div className="text-xs text-muted-foreground">
              {selectedProviderId==='volc'?'标准文件转写 2.0 · 支持已有会议原音':selectedProvider?.type==='local'?'本机文件转写':'云端文件转写'}
            </div>
          </div>
          <ChevronDown className="w-5 h-5 text-muted-foreground" />
        </button>

        {/* API Key Warning */}
        {selectedProviderId !== DEFAULT_ASR_VENDOR && !hasApiKey && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/30 p-4">
            <p className="text-sm text-amber-800 dark:text-amber-200">
              {t.file?.apiKeyWarning?.(selectedProvider ? getProviderName(selectedProvider, t) : selectedProviderId) || 'Please configure API Key'}
            </p>
          </div>
        )}

        {nativeError && <p role="alert" className="text-red-600">{nativeError}</p>}
        {importing && <p>正在导入本地音频，请等待完成；尚未创建云端任务时不会计费。</p>}
        {selectedProviderId === 'volc' ? (
          <FileTaskPanel>{ready => <FileDropZone onFilesSelected={setConfirmFiles} disabled={importing} submitDisabled={!ready} />}</FileTaskPanel>
        ) : (
          <>
            {!hasApiKey && <button type="button" className="text-sm text-primary underline" onClick={() => useUIStore.getState().openSettings('provider', selectedProviderId)}>配置所选本地服务</button>}
            <FileDropZone onFilesSelected={handleFilesSelected} disabled={isProcessing || importing} submitDisabled={!hasApiKey} />
          </>
        )}
        <ActionDialog
          open={confirmFiles.length > 0}
          title="提交文件转写"
          description={'将上传 ' + confirmFiles.length + ' 个音频文件的临时副本，可能产生火山转写费用。原文件保留。'}
          onClose={() => setConfirmFiles([])}
          actions={[
            { label: '取消', onClick: () => setConfirmFiles([]) },
            { label: '确认提交（可能计费）', variant: 'primary', onClick: () => {
              handleFilesSelected(confirmFiles)
              setConfirmFiles([])
            } },
          ]}
        />

        {/* Job Progress */}
        <FileTranscriptionProgress
          jobs={jobs}
          onCancel={cancelJob}
          onOpenResult={openResult}
          onRemove={removeJob}
        />

        {/* Help */}
        {jobs.length === 0 && selectedProviderId !== 'volc' && (
          <div className="text-center py-4">
            <p className="text-xs text-muted-foreground">
              {t.file?.helpText || 'After transcription completes, a Session is automatically created.'}
            </p>
          </div>
        )}
      </div>

      {/* Provider Selection Modal */}
      {renderModal()}
    </div>
  )
}
