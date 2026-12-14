import JSON5 from 'json5'
import { suggestedExtensions, type GrammarCatalog, type CatalogLanguage } from '../shared/grammarCatalog'

const base = 'https://cdn.jsdelivr.net/npm/tm-grammars@'
const validId = /^[a-z0-9][a-z0-9_+-]*$/
const validVersion = /^\d+\.\d+\.\d+$/

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(v => typeof v === 'string') : []
}

export function parseCatalog(source: string): CatalogLanguage[] {
  // Extract only the data array. Never import or execute the remote module.
  const data = /export const grammars\s*=\s*(\[[\s\S]*?\n\])/.exec(source)
  if (!data) throw new Error('Unrecognized Shiki catalogue.')
  const rows: unknown = JSON5.parse(data[1])
  if (!Array.isArray(rows)) throw new Error('Invalid language list.')
  const result: CatalogLanguage[] = []
  for (const row of rows) {
    if (!row || typeof row.name !== 'string' || !validId.test(row.name) ||
        typeof row.scopeName !== 'string') continue
    const aliases = strings(row.aliases)
    result.push({
      id: row.name, name: typeof row.displayName === 'string' ? row.displayName : row.name,
      scope: row.scopeName, revision: typeof row.hash === 'string' ? row.hash : '', aliases, embedded: strings(row.embedded),
      extensions: suggestedExtensions(row.name, aliases)
    })
  }
  if (!result.length) throw new Error('No languages found in the Shiki catalogue.')
  return result.sort((a, b) => a.name.localeCompare(b.name))
}

export function grammarService(request: typeof fetch) {
  async function get(path: string) {
    const response = await request(base + path, {
      signal: AbortSignal.timeout(15000), redirect: 'error', credentials: 'omit', cache: 'no-store'
    })
    if (!response.ok || !response.body) throw new Error('Shiki download failed (' + response.status + ').')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > 4 * 1024 * 1024) {
        await reader.cancel()
        throw new Error('Shiki file exceeds 4 MB.')
      }
      text += decoder.decode(value, { stream: true })
    }
  }

  return {
    async list(): Promise<GrammarCatalog> {
      const { version } = JSON.parse(await get('latest/package.json'))
      if (typeof version !== 'string' || !validVersion.test(version)) throw new Error('Invalid Shiki version.')
      return { version, languages: parseCatalog(await get(version + '/index.js')) }
    },
    async download(version: string, id: string) {
      if (typeof version !== 'string' || !validVersion.test(version) ||
          typeof id !== 'string' || !validId.test(id)) throw new Error('Invalid language or version.')
      return get(version + '/grammars/' + id + '.json')
    }
  }
}
