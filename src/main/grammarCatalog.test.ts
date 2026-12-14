import { expect, it, vi } from 'vitest'
import { grammarService, parseCatalog } from './grammarCatalog'
import { searchLanguages } from '../shared/grammarCatalog'
import { catalogGrammar, needsUpdate } from '../renderer/src/languages/catalog'

const listing = `export const grammars = [
  {name: 'python', displayName: 'Python', scopeName: 'source.python', hash: 'rev1', aliases: ['py']},
  {name: 'javascript', displayName: 'JavaScript', scopeName: 'source.js', hash: 'rev2', aliases: ['js']},
  {name: '../invalid', scopeName: 'bad'},
]
export const injections = []`
const source = '{"scopeName":"source.python","patterns":[]}'
const languages = parseCatalog(listing)
const python = languages[1]

it('reads data only and searches names, aliases and extensions', () => {
  expect(languages).toHaveLength(2)
  expect(searchLanguages(languages, '*.PY')).toEqual([python])
  expect(searchLanguages(languages, 'PyTh')).toEqual([python])
  expect(searchLanguages(languages, 'mjs')[0].name).toBe('JavaScript')
  expect(() => parseCatalog(listing.replace("'python'", 'someFunction()'))).toThrow()
})

it('pins downloads to a published version and rejects arbitrary paths', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ version: '1.2.3' }))
    .mockResolvedValueOnce(new Response(listing)).mockResolvedValueOnce(new Response(source))
  const service = grammarService(request)
  const { version } = await service.list()
  expect(await service.download(version, 'python')).toBe(source)
  expect(request.mock.calls[2][0]).toBe('https://cdn.jsdelivr.net/npm/tm-grammars@1.2.3/grammars/python.json')
  await expect(service.download(version, '../bad')).rejects.toThrow()
  await expect(service.download('latest', 'python')).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(3)
})

it('updates changed revisions while preserving local preferences', () => {
  const installed = { ...catalogGrammar(python, '1.0.0', source), enabled: false, extensions: ['py3'] }
  expect(needsUpdate(python, '1.0.1', installed)).toBe(false)
  const next = { ...python, revision: 'new' }
  expect(needsUpdate(next, '1.0.1', installed)).toBe(true)
  expect(catalogGrammar(next, '1.0.1', source, installed)).toMatchObject({
    enabled: false, extensions: ['py3'], catalog: { revision: 'new' }
  })
  expect(() => catalogGrammar(next, '1.0.1', source, { ...installed, catalog: undefined })).toThrow()
  expect(() => catalogGrammar(languages[0], '1.0.1', source)).toThrow()
})
