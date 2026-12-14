import { describe, expect, it } from 'vitest'
import { extensions, matchGrammar, parseGrammar } from './grammar'

describe('TextMate grammar imports', () => {
  const item = parseGrammar(JSON.stringify({
    scopeName: 'source.test', patterns: [{ match: 'let', name: 'keyword' }],
    fileTypes: ['.TEST', 'test', 'special.test', 'Makefile']
  }))
  it('uses the scope as a fallback name and normalizes file types', () => {
    expect(item.name).toBe('source.test')
    expect(item.extensions).toEqual(['test', 'special.test', 'makefile'])
    expect(extensions('*.TEST, .other test')).toEqual(['test', 'other'])
    expect(matchGrammar([item], 'folder/Makefile')).toBe(item)
    expect(matchGrammar([item], 'folder.test/doc.txt')).toBeUndefined()
  })
  it('uses the longest enabled match', () => {
    const short = { ...item, extensions: ['test'] }
    expect(matchGrammar([short, item], 'file.SPECIAL.test')).toBe(item)
    expect(matchGrammar([{ ...item, enabled: false }, short], 'file.special.test')).toBe(short)
  })
  it('allows missing fileTypes and rejects malformed inputs', () => {
    expect(parseGrammar('{"scopeName":"source.demo","patterns":[]}').extensions).toEqual([])
    expect(() => parseGrammar('{"name":"not a grammar"}')).toThrow()
    expect(() => extensions('path/file')).toThrow()
  })
})
