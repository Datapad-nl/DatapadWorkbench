import { readFile } from 'fs/promises'
import { createRequire } from 'module'
import { homedir } from 'os'
import { dirname, join } from 'path'
import type { ClaudeCliInfo } from '../shared/types'
import { type AgentProcess, forkAgent, hostScriptPath, unpackedPath } from './claudeCli'

const TTL_MS = 60_000
const SIGNED_OUT: ClaudeCliInfo = { signedIn: false, subscription: null, email: null }

const PLATFORM_PACKAGE_BY_TARGET: Record<string, string> = {
  'x86_64-unknown-linux-musl': '@openai/codex-linux-x64',
  'aarch64-unknown-linux-musl': '@openai/codex-linux-arm64',
  'x86_64-apple-darwin': '@openai/codex-darwin-x64',
  'aarch64-apple-darwin': '@openai/codex-darwin-arm64',
  'x86_64-pc-windows-msvc': '@openai/codex-win32-x64',
  'aarch64-pc-windows-msvc': '@openai/codex-win32-arm64'
}

let cached: ClaudeCliInfo | null = null
let cachedAt = 0
let inflight: Promise<ClaudeCliInfo> | null = null

function targetTriple(): string | null {
  const { platform, arch } = process
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : null
  if (!cpu) return null
  if (platform === 'linux' || platform === 'android') return `${cpu}-unknown-linux-musl`
  if (platform === 'darwin') return `${cpu}-apple-darwin`
  if (platform === 'win32') return `${cpu}-pc-windows-msvc`
  return null
}

/**
 * The native Codex binary from its platform package, found the way `@openai/codex/bin/codex.js` finds it.
 * Left unset, the adapter runs that script with its own executable, which in a utility process is Electron.
 */
function codexBinary(require: NodeJS.Require): string | null {
  const triple = targetTriple()
  const pkg = triple ? PLATFORM_PACKAGE_BY_TARGET[triple] : undefined
  if (!triple || !pkg) return null
  try {
    const vendor = join(dirname(require.resolve(`${pkg}/package.json`)), 'vendor')
    return unpackedPath(join(vendor, triple, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex'))
  } catch {
    return null
  }
}

export function bundledCodexBinary(): string | null {
  const require = createRequire(__filename)
  return codexBinary(createRequire(require.resolve('@agentclientprotocol/codex-acp/package.json')))
}

/**
 * Starts the ACP adapter that runs Codex on the user's own ChatGPT sign-in, in a utility process like Claude Code.
 * `extraEnv` holds the secrets of a project's environment: Codex takes no environment per session.
 */
export async function startCodexAdapter(extraEnv?: Record<string, string>): Promise<AgentProcess> {
  const require = createRequire(__filename)
  // The adapter resolves @openai/codex from its own folder.
  const adapterRequire = createRequire(require.resolve('@agentclientprotocol/codex-acp/package.json'))
  const entry = unpackedPath(require.resolve('@agentclientprotocol/codex-acp/dist/index.js'))
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv }
  // Inherited from a shell, it would start the utility process's Electron as plain Node.
  delete env.ELECTRON_RUN_AS_NODE
  const binary = codexBinary(adapterRequire)
  if (binary) env.CODEX_PATH = binary
  // An API key in the environment wins over the ChatGPT sign-in and bills the
  // API account. With a plan signed in, keep the run on the plan.
  const info = await getCodexCliInfo().catch(() => null)
  if (info?.signedIn) {
    delete env.OPENAI_API_KEY
    delete env.CODEX_API_KEY
  }
  return forkAgent(hostScriptPath(), [entry], env, 'Codex')
}

/** What the last probe found, however old. Null until one has finished. */
export function peekCodexCliInfo(): ClaudeCliInfo | null {
  return cached
}

export async function getCodexCliInfo(): Promise<ClaudeCliInfo> {
  if (cached && Date.now() - cachedAt < TTL_MS) return cached
  if (inflight) return inflight
  inflight = probe()
    .then((info) => {
      cached = info
      cachedAt = Date.now()
      return info
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

function authFile(): string {
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json')
}

/** The sign-in Codex keeps in `auth.json`. Only the plan and email leave this function, never a token. */
async function probe(): Promise<ClaudeCliInfo> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(authFile(), 'utf8'))
  } catch {
    return SIGNED_OUT
  }
  if (!raw || typeof raw !== 'object') return SIGNED_OUT
  const auth = raw as { auth_mode?: unknown; tokens?: unknown }
  const tokens = auth.tokens && typeof auth.tokens === 'object' ? (auth.tokens as { id_token?: unknown }) : null
  const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token : ''
  // An API key alone is not a plan sign-in.
  if (!idToken || (typeof auth.auth_mode === 'string' && auth.auth_mode !== 'chatgpt')) return SIGNED_OUT
  const claims = tokenClaims(idToken)
  const account = claims?.['https://api.openai.com/auth']
  const plan =
    account && typeof account === 'object' ? (account as { chatgpt_plan_type?: unknown }).chatgpt_plan_type : null
  return {
    signedIn: true,
    subscription: typeof plan === 'string' && plan ? plan : 'chatgpt',
    email: typeof claims?.email === 'string' ? claims.email : null
  }
}

function tokenClaims(token: string): Record<string, unknown> | null {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
    return claims && typeof claims === 'object' ? (claims as Record<string, unknown>) : null
  } catch {
    return null
  }
}
