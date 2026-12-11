import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const forked = vi.hoisted(() => ({
  calls: [] as Array<{ script: string; args: string[]; env: NodeJS.ProcessEnv }>
}))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('events')
  const { PassThrough } = await import('stream')
  return {
    app: { getAppPath: () => process.cwd() },
    utilityProcess: {
      fork: (script: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        forked.calls.push({ script, args, env: options.env })
        return Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          postMessage: () => undefined,
          kill: () => true
        })
      }
    }
  }
})

type CodexCli = typeof import('./codexCli')

/** A fresh module each time: the probe keeps its answer for a minute. */
async function load(): Promise<CodexCli> {
  vi.resetModules()
  return import('./codexCli')
}

function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'none' })}.${part(claims)}.signature`
}

let home = ''
const saved = { ...process.env }

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codex-home-'))
  process.env.CODEX_HOME = home
  forked.calls.length = 0
})

afterEach(async () => {
  process.env = { ...saved }
  await rm(home, { recursive: true, force: true })
})

describe('Codex sign-in probe', () => {
  it('reads the plan and email of a ChatGPT sign-in, and no token', async () => {
    const token = idToken({
      email: 'me@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' }
    })
    await writeFile(
      join(home, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: { id_token: token, access_token: 'secret-access', refresh_token: 'secret-refresh', account_id: 'acct' }
      })
    )
    const info = await (await load()).getCodexCliInfo()
    expect(info).toEqual({ signedIn: true, subscription: 'plus', email: 'me@example.com' })
    expect(JSON.stringify(info)).not.toMatch(/secret|signature/)
  })

  it('is signed out with only an API key', async () => {
    await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test', tokens: null }))
    expect((await (await load()).getCodexCliInfo()).signedIn).toBe(false)
  })

  it('is signed out without the file', async () => {
    expect(await (await load()).getCodexCliInfo()).toEqual({ signedIn: false, subscription: null, email: null })
  })

  it('is signed out with a malformed file', async () => {
    await writeFile(join(home, 'auth.json'), '{ not json')
    expect((await (await load()).getCodexCliInfo()).signedIn).toBe(false)
    await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'not-a-jwt' } }))
    // A token that does not decode still means a sign-in, just without plan or email.
    expect(await (await load()).getCodexCliInfo()).toEqual({ signedIn: true, subscription: 'chatgpt', email: null })
  })
})

describe('Codex adapter in a utility process', () => {
  it('keeps a signed-in run on the plan and off plain Node, and runs the native binary', async () => {
    await writeFile(
      join(home, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: idToken({ email: 'me@example.com' }) } })
    )
    process.env.OPENAI_API_KEY = 'sk-test'
    process.env.CODEX_API_KEY = 'sk-test'
    process.env.ELECTRON_RUN_AS_NODE = '1'
    await (await load()).startCodexAdapter({ PROJECT_SECRET: 'x' })
    const call = forked.calls[0]
    expect(call.script).toMatch(/claude-acp-host\.mjs$/)
    expect(call.args[0]).toMatch(/codex-acp[\\/]dist[\\/]index\.js$/)
    expect(call.env.OPENAI_API_KEY).toBeUndefined()
    expect(call.env.CODEX_API_KEY).toBeUndefined()
    expect(call.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(call.env.PROJECT_SECRET).toBe('x')
    expect(call.env.CODEX_PATH).toMatch(/@openai[\\/]codex-[^\\/]+[\\/]vendor[\\/][^\\/]+[\\/]bin[\\/]codex(\.exe)?$/)
  })

  it('leaves an API key alone when not signed in with ChatGPT', async () => {
    process.env.OPENAI_API_KEY = 'sk-test'
    process.env.ELECTRON_RUN_AS_NODE = '1'
    await (await load()).startCodexAdapter()
    expect(forked.calls[0].env.OPENAI_API_KEY).toBe('sk-test')
    expect(forked.calls[0].env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })
})
