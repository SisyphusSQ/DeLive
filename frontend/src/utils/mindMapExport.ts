import { throwUserError } from '../utils/userErrors'

function sanitizeFileNameSegment(value: string): string {
  return value
    .trim()
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 80) || 'mindmap'
}

function buildTimestamp(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('')
}

export function buildMindMapExportBaseName(title: string): string {
  return `${sanitizeFileNameSegment(title)}_${buildTimestamp()}`
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _
    })
    .replace(/&#([0-9]+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _
    })
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function extractImageLinkIdsFromHtml(html: string): string[] {
  const ids: string[] = []
  const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  for (const match of html.matchAll(anchorRe)) {
    const rawHref = match[1] ?? match[2] ?? ''
    const href = decodeBasicHtmlEntities(rawHref)
    if (href.startsWith('#image-')) {
      ids.push(href.slice(7))
    }
  }
  return ids
}

export async function validateMarkmapMarkdown(markdown: string): Promise<{ imageLinkIds: string[] }> {
  const trimmed = markdown.trim()
  if (!trimmed) {
    throw new Error('思维导图 Markdown 不能为空')
  }
  const { Transformer } = await import('markmap-lib')
  const transformer = new Transformer()
  const { root } = transformer.transform(trimmed)
  const hasContent = Boolean(root?.content?.trim()) || Boolean(root?.children?.length)
  if (!hasContent) {
    throw new Error('思维导图内容解析为空，请至少提供一个根节点或层级标题')
  }
  const imageLinkIds: string[] = []
  const walk = (node: { content?: string; children?: Array<{ content?: string; children?: unknown[] }> } | undefined) => {
    if (!node) return
    if (typeof node.content === 'string' && node.content.includes('#image-')) {
      imageLinkIds.push(...extractImageLinkIdsFromHtml(node.content))
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child as { content?: string; children?: Array<{ content?: string; children?: unknown[] }> })
      }
    }
  }
  walk(root as { content?: string; children?: Array<{ content?: string; children?: unknown[] }> })
  return { imageLinkIds }
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

function getMindMapCssRules(): string {
  let cssText = ''
  const relevantSelectors = ['.markmap', 'text', 'path', 'line', 'circle', 'foreignObject']

  for (const styleSheet of Array.from(document.styleSheets)) {
    try {
      const rules = Array.from(styleSheet.cssRules || [])
      for (const rule of rules) {
        const selectorText = 'selectorText' in rule
          ? String((rule as CSSStyleRule).selectorText || '')
          : ''
        if (relevantSelectors.some((selector) => selectorText.includes(selector))) {
          cssText += `${rule.cssText}\n`
        }
      }
    } catch (error) {
      console.warn('Failed to read CSS rules for mind map export:', error)
    }
  }

  return cssText
}

function createExportableSvg(svg: SVGSVGElement): {
  markup: string
  width: number
  height: number
} {
  const mainGroup = svg.querySelector('g')
  if (!mainGroup) {
    throwUserError('mindMapSvgNotFound')
  }

  const bbox = mainGroup.getBBox()
  if (bbox.width === 0 || bbox.height === 0) {
    throwUserError('mindMapEmptyDimensions')
  }

  const svgClone = svg.cloneNode(true) as SVGSVGElement
  svgClone.removeAttribute('style')
  svgClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  svgClone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  svgClone.setAttribute('width', String(bbox.width))
  svgClone.setAttribute('height', String(bbox.height))
  svgClone.setAttribute('viewBox', `${bbox.x} ${bbox.y} ${bbox.width} ${bbox.height}`)

  const groupInClone = svgClone.querySelector('g')
  if (groupInClone) {
    groupInClone.removeAttribute('transform')
  }

  const style = document.createElement('style')
  style.textContent = getMindMapCssRules()
  svgClone.insertBefore(style, svgClone.firstChild)

  let serialized = new XMLSerializer().serializeToString(svgClone)
  serialized = serialized
    .replace(/(\w+)?:?xlink=/g, 'xmlns:xlink=')
    .replace(/NS\d+:href/g, 'xlink:href')

  return {
    markup: `<?xml version="1.0" encoding="UTF-8"?>${serialized}`,
    width: bbox.width,
    height: bbox.height,
  }
}

function dataUrlFromSvgMarkup(svgMarkup: string): string {
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svgMarkup)))}`
}

async function blobFromCanvas(canvas: HTMLCanvasElement): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((value) => resolve(value), 'image/png')
  })

  if (blob) {
    return blob
  }

  const dataUrl = canvas.toDataURL('image/png')
  const response = await fetch(dataUrl)
  return response.blob()
}

export function exportMindMapSvg(svg: SVGSVGElement, filenameBase: string): void {
  const { markup } = createExportableSvg(svg)
  const blob = new Blob([markup], { type: 'image/svg+xml;charset=utf-8' })
  triggerDownload(blob, `${filenameBase}.svg`)
}

async function renderSvgMarkupToPngBlob(
  markup: string,
  width: number,
  height: number,
): Promise<Blob> {
  const url = dataUrlFromSvgMarkup(markup)
  const margin = 20
  const scale = 3
  const image = new Image()
  image.decoding = 'async'

  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('Failed to load SVG image'))
    image.src = url
  })

  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil((width + margin * 2) * scale)
  canvas.height = Math.ceil((height + margin * 2) * scale)
  const context = canvas.getContext('2d')

  if (!context) {
    throwUserError('canvasContextUnavailable')
  }

  context.imageSmoothingEnabled = false
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)

  if ('decode' in image && typeof image.decode === 'function') {
    await image.decode()
  }

  context.drawImage(
    image,
    margin * scale,
    margin * scale,
    width * scale,
    height * scale,
  )

  return blobFromCanvas(canvas)
}

export async function exportMindMapPng(
  svg: SVGSVGElement,
  filenameBase: string,
): Promise<void> {
  const { markup, width, height } = createExportableSvg(svg)

  try {
    const pngBlob = await renderSvgMarkupToPngBlob(markup, width, height)
    triggerDownload(pngBlob, `${filenameBase}.png`)
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误'
    throwUserError('pngExportFailed', undefined, message)
  }
}

export async function renderMindMapExportBytes(
  markdown: string,
  format: 'md' | 'svg' | 'png',
): Promise<{ mimeType: string; bytes: Uint8Array }> {
  const trimmed = markdown.trim()
  if (!trimmed) {
    throw new Error('思维导图内容为空，无法导出')
  }
  if (format === 'md') {
    const bytes = new TextEncoder().encode(trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`)
    return { mimeType: 'text/markdown; charset=utf-8', bytes }
  }

  if (typeof document === 'undefined' || !document.body) {
    throw new Error('当前渲染环境不可用，无法导出图片')
  }

  const [{ Transformer }, { Markmap }] = await Promise.all([
    import('markmap-lib'),
    import('markmap-view'),
  ])

  const container = document.createElement('div')
  container.className = 'markmap-container'
  container.style.position = 'fixed'
  container.style.left = '-10000px'
  container.style.top = '-10000px'
  container.style.width = '1440px'
  container.style.height = '960px'
  container.style.visibility = 'hidden'
  container.style.pointerEvents = 'none'

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('width', '1440')
  svg.setAttribute('height', '960')
  svg.style.width = '1440px'
  svg.style.height = '960px'
  container.appendChild(svg)
  document.body.appendChild(container)

  let instance: { setData: (data: unknown) => Promise<void>; fit: () => Promise<void>; destroy: () => void } | null = null
  try {
    const transformer = new Transformer()
    const { root } = transformer.transform(trimmed)
    instance = Markmap.create(svg, {
      color: () => '#2563eb',
      autoFit: false,
      duration: 0,
      fitRatio: 0.95,
      maxWidth: 280,
      initialExpandLevel: -1,
      paddingX: 14,
      spacingVertical: 8,
      embedGlobalCSS: true,
    }) as { setData: (data: unknown) => Promise<void>; fit: () => Promise<void>; destroy: () => void }

    await instance.setData(root)
    await instance.fit()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

    const { markup, width, height } = createExportableSvg(svg)
    if (format === 'svg') {
      return {
        mimeType: 'image/svg+xml; charset=utf-8',
        bytes: new TextEncoder().encode(markup),
      }
    }

    const pngBlob = await renderSvgMarkupToPngBlob(markup, width, height)
    const buffer = await pngBlob.arrayBuffer()
    return {
      mimeType: 'image/png',
      bytes: new Uint8Array(buffer),
    }
  } finally {
    instance?.destroy()
    container.remove()
  }
}
