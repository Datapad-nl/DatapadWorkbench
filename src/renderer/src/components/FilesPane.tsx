import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { editorLanguage, imageMime, type ExplorerStatus, type FileEntry, type FileScope } from '../../../shared/explorer'
import type { GitFile } from '../../../shared/types'
import { changeColor, changeLabel, indexChanges, letter } from '../fileStatus'
import { matchGrammar } from '../languages/grammar'
import { useLanguages } from '../languages/storage'
import { Icon, IconButton } from './icons'
import { ReorderGrip } from './ReorderGrip'

import { ImagePreview, MarkdownPreview } from './FilePreview'

const SourceEditor = lazy(() => import('./SourceEditor'))

function StatusMark({ file }: { file: GitFile }) {
  const conflict = file.staged === 'conflict' || file.unstaged === 'conflict'
  return (
    <span className={'ml-auto flex shrink-0 items-center gap-1 font-mono text-[11px] font-semibold ' + changeColor(file)}
      aria-label={changeLabel(file)}>
      {conflict ? 'U' : <>
        {file.staged && <><Icon name="check" size={11} />{letter(file.staged)}</>}
        {letter(file.unstaged)}
      </>}
    </span>
  )
}

type TreeProps = {
  changes: ReturnType<typeof indexChanges>
  scope: FileScope
  selected?: string
  onOpen: (path: string) => void
  revision: number
}

function Folder({ path, ...tree }: TreeProps & { path: string }) {
  const [entries, setEntries] = useState<FileEntry[]>()
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const { scope, revision } = tree
  useEffect(() => {
    let current = true
    setError('')
    window.workbench.listFolder(scope, path).then(
      rows => { if (current) setEntries(rows) },
      reason => { if (current) setError(String(reason)) }
    )
    return () => { current = false }
  }, [scope, path, revision])

  if (error || !entries?.length) {
    return <p className="px-3 py-2 text-muted break-all">{error || (entries ? 'Empty folder' : 'Loading…')}</p>
  }
  return entries.map(({ name, directory }) => {
    const child = path ? path + '/' + name : name
    const file = tree.changes.byPath.get(child)
    const count = directory && tree.changes.folders.get(child)
    const detail = file ? changeLabel(file) : count ? count + ' uncommitted' : ''
    const open = expanded[child] ?? false
    return (
      <div key={child}>
        <button
          title={detail ? child + ' · ' + detail : child}
          aria-expanded={directory ? open : undefined}
          aria-current={tree.selected === child}
          className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left hover:bg-raised aria-current:bg-accent/15 aria-current:text-accent"
          onClick={() => directory ? setExpanded(prev => ({ ...prev, [child]: !open })) : tree.onOpen(child)}
        >
          {directory && <Icon name={open ? 'chevronDown' : 'chevron'} size={12} className="shrink-0 text-muted" />}
          <Icon name={directory ? 'folder' : 'file'} className={directory ? 'shrink-0 text-muted' : 'ml-[18px] shrink-0 text-faint'} />
          <span className={'truncate ' + (file ? changeColor(file) : '')}>{name}</span>
          {file && <StatusMark file={file} />}
          {count && !open && <span className="ml-auto shrink-0 font-mono text-[11px] text-accent"
            aria-label={detail}>{count}</span>}
        </button>
        {directory && open && <div className="ml-3 border-l border-line"><Folder {...tree} path={child} /></div>}
      </div>
    )
  })
}

function ChangedFiles({ files, selected, onOpen, openGit }: {
  files: GitFile[]
  selected?: string
  onOpen: (path: string) => void
  openGit: () => void
}) {
  if (!files.length) return <p className="p-2 text-muted">Working tree clean.</p>
  return (
    <>
      {files.map(file => {
        const { path } = file
        const split = path.lastIndexOf('/')
        const deleted = (file.unstaged ?? file.staged) === 'deleted'
        return (
          <button key={path} aria-current={path === selected}
            title={path + ' · ' + changeLabel(file) + (deleted ? ' · Open Git' : '')}
            onClick={() => deleted ? openGit() : onOpen(path)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-raised aria-current:bg-accent/15">
            <Icon name="file" className="shrink-0 text-muted" />
            <span className="min-w-0">
              <span className={'block truncate ' + changeColor(file) + (deleted ? ' line-through' : '')}>{path.slice(split + 1)}</span>
              {split >= 0 && <span className="block truncate text-[11px] text-muted">{path.slice(0, split)}</span>}
            </span>
            <StatusMark file={file} />
          </button>
        )
      })}
      <p className="px-2 py-2 text-[11px] text-muted">✓ Staged · Hover for details</p>
    </>
  )
}

export function FilesPane({ scope, selected, onOpen, title, close, swap, openGit }: {
  openGit: () => void
  scope: FileScope | null
  selected?: string
  onOpen: (path: string) => void
  title?: string
  close: () => void
  swap?: () => void
}) {
  const [revision, refresh] = useState(0)
  const [status, setStatus] = useState<ExplorerStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [onlyChanges, setOnlyChanges] = useState(false)
  const changes = useMemo(() => indexChanges(status?.files ?? []), [status])
  useEffect(() => {
    if (!scope) return
    let current = true
    void window.workbench.getExplorerStatus(scope).then(next => {
      if (!current) return
      setStatus(next)
      setFailed(false)
    }, () => {
      if (!current) return
      setStatus(null)
      setFailed(true)
    })
    return () => { current = false }
  }, [scope, revision])

  useEffect(() => {
    if (!scope) return
    const sync = () => refresh(n => n + 1)
    const unsubscribe = window.workbench.onGitSnapshot(next => {
      if (next.projectId === scope.projectId && next.chatId === (scope.chatId ?? null)) sync()
    })
    window.addEventListener('focus', sync)
    window.addEventListener('workbench:file-saved', sync)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', sync)
      window.removeEventListener('workbench:file-saved', sync)
    }
  }, [scope])
  return (
    <section className="flex h-full flex-col bg-sidebar text-[12px]">
      <header className="drag flex h-titlebar shrink-0 items-center gap-2 border-b border-line px-3">
        {swap && <ReorderGrip onSwap={swap} label="Reorder panes" />}
        <h1 className="text-[13px] font-semibold">Files</h1>
        <span className="flex-1 truncate text-muted" title={title}>{title}</span>
        <div className="no-drag flex">
          <IconButton icon="retry" label="Refresh files" onClick={() => refresh(n => n + 1)} />
          <IconButton icon="close" label="Close Files" onClick={close} />
        </div>
      </header>
      {failed && <p className="px-3 py-2 text-muted">Git status unavailable.</p>}
      {status && (
        <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1 text-[11px] text-muted">
          <button onClick={openGit} title={'Open Git · ' + (status.branch ?? 'Repository')}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 hover:bg-raised hover:text-ink">
            <Icon name="branch" size={12} className="shrink-0" />
            <span className="truncate">{status.branch ?? 'Git'}</span>
          </button>
          <button aria-pressed={onlyChanges} onClick={() => setOnlyChanges(value => !value)}
            title={onlyChanges ? 'Show all files' : 'Show uncommitted changes'}
            className="flex shrink-0 items-center gap-1.5 rounded px-2 py-1 hover:bg-raised hover:text-ink aria-pressed:bg-accent-soft aria-pressed:text-accent">
            Changes <span className="font-mono">{status.files.length}</span>
          </button>
        </div>
      )}
      {status && onlyChanges && (
        <div className="min-h-0 flex-1 overflow-auto p-2">
          <ChangedFiles files={status.files} selected={selected} onOpen={onOpen} openGit={openGit} />
        </div>
      )}
      <div className={status && onlyChanges ? 'hidden' : 'min-h-0 flex-1 overflow-auto p-2'}>
        {scope ? <Folder changes={changes} path="" scope={scope} revision={revision} selected={selected} onOpen={onOpen} />
          : <p className="p-2 text-muted">Select a project folder.</p>}
      </div>
    </section>
  )
}

type DocumentState = { path: string; original?: string; text: string; error?: string; saving?: boolean; preview?: boolean; image?: string }

export function useFileEditor(scope: FileScope | null) {
  const key = JSON.stringify(scope)
  const [documents, setDocuments] = useState<Record<string, DocumentState | undefined>>({})
  const doc = documents[key]
  const { grammars } = useLanguages()
  const grammar = doc && matchGrammar(grammars, doc.path)
  const language = doc && editorLanguage(doc.path)
  const dirty = doc?.original !== undefined && doc.original !== doc.text
  function update(next?: DocumentState) {
    setDocuments(prev => ({ ...prev, [key]: next }))
  }
  function change(path?: string) {
    if (doc?.saving || (dirty && !confirm('Discard unsaved changes to ' + doc?.path + '?'))) return
    if (!scope || !path) return update()
    const pending = { path, text: '' }
    update(pending)
    function finish(next: DocumentState) {
      setDocuments(prev => prev[key] === pending ? { ...prev, [key]: next } : prev)
    }
    if (imageMime(path)) {
      window.workbench.readProjectImage(scope, path).then(
        image => finish({ ...pending, image }),
        error => finish({ ...pending, error: String(error) })
      )
      return
    }
    window.workbench.editFile(scope, path).then(
      original => finish({ path, original, text: original, preview: editorLanguage(path) === 'Markdown' }),
      error => finish({ ...pending, error: String(error) })
    )
  }
  async function save() {
    if (!scope || !doc || doc.original === undefined || !dirty || doc.saving) return
    update({ ...doc, saving: true })
    try {
      const content = doc.original.includes('\r\n') ? doc.text.replace(/\r?\n/g, '\r\n') : doc.text
      const original = await window.workbench.editFile(scope, doc.path, { original: doc.original, content })
      window.dispatchEvent(new Event('workbench:file-saved'))
      setDocuments(prev => {
        const current = prev[key]
        if (!current) return prev
        const text = current.text === doc.text ? original : current.text
        return { ...prev, [key]: { ...current, original, text, saving: false, error: undefined } }
      })
    } catch (error) {
      setDocuments(prev => ({ ...prev, [key]: { ...doc, ...prev[key], saving: false, error: String(error) } }))
    }
  }
  const editor = doc && (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas text-[12px]" onKeyDown={event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void save()
      }
    }}>
      <div className="flex items-center gap-2 border-b border-line bg-sidebar px-3 py-2">
        <Icon name="file" />
        <span className="flex-1 truncate font-mono" title={doc.path}>{doc.path}</span>
        {doc.original !== undefined && (
          <>
            {dirty && <span className="text-accent" title="Unsaved changes" aria-label="Unsaved">●</span>}
            {language === 'Markdown' ? (
              <div className="flex rounded-md border border-line p-0.5">
                {['Edit', 'Preview'].map(mode => (
                  <button key={mode} aria-pressed={doc.preview === (mode === 'Preview')}
                    className="rounded px-2 py-0.5 text-muted hover:text-ink aria-pressed:bg-raised aria-pressed:text-ink"
                    onClick={() => update({ ...doc, preview: mode === 'Preview' })}>{mode}</button>
                ))}
              </div>
            ) : (grammar || language) && <span className="max-w-[35%] truncate text-muted">{grammar?.name ?? language}</span>}
            <button disabled={!dirty || doc.saving} onClick={save} className="rounded-md bg-accent px-3 py-1 text-accent-ink disabled:opacity-40">
              {doc.saving ? 'Saving…' : 'Save'}
            </button>
          </>
        )}
        <IconButton icon="close" label="Back to chat" onClick={() => change()} />
      </div>
      {doc.error && <p role="alert" className="p-3 break-all">{doc.error}</p>}
      {doc.image ? <ImagePreview key={key + doc.path} src={doc.image} path={doc.path} />
        : doc.preview && scope ? <MarkdownPreview key={key + doc.path} text={doc.text} scope={scope} path={doc.path} />
        : (grammar || language) && doc.original !== undefined ? (
          <Suspense fallback={<p className="p-3 text-muted">Loading editor…</p>}>
            <SourceEditor key={key + doc.path} path={doc.path} value={doc.text} grammar={grammar} grammars={grammars}
              onChange={text => update({ ...doc, text })} />
          </Suspense>
        ) : doc.original !== undefined ? (
        <textarea style={{ fontFamily: "var(--font-mono)" }} key={key + doc.path} aria-label={doc.path} autoFocus spellCheck={false} wrap="off"
          className="min-h-0 w-full flex-1 resize-none overflow-auto p-4 font-mono text-[13px] leading-5 outline-none [tab-size:2]"
          readOnly={doc.saving} value={doc.text} onChange={event => update({ ...doc, text: event.target.value })} />
      ) : !doc.error && <p className="p-3 text-muted">Loading…</p>}
    </div>
  )
  return { editor, selected: doc?.path, onOpen: (path: string) => { if (path !== doc?.path) change(path) } }
}
