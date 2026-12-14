import { get, set } from 'idb-keyval'
import { useSyncExternalStore } from 'react'
import type { Grammar } from './grammar'

const key = 'workbench.textmate.v1'
const listeners = new Set<() => void>()
let snapshot: { grammars: Grammar[]; error?: string } = { grammars: [] }
function publish(next: typeof snapshot) {
  snapshot = next
  for (const listener of listeners) listener()
}
const ready = get<Grammar[]>(key).then(
  grammars => publish({ grammars: grammars ?? [] }),
  () => publish({ grammars: [], error: 'Could not load saved languages.' })
)

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useLanguages() {
  return useSyncExternalStore(subscribe, () => snapshot)
}

export async function saveGrammar(item: Grammar, remove = false) {
  await ready
  if (snapshot.error) throw new Error(snapshot.error)
  const grammars = snapshot.grammars.filter(g => g.scope !== item.scope)
  if (!remove) {
    const clash = grammars.find(g => item.enabled && g.enabled && g.extensions.some(ext => item.extensions.includes(ext)))
    if (clash) throw new Error('An extension is already enabled for ' + clash.name + '. Disable it or change the extensions.')
    grammars.unshift(item)
  }
  await set(key, grammars)
  publish({ grammars })
}
