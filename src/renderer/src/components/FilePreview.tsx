import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { imageMime, type FileScope } from '../../../shared/explorer'

function LocalImage({ scope, path, alt }: { scope: FileScope; path: string; alt: string }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    let current = true
    window.workbench.readProjectImage(scope, path).then(
      data => { if (current) setSrc(data) },
      () => { if (current) setSrc('') }
    )
    return () => { current = false }
  }, [scope, path])
  return src ? <img src={src} alt={alt} className="my-3 max-w-full" /> : <span>{alt}</span>
}

function relativeImage(documentPath: string, src: string) {
  if (!src || /^(?:[a-z]+:|[/\\])/i.test(src)) return
  const parts = documentPath.split('/').slice(0, -1)
  try {
    for (const part of decodeURIComponent(src.split(/[?#]/)[0]).split('/')) {
      if (part === '..') {
        if (!parts.pop()) return
      } else if (part && part !== '.') parts.push(part)
    }
  } catch { return }
  const path = parts.join('/')
  return imageMime(path) ? path : undefined
}

export function MarkdownPreview({ text, path, scope }: { text: string; path: string; scope: FileScope }) {
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <article className="markdown mx-auto [&_ul]:list-disc [&_ol]:list-decimal [&_li:has(>input)]:list-none [&_blockquote]:border-l-2 [&_blockquote]:border-accent-line [&_blockquote]:pl-3 max-w-3xl px-6 py-5 text-[14px] leading-7 text-ink [overflow-wrap:anywhere] [&_td]:border [&_td]:border-line [&_td]:px-3 [&_th]:border [&_th]:border-line [&_th]:bg-sidebar [&_th]:px-3">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
          a: ({ children, href }) => <span className="text-accent underline" title={href}>{children}</span>,
          img: ({ alt, src }) => {
            const file = relativeImage(path, typeof src === 'string' ? src : '')
            return file ? <LocalImage key={file} path={file} scope={scope} alt={alt || file} />
              : <span className="text-muted">{alt || src}</span>
          }
        }}>{text}</ReactMarkdown>
      </article>
    </div>
  )
}

export function ImagePreview({ src, path }: { src: string; path: string }) {
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 })
  const [zoom, setZoom] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const frame = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState(1)
  useEffect(() => {
    if (!frame.current || !dimensions.width || !dimensions.height) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (width && height) setFit(Math.min(1, width / dimensions.width, height / dimensions.height))
    })
    observer.observe(frame.current)
    return () => observer.disconnect()
  }, [dimensions])
  const scale = zoom ?? fit
  if (failed) return <p role="alert" className="p-4">Could not decode this image.</p>
  const control = 'rounded px-2 py-1 hover:bg-raised disabled:opacity-40 aria-pressed:bg-raised aria-pressed:text-accent'
  return (
    <>
      <div ref={frame} className="flex min-h-0 flex-1 overflow-auto p-4">
        <img src={src} alt={path} onError={() => setFailed(true)}
          onLoad={({ currentTarget }) => setDimensions({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
          className="m-auto h-auto max-w-none shrink-0 object-contain"
          style={zoom ? { width: dimensions.width * zoom } : { maxWidth: '100%', maxHeight: '100%' }} />
      </div>
      <div className="flex flex-wrap items-center justify-center gap-1 border-t border-line bg-sidebar px-3 py-2 tabular-nums">
        <span className="mr-auto text-muted">{dimensions.width} × {dimensions.height} px</span>
        <button className={control} aria-pressed={!zoom} onClick={() => setZoom(null)}>Fit</button>
        <button className={control} disabled={scale <= 0.01} aria-label="Zoom out" onClick={() => setZoom(scale / 2)}>−</button>
        <button className={control} title="Actual size" onClick={() => setZoom(1)}>{Math.round(scale * 100)}%</button>
        <button className={control} disabled={scale >= 8} aria-label="Zoom in" onClick={() => setZoom(Math.min(8, scale * 2))}>+</button>
      </div>
    </>
  )
}
