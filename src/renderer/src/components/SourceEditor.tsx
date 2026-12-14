import { useEffect, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { indentWithTab } from '@codemirror/commands'
import { javascript } from '@codemirror/lang-javascript'
import { markdown } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { editorLanguage } from '../../../shared/explorer'

import type { Grammar } from '../languages/grammar'
import { textmate } from '../languages/textmate'

const syntax = new Compartment()
const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--color-ink)', background: 'var(--color-canvas)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { font: '13px/1.65 var(--font-mono)', overflow: 'auto' },
  '.cm-content': { padding: '12px 0', caretColor: 'var(--color-accent)' },
  '.cm-line': { padding: '0 12px' },
  '.cm-gutters': { background: 'var(--color-sidebar)', color: 'var(--color-muted)', borderColor: 'var(--color-line)' },
  '.cm-activeLine, .cm-activeLineGutter': { background: 'var(--color-accent-soft)' },
  '.cm-cursor': { borderLeftColor: 'var(--color-accent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--color-accent-line)'
  },
  '.cm-panels, .cm-tooltip': { background: 'var(--color-raised)', color: 'var(--color-ink)' }
})

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.heading, tags.tagName], color: 'var(--color-accent)', fontWeight: '600' },
  { tag: [tags.string, tags.regexp, tags.url], color: 'var(--color-diff-add)' },
  { tag: [tags.number, tags.bool, tags.null, tags.typeName], color: 'var(--color-diff-del)' },
  { tag: [tags.function(tags.variableName), tags.propertyName], color: 'var(--color-accent)' },
  { tag: tags.comment, color: 'var(--color-muted)', fontStyle: 'italic' }
])

export default function SourceEditor({ path, value, onChange, grammar, grammars }: {
  grammar?: Grammar
  grammars: Grammar[]
  path: string
  value: string
  onChange: (value: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<EditorView | null>(null)
  const [error, setError] = useState('')
  const initial = useRef(value)
  const change = useRef(onChange)
  change.current = onChange
  useEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      doc: initial.current,
      extensions: [
        basicSetup, theme, syntaxHighlighting(colors), EditorState.tabSize.of(2),
        keymap.of([indentWithTab]), EditorView.contentAttributes.of({ 'aria-label': path }),
        syntax.of([]),
        EditorView.updateListener.of(update => {
          if (update.docChanged) change.current(update.state.doc.toString())
        })
      ]
    })
    editor.current = view
    view.focus()
    return () => view.destroy()
  }, [path])
  useEffect(() => {
    setError('')
    const language = editorLanguage(path)
    const extension = grammar ? textmate(grammar, grammars, setError)
      : language === 'Markdown' ? [markdown(), EditorView.lineWrapping]
      : javascript({ typescript: language === 'TypeScript', jsx: /x$/i.test(path) })
    editor.current?.dispatch({ effects: syntax.reconfigure(extension) })
  }, [path, grammar, grammars])
  return (
    <>
      {error && <p role="alert" className="max-h-20 overflow-auto break-all px-3 py-2 text-muted">Highlighting unavailable. {error}</p>}
      <div ref={host} className="min-h-0 min-w-0 flex-1 overflow-hidden" />
    </>
  )
}
