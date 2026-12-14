import type { CatalogLanguage } from '../../../shared/grammarCatalog'
import { parseGrammar, type Grammar } from './grammar'

export function catalogGrammar(item: CatalogLanguage, version: string, source: string, previous?: Grammar): Grammar {
  const grammar = parseGrammar(source)
  if (grammar.scope !== item.scope) throw new Error('Downloaded grammar does not match the selected language.')
  if (previous && previous.catalog?.id !== item.id) throw new Error('Another grammar already uses this scope.')
  return {
    ...grammar,
    name: item.name,
    extensions: previous?.extensions ?? item.extensions,
    enabled: previous?.enabled ?? true,
    catalog: { id: item.id, revision: item.revision || version, version }
  }
}

export function needsUpdate(item: CatalogLanguage, version: string, installed?: Grammar) {
  return installed?.catalog?.id === item.id && installed.catalog.revision !== (item.revision || version)
}
