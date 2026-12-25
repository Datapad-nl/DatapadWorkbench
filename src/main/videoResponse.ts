import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { mediaExtension } from '../shared/media'

// Chromium requests individual byte ranges for metadata and seeks.
export async function videoResponse(file: string, request: Request): Promise<Response> {
  const { size } = await stat(file)
  const ext = mediaExtension(file)
  const headers = new Headers({
    'Content-Type': ext === 'mov' ? 'video/quicktime' : `video/${ext}`,
    'Accept-Ranges': 'bytes'
  })
  let start = 0
  let end = size - 1
  const range = request.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/i)
  if (range) {
    if (range[1]) {
      start = Number(range[1])
      if (range[2]) end = Math.min(end, Number(range[2]))
    } else {
      start = Math.max(0, size - Number(range[2]))
    }
    if (start > end) {
      headers.set('Content-Range', `bytes */${size}`)
      return new Response(null, { status: 416, headers })
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  headers.set('Content-Length', String(end - start + 1))
  let body: ReadableStream<Uint8Array> | null = null
  if (size && request.method !== 'HEAD') {
    const stream = createReadStream(file, { start, end, signal: request.signal })
    body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>
  }
  return new Response(body, { status: range ? 206 : 200, headers })
}
