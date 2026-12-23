import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { CodexVoiceEvent } from '../shared/types'
import type { VoiceCoordinator } from './voiceCoordinator'

type Receive = (event: CodexVoiceEvent) => void
type Bridge = {
  connect: (receive: Receive, id: string, offer: string, coordinator: VoiceCoordinator) => Promise<string>
  call: (receive: Receive, id: string) => { close(): void } | undefined
  coordinator: VoiceCoordinator
}

// Only the desktop can select a target. No arbitrary IPC or chat history is exposed.
export function mobileVoice(title: string, digest: string, bridge: Bridge) {
  let active: { id: string; receive: Receive } | undefined
  let timer: ReturnType<typeof setTimeout>
  function stop(): void {
    clearTimeout(timer)
    const previous = active
    active = undefined
    if (previous) bridge.call(previous.receive, previous.id)?.close()
  }
  function renew(): void {
    clearTimeout(timer)
    timer = setTimeout(stop, 45000)
  }
  async function start(id: string, offer: string): Promise<string> {
    const receive: Receive = (event) => {
      if (active?.receive === receive && event.type === 'closed') {
        active = undefined
        clearTimeout(timer)
      }
    }
    active = { id, receive }
    renew()
    try {
      return await bridge.connect(receive, id, offer, bridge.coordinator)
    } catch (error) {
      if (active?.receive === receive) stop()
      throw error
    }
  }

  const server = createServer(async (req, res) => {
    const reply = (code: number, data = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1]
    if (req.method !== 'POST' || req.headers.origin || !token ||
      !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(digest, 'hex'))) return reply(401)
    const id = req.headers['x-voice-id']
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return reply(400)
    if (req.url === '/offer') {
      const chunks: Buffer[] = []
      let size = 0
      try {
        for await (const chunk of req) {
          size += chunk.length
          if (size > 65536) return reply(413)
          chunks.push(chunk)
        }
        const offer = Buffer.concat(chunks).toString()
        if (!offer.startsWith('v=0') || !offer.includes('m=audio ')) return reply(400)
        if (active) return reply(409)
        const answer = await start(id, offer)
        return reply(200, { answer, title })
      } catch {
        return reply(503)
      }
    }
    if (active?.id !== id) return reply(404)
    if (req.url === '/end') stop()
    else if (req.url === '/pulse') renew()
    else return reply(404)
    reply(200, { status: bridge.coordinator.describe() })
  })
  server.on('close', stop)
  return server
}
