import { Registry, parseRawGrammar, type StateStack } from 'vscode-textmate'
import { createOnigScanner, createOnigString, loadWASM } from 'vscode-oniguruma'
import wasm from 'vscode-oniguruma/release/onig.wasm?inline&url'
import type { Span, TokenRequest, TokenResult } from './grammar'

// Inline the engine so packaged file:// windows need no network access.
const onigLib = loadWASM(Uint8Array.from(atob(wasm.split(',')[1]), c => c.charCodeAt(0)))
  .then(() => ({ createOnigScanner, createOnigString }))

function style(scopes: string[]) {
  for (let i = scopes.length - 1; i > 0; i--) {
    const scope = scopes[i]
    if (/^comment/.test(scope)) return 'text-muted italic'
    if (/^(string|markup.raw)/.test(scope)) return 'text-diff-add'
    if (/^(constant|support.type|entity.name.type)/.test(scope)) return 'text-diff-del'
    if (/^(keyword|storage|markup.heading)/.test(scope)) return 'text-accent font-semibold'
    if (/^(entity|support|variable.language)/.test(scope)) return 'text-accent'
  }
  return ''
}

self.onmessage = async ({ data }: MessageEvent<TokenRequest>) => {
  const registry = new Registry({
    onigLib,
    async loadGrammar(scope) {
      const item = data.grammars.find(g => g.enabled && g.scope === scope)
      return item ? parseRawGrammar(item.source, 'grammar.json') : null
    }
  })
  try {
    const grammar = await registry.loadGrammar(data.scope)
    if (!grammar) throw new Error('Grammar could not be loaded.')
    let stack: StateStack | null = null
    let offset = 0
    const spans: Span[] = []
    for (const line of data.text.split('\n')) {
      const result = grammar.tokenizeLine(line, stack, 100)
      if (result.stoppedEarly || spans.length > 100000) throw new Error('Highlighting limit reached.')
      stack = result.ruleStack
      for (const token of result.tokens) {
        const name = style(token.scopes)
        const end = Math.min(line.length, token.endIndex)
        if (name && end > token.startIndex) spans.push([offset + token.startIndex, offset + end, name])
      }
      offset += line.length + 1
    }
    self.postMessage({ spans } satisfies TokenResult)
  } catch (error) {
    self.postMessage({ error: String(error), spans: [] } satisfies TokenResult)
  } finally {
    registry.dispose()
  }
}
