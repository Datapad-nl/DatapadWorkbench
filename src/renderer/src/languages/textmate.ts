import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import type { Grammar } from './grammar'
import { tokenize } from './tokenize'

const replace = StateEffect.define<DecorationSet>()
const highlights = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(replace)) return effect.value
    return value.map(transaction.changes)
  },
  provide: field => EditorView.decorations.from(field)
})

export function textmate(grammar: Grammar, grammars: Grammar[], report: (error: string) => void) {
  return [highlights, ViewPlugin.fromClass(class {
    cancel = () => {}
    constructor(view: EditorView) {
      this.schedule(view, 0)
    }
    update(update: ViewUpdate) {
      if (update.docChanged) this.schedule(update.view, 200)
    }
    schedule(view: EditorView, delay: number) {
      this.cancel()
      const timer = setTimeout(() => {
        this.cancel = tokenize({ scope: grammar.scope, grammars, text: view.state.doc.toString() }, result => {
          report(result.error ?? '')
          const marks = result.spans.map(([from, to, style]) => Decoration.mark({ class: style }).range(from, to))
          view.dispatch({ effects: replace.of(Decoration.set(marks)) })
        })
      }, delay)
      this.cancel = () => clearTimeout(timer)
    }
    destroy() { this.cancel() }
  })]
}
