import type { Tool } from './tools'
import type { Message, Provider, ToolSpec } from './types'

export function isLocalStudio(provider: Provider): boolean {
  if (provider.backend !== 'chat_completions') return false
  try {
    const { hostname, port } = new URL(provider.baseUrl)
    return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) &&
      (port === '1234' || /lm[ -]?studio/i.test(provider.name))
  } catch {
    return false
  }
}

const SEARCH = 'find_mcp_tools'

// Rank exact names first. Only names are returned, never descriptions from untrusted servers.
function matches(tools: Tool[], query: unknown): Tool[] {
  if (typeof query !== 'string') return []
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  if (!terms.length) return []
  return tools.map((tool) => {
    const name = tool.spec.name.toLowerCase()
    const description = tool.spec.description.toLowerCase()
    const score = terms.reduce((sum, term) =>
      sum + (name === term ? 10 : name.includes(term) ? 3 : description.includes(term) ? 1 : 0), 0)
    return { tool, score }
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, 4).map(item => item.tool)
}

export function discoveryTool(tools: Tool[]): Tool {
  const servers = [...new Set(tools.map(tool => tool.spec.name.split('__')[1]))]
  return {
    spec: {
      name: SEARCH,
      description: `Search and enable external tools by keyword or exact name. Servers: ${servers.join(', ')}. Search again to change tools.`,
      schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
    },
    kind: 'other',
    asks: false,
    hidden: true,
    prepare: input => ({ input, title: 'Find tools', locations: [] }),
    async run(input) {
      const names = matches(tools, input.query).map(tool => tool.spec.name)
      return { content: [{ type: 'text', text: names.length ? 'Enabled: ' + names.join(', ') : 'No matches. Try another keyword.' }] }
    }
  }
}

// Derive the selection from this conversation so subtasks, resumed sessions and compaction stay isolated.
export function requestTools(tools: Tool[], messages: Message[]): ToolSpec[] {
  if (!tools.some(tool => tool.spec.name === SEARCH)) return tools.map(tool => tool.spec)
  const core = tools.filter(tool => !tool.spec.name.startsWith('mcp__'))
  const external = tools.filter(tool => tool.spec.name.startsWith('mcp__'))
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'user' && message.content.some(block => block.type === 'text')) break
    const search = message.content.findLast(block => block.type === 'tool_call' && block.name === SEARCH)
    if (search?.type === 'tool_call') {
      core.push(...matches(external, search.input.query))
      break
    }
  }
  return core.map(tool => tool.spec)
}
