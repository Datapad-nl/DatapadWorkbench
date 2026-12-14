export type Grammar = {
  scope: string
  name: string
  extensions: string[]
  enabled: boolean
  source: string
  catalog?: { id: string; revision: string; version: string }
}

export function extensions(input: string): string[] {
  const values = input.toLowerCase().split(/[\s,]+/).filter(Boolean).map(s => s.replace(/^\*?\./, ''))
  if (values.some(s => !/^[\w+#-]+(?:\.[\w+#-]+)*$/.test(s))) {
    throw new Error('Enter extensions separated by commas, such as py, pyw.')
  }
  return [...new Set(values)]
}

export function parseGrammar(input: string): Grammar {
  const source = input.replace(/^\uFEFF/, '')
  const raw = JSON.parse(source)
  if (typeof raw?.scopeName !== 'string' || !/^[\w.+-]+$/.test(raw.scopeName) || !Array.isArray(raw.patterns)) {
    throw new Error('Choose a TextMate JSON grammar with scopeName and patterns.')
  }
  const types = Array.isArray(raw.fileTypes) ? raw.fileTypes.filter((s: unknown) => typeof s === 'string') : []
  return {
    scope: raw.scopeName,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : raw.scopeName,
    extensions: extensions(types.filter((s: string) => /^\*?\.?[\w+#-]+(?:\.[\w+#-]+)*$/.test(s)).join(',')),
    enabled: true,
    source
  }
}

export function matchGrammar(grammars: Grammar[], path: string) {
  const file = path.toLowerCase().split('/').pop()!
  let match: Grammar | undefined
  let longest = 0
  for (const grammar of grammars) {
    if (!grammar.enabled) continue
    for (const ext of grammar.extensions) {
      if ((file === ext || file.endsWith('.' + ext)) && ext.length > longest) {
        match = grammar
        longest = ext.length
      }
    }
  }
  return match
}

export type Span = [number, number, string]
export type TokenRequest = { text: string; scope: string; grammars: Grammar[] }
export type TokenResult = { spans: Span[]; error?: string }
