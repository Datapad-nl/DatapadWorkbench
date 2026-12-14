import { useRef, useState } from 'react'
import { searchLanguages, type CatalogLanguage, type GrammarCatalog } from '../../../shared/grammarCatalog'
import { catalogGrammar, needsUpdate } from '../languages/catalog'
import { extensions, parseGrammar, type Grammar } from '../languages/grammar'
import { saveGrammar, useLanguages } from '../languages/storage'
import { tokenize } from '../languages/tokenize'

const button = 'rounded-md border border-line px-2.5 py-1 text-[12px] hover:bg-raised disabled:opacity-50'
const primary = 'rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-ink disabled:opacity-50'

export function LanguageSettings() {
  const { grammars, error: loadError } = useLanguages()
  const file = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<Grammar>()
  const [types, setTypes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [catalog, setCatalog] = useState<GrammarCatalog>()
  const [browsing, setBrowsing] = useState(false)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState('')
  const [notice, setNotice] = useState('')
  const matches = searchLanguages(catalog?.languages ?? [], query)
  const installed = new Map(grammars.map(item => [item.scope, item]))
  const existing = grammars.find(g => g.scope === draft?.scope)

  function edit(item?: Grammar) {
    setError('')
    setDraft(item)
    setTypes(item?.extensions.join(', ') ?? '')
  }

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setNotice('')
    setError('')
    try {
      await action()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
      setPending('')
    }
  }

  async function validateAndSave(next: Grammar) {
    if (!next.extensions.length) throw new Error('Enter at least one file extension.')
    if (installed.get(next.scope)?.source !== next.source) {
      await new Promise<void>((resolve, reject) => {
        tokenize({ scope: next.scope, grammars: [{ ...next, enabled: true }, ...grammars], text: 'sample = "text"\n123' },
          result => result.error ? reject(new Error(result.error)) : resolve())
      })
    }
    await saveGrammar(next)
  }

  async function submit(item: Grammar) {
    await validateAndSave({ ...item, extensions: extensions(types) })
    edit()
  }

  function refresh(browse: boolean) {
    setBrowsing(browse)
    void run(async () => {
      setPending('list')
      const next = await window.workbench.listGrammars()
      setCatalog(next)
      const count = next.languages.filter(item => needsUpdate(item, next.version, installed.get(item.scope))).length
      if (count) setNotice(count === 1 ? '1 update available' : count + ' updates available')
      else if (!browse) setNotice('No updates available.')
    })
  }

  function install(item: CatalogLanguage) {
    if (!catalog) return
    void run(async () => {
      setPending(item.id)
      const previous = installed.get(item.scope)
      const source = await window.workbench.downloadGrammar(catalog.version, item.id)
      const next = catalogGrammar(item, catalog.version, source, previous)
      if (!previous && grammars.some(g => g.enabled && g.extensions.some(ext => next.extensions.includes(ext)))) {
        edit(next)
        setError('Some extensions are already in use. Choose different extensions or disable the other grammar.')
        return
      }
      await validateAndSave(next)
      setNotice(item.name + (previous ? ' updated.' : ' installed.'))
    })
  }

  function updateButton(item: CatalogLanguage) {
    return <button type="button" className={primary} disabled={busy || !!draft || !!loadError}
      onClick={() => install(item)}>{pending === item.id ? 'Updating…' : 'Update'}</button>
  }

  return (
    <div className="space-y-4 text-[12px] text-ink">
      <input hidden ref={file} type="file" accept=".json,.tmLanguage,application/json" onChange={event => {
        const selected = event.target.files?.[0]
        event.target.value = ''
        if (selected) void run(async () => {
          if (selected.size > 4 * 1024 * 1024) throw new Error('Choose a grammar up to 4 MB.')
          edit(parseGrammar(await selected.text()))
        })
      }} />
      {draft ? (
        <form className="space-y-3 rounded-lg border border-line bg-sidebar p-4" onSubmit={event => {
          event.preventDefault()
          void run(() => submit(draft))
        }}>
          <div className="break-all font-medium">{draft.name} <span className="font-mono text-muted">{draft.scope}</span></div>
          <label className="block">File extensions
            <input autoFocus value={types} disabled={busy} placeholder="py, pyw"
              onChange={event => setTypes(event.target.value)}
              className="mt-1 block w-full rounded-md border border-line bg-canvas px-2 py-1.5 font-mono outline-none focus:border-accent" />
          </label>
          <div className="flex items-center gap-2">
            <button type="submit" className={primary} disabled={busy}>{busy ? 'Checking…' : !existing ? 'Add language' : existing.source === draft.source ? 'Save changes' : 'Replace grammar'}</button>
            <button type="button" className={button} disabled={busy} onClick={() => edit()}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={primary} disabled={busy} onClick={() => {
            if (browsing || catalog) {
              setBrowsing(!browsing)
              setError('')
              setNotice('')
            } else refresh(true)
          }}>{browsing ? 'Installed (' + grammars.length + ')' : 'Browse languages'}</button>
          <button type="button" className={button} disabled={busy || !!loadError} onClick={() => file.current?.click()}>Import grammar</button>
          {(browsing || grammars.some(g => g.catalog)) && (
            <button type="button" className={button} disabled={busy} onClick={() => refresh(browsing)}>
              {pending === 'list' ? 'Checking…' : browsing ? 'Refresh' : 'Check for updates'}
            </button>
          )}
        </div>
      )}
      {(error || loadError) && <p role="alert" className="break-words text-danger">{error || loadError}</p>}
      {notice && <p role="status" className="text-accent">{notice}</p>}
      {browsing && !draft ? (
        <div className="space-y-2">
          <input type="search" autoFocus aria-label="Search languages" placeholder="Search by language or extension"
            className="w-full rounded-md border border-line bg-canvas px-3 py-2 outline-none focus:border-accent"
            value={query} onChange={event => setQuery(event.target.value)} />
          {catalog && <>
            <div className="flex justify-between gap-2 text-[11px] text-muted">
              <span>Shiki · {catalog.version}</span>
              <span>{matches.length} of {catalog.languages.length} languages</span>
            </div>
            <div key={query} className="max-h-[42vh] divide-y divide-line overflow-y-auto border-y border-line">
              {matches.length === 0 && <p className="py-4 text-muted">No matches. Try another name or import a grammar.</p>}
              {matches.map(item => {
                const current = installed.get(item.scope)
                return (
                  <div key={item.id} className="flex items-center gap-3 py-2.5 pr-1">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{item.name}</div>
                      <div className="break-words font-mono text-[11px] text-muted">{item.extensions.map(ext => '.' + ext).join(', ')}</div>
                    </div>
                    {needsUpdate(item, catalog.version, current) ? updateButton(item)
                      : current ? <span className="text-muted">{current.enabled ? 'Installed' : 'Disabled'}</span>
                      : <button type="button" className={button} disabled={busy || !!loadError}
                          aria-label={'Install ' + item.name} onClick={() => install(item)}>
                          {pending === item.id ? 'Installing…' : 'Install'}
                        </button>}
                  </div>
                )
              })}
            </div>
            <p className="leading-5 text-muted">Installed languages work offline. For embedded code, install its language too.</p>
          </>}
        </div>
      ) : !draft && <>
      <div className="divide-y divide-line border-t border-line">
        {!grammars.length && <p className="py-3 text-muted">Browse Shiki’s catalogue or import a TextMate JSON file.</p>}
        {grammars.map(item => (
          <div key={item.scope} className="flex flex-wrap items-center gap-2 py-3">
            <div className="min-w-0 flex-1 basis-36 break-words">
              <div className="font-medium">{item.name}</div>
              <div className="mt-1 break-all font-mono text-[11px] text-muted">{item.extensions.map(ext => '.' + ext).join(', ')}</div>
            </div>
            {catalog?.languages.filter(entry => entry.scope === item.scope && needsUpdate(entry, catalog.version, item))
              .map(entry => <div key={entry.id}>{updateButton(entry)}</div>)}
            <label className="flex items-center gap-1.5">
              <input type="checkbox" className="accent-accent" disabled={busy || !!draft} checked={item.enabled}
                onChange={() => void run(() => saveGrammar({ ...item, enabled: !item.enabled }))} />
              Enabled
            </label>
            <button type="button" className={button} disabled={busy || !!draft} onClick={() => edit(item)}>Edit</button>
            <button type="button" className={button} disabled={busy || !!draft} onClick={() => {
              if (confirm('Remove ' + item.name + ' from Workbench?')) void run(() => saveGrammar(item, true))
            }}>Remove</button>
          </div>
        ))}
      </div>
      <p className="leading-5 text-muted">Enabled grammars override built-in highlighting for matching files. Disable a grammar to restore the default.</p>
      </>}
    </div>
  )
}
