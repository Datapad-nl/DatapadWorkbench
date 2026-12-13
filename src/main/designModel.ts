import type { Design } from '../shared/design'

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export async function compileDesign(
  { source, decisions }: Design,
  document = 'Quarterly report\nHighlights and next steps for the coming quarter.'
) {
  if (!source.trim() || source.length > 150000 || decisions.length > 50000 || document.length > 150000)
    throw Error('Check document length or empty DESIGN.md')
  // Google's package exports only ESM. Keep this as a native import in Electron's CommonJS build.
  const { lint, DtcgEmitterHandler } = await import('@google/design.md/linter')
  const { designSystem: s, findings } = lint(source)
  const errors = findings.filter((f) => f.severity === 'error')
  if (errors.length) throw Error(errors.map((f) => f.message).join('\n'))
  const name = s.name?.trim()
  if (!name) throw Error('Give the design system a name in YAML.')
  const tokens = new DtcgEmitterHandler().execute(s)
  if (!tokens.success) throw Error(tokens.error.message)
  const colors = Object.fromEntries(Array.from(s.colors, ([k, v]) => [k, v.hex]))
  const fonts = Object.fromEntries(Array.from(s.typography, ([k, v]) => [k, v.fontFamily || 'sans-serif']))
  const font = (key: string) => (fonts[key] || 'sans-serif').replace(/[^a-zA-Z0-9 ,_-]/g, '')
  const size = (key: string, fallback: number) => {
    const d = s.typography.get(key)?.fontSize
    return d && typeof d === 'object' ? Math.min(96, Math.max(8, d.value * (d.unit === 'rem' ? 16 : 1))) : fallback
  }
  const [title, ...body] = document.split('\n')
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
 @page{size:A4;margin:18mm}
 body{margin:0;padding:24px;color:${colors.ink || '#222'};background:${colors.neutral || '#fff'};font:${size('body-md', 16)}px/1.5 ${font('body-md')};overflow-wrap:anywhere}
 header{border-top:5px solid;padding-top:12px;letter-spacing:1px;font:bold 12px sans-serif;text-transform:uppercase}
 header,h1{color:${colors.primary || '#222'}}
 h1{font: bold ${size('h1', 32)}px/1.12 ${font('h1')};break-after:avoid}
 article{white-space:pre-wrap}
 </style><header>${escapeText(name)}</header><h1>${escapeText(title)}</h1><article>${escapeText(body.join('\n'))}</article>`
  return {
    tokens: tokens.data,
    preview: {
      name,
      colors,
      fonts,
      components: Array.from(s.components, ([key, c]) => {
        const color = (prop: string) => {
          const v = c.properties.get(prop)
          return typeof v === 'object' && v.type === 'color' ? v.hex : undefined
        }
        return { key, background: color('backgroundColor'), color: color('textColor') }
      }),
      issues: findings.filter((f) => f.severity === 'warning').map((f) => f.message),
      html
    }
  }
}
