export type CatalogLanguage = {
  id: string
  name: string
  scope: string
  revision: string
  aliases: string[]
  extensions: string[]
  embedded: string[]
}

export type GrammarCatalog = { version: string; languages: CatalogLanguage[] }

const common = new Map<string, string[]>(Object.entries({
  python: ['py', 'pyw', 'pyi'], javascript: ['js', 'mjs', 'cjs'], typescript: ['ts', 'mts', 'cts'],
  markdown: ['md', 'markdown', 'mdown'], ruby: ['rb', 'rake', 'gemfile'], rust: ['rs'],
  cpp: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'], c: ['c', 'h'], csharp: ['cs'], fsharp: ['fs', 'fsx'],
  'objective-c': ['m'], 'objective-cpp': ['mm'], powershell: ['ps1', 'psm1', 'psd1'],
  shellscript: ['sh', 'bash', 'zsh', 'bashrc', 'zshrc'], docker: ['dockerfile'], make: ['makefile', 'mk'],
  html: ['html', 'htm'], latex: ['latex', 'ltx', 'sty', 'cls'], elixir: ['ex', 'exs'], perl: ['pl', 'pm'],
  haskell: ['hs'], kotlin: ['kt', 'kts'], go: ['go'], scala: ['scala', 'sc'], dart: ['dart'],
  ocaml: ['ml', 'mli'], clojure: ['clj', 'cljs', 'cljc'], lua: ['lua'], erlang: ['erl', 'hrl'],
  zig: ['zig', 'zon'], 'emacs-lisp': ['el'], groovy: ['groovy', 'gradle'],
  dotenv: ['env'], solidity: ['sol'], cmake: ['cmake', 'cmakelists.txt'], gherkin: ['feature'],
  blade: ['blade.php'], razor: ['cshtml', 'razor'], 'angular-ts': ['component.ts'], 'angular-html': ['component.html'],
  'git-commit': ['commit_editmsg', 'merge_msg'], 'git-rebase': ['git-rebase-todo'], 'ts-tags': ['lit.ts'],
  applescript: ['applescript'], bibtex: ['bib'], crystal: ['cr'], haxe: ['hx'], fennel: ['fnl'],
  shaderlab: ['shader'], matlab: ['m', 'matlab'], 'system-verilog': ['sv', 'svh'], verilog: ['v', 'vh'],
  vhdl: ['vhdl', 'vhd'], wasm: ['wat', 'wast'], puppet: ['pp'], purescript: ['purs'], coq: ['v'],
  graphql: ['graphql', 'gql'], diff: ['diff', 'patch'], xml: ['xml', 'xsd'], tex: ['tex'],
  pascal: ['pas', 'pp'], scheme: ['scm'], racket: ['rkt'], smalltalk: ['st'], ada: ['adb', 'ads'],
  'common-lisp': ['lisp', 'lsp'], cobol: ['cob', 'cbl'], jinja: ['jinja', 'jinja2', 'j2']
}))

export function suggestedExtensions(id: string, aliases: string[]) {
  return common.get(id) ?? [...new Set([id, ...aliases].filter(ext => /^[a-z0-9_+-]+$/.test(ext)))]
}

export function searchLanguages(items: CatalogLanguage[], query: string) {
  const term = query.trim().toLowerCase().replace(/^\*?\./, '')
  if (!term) return items
  const exact: CatalogLanguage[] = []
  const partial: CatalogLanguage[] = []
  for (const item of items) {
    const names = [item.name.toLowerCase(), item.id, ...item.aliases, ...item.extensions]
    if (names.includes(term)) exact.push(item)
    else if (names.some(name => name.includes(term))) partial.push(item)
  }
  return [...exact, ...partial]
}
