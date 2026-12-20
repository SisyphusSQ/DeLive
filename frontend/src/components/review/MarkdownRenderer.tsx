import { isValidElement, memo, useCallback, useEffect, useId, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { Check, Code2, Copy, Eye } from 'lucide-react'

interface MarkdownRendererProps {
  content: string
  className?: string
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node)
  }
  if (Array.isArray(node)) {
    return node.map(extractNodeText).join('')
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children)
  }
  return ''
}

function useDarkMode(): boolean {
  const [dark, setDark] = useState(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  )

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const root = document.documentElement
    const sync = () => setDark(root.classList.contains('dark'))
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  return dark
}

let mermaidRenderSeq = 0

function MermaidBlock({ code }: { code: string }) {
  const reactId = useId()
  const isDark = useDarkMode()
  const [svgMarkup, setSvgMarkup] = useState<string>('')
  const [renderError, setRenderError] = useState<string | null>(null)
  const [showSource, setShowSource] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let cancelled = false
    const trimmed = code.trim()
    if (!trimmed) {
      setSvgMarkup('')
      setRenderError(null)
      return
    }

    void (async () => {
      try {
        const mermaidModule = await import('mermaid')
        const mermaid = mermaidModule.default
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme: isDark ? 'dark' : 'default',
          flowchart: { htmlLabels: false },
        })
        const safeId = `delive-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}-${++mermaidRenderSeq}`
        const { svg } = await mermaid.render(safeId, trimmed)
        if (!cancelled) {
          setSvgMarkup(svg)
          setRenderError(null)
        }
      } catch (error) {
        if (!cancelled) {
          setSvgMarkup('')
          setRenderError(error instanceof Error ? error.message : 'Mermaid 图表语法无法解析')
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [code, isDark, reactId])

  const handleCopy = useCallback(() => {
    void navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [code])

  const isEmpty = !code.trim()
  const displayingSource = showSource || Boolean(renderError)

  const conciseError = renderError
    ? renderError.split('\n').slice(0, 2).join(' ').slice(0, 220)
    : null

  return (
    <div
      data-mermaid-block="true"
      data-mermaid-status={isEmpty ? 'empty' : renderError ? 'error' : svgMarkup ? 'rendered' : 'loading'}
      className="group/code relative my-3 overflow-hidden rounded-lg border border-border bg-muted/40 whitespace-normal font-sans"
    >
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/80 px-3 py-1.5">
        <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          mermaid
        </span>
        <div className="flex items-center gap-1.5">
          {!renderError && svgMarkup && (
            <button
              type="button"
              onClick={() => setShowSource(prev => !prev)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
            >
              {showSource ? <Eye className="h-3 w-3" /> : <Code2 className="h-3 w-3" />}
              <span>{showSource ? '图表' : '源码'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-green-500" />
                <span className="text-green-500">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      {conciseError && (
        <div role="status" className="border-b border-warning/30 bg-warning/10 px-3 py-1.5 text-xs leading-5 text-warning whitespace-pre-wrap break-words">
          Mermaid 图表渲染失败，已回退显示源码：{conciseError}
        </div>
      )}

      {isEmpty ? (
        <div role="status" className="px-3 py-3 text-xs text-muted-foreground">
          Mermaid 代码块为空，未渲染图表。
        </div>
      ) : displayingSource ? (
        <pre className="overflow-x-auto p-3 text-sm leading-relaxed whitespace-pre font-mono">
          <code className="font-mono text-foreground">{code}</code>
        </pre>
      ) : svgMarkup ? (
        <div
          className="delive-mermaid-diagram flex justify-center overflow-x-auto bg-background/70 p-4 [&_svg]:h-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svgMarkup }}
        />
      ) : (
        <div className="px-3 py-4 text-xs text-muted-foreground">正在渲染 Mermaid 图表…</div>
      )}
    </div>
  )
}

function CodeBlock({ children, className, ...props }: React.HTMLAttributes<HTMLElement>) {
  const [copied, setCopied] = useState(false)
  const match = /language-([\w-]+)/.exec(className || '')
  const language = match?.[1]?.toLowerCase() || ''
  const isInline = !className
  const rawText = extractNodeText(children).replace(/\n$/, '')

  const handleCopy = useCallback(() => {
    void navigator.clipboard.writeText(rawText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [rawText])

  if (isInline) {
    return (
      <code
        className="rounded-md bg-muted px-1.5 py-0.5 text-[0.85em] font-mono text-foreground"
        {...props}
      >
        {children}
      </code>
    )
  }

  if (language === 'mermaid') {
    return <MermaidBlock code={rawText} />
  }

  return (
    <div className="group/code relative my-3 overflow-hidden rounded-lg border border-border bg-muted/50">
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/80 px-3 py-1.5">
        <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          {language || 'code'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-green-500" />
              <span className="text-green-500">Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-sm leading-relaxed">
        <code className={className} {...props}>
          {children}
        </code>
      </pre>
    </div>
  )
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  className = '',
}: MarkdownRendererProps) {
  return (
    <div className={`prose prose-sm dark:prose-invert max-w-none prose-headings:mt-4 prose-headings:mb-2 prose-headings:font-semibold prose-p:my-2 prose-p:leading-relaxed prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-blockquote:my-3 prose-blockquote:border-primary/40 prose-blockquote:text-muted-foreground prose-pre:my-0 prose-pre:bg-transparent prose-pre:p-0 prose-code:before:content-none prose-code:after:content-none prose-table:my-3 prose-th:px-3 prose-th:py-2 prose-td:px-3 prose-td:py-2 ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{
          code: CodeBlock as never,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
})
