import { afterEach, describe, expect, it, vi } from 'vitest'

// A frame knows the page it is in, as Electron's does.
vi.mock('electron', () => ({
  webContents: { fromFrame: (frame: { owner?: unknown }) => frame.owner },
  session: {},
  BaseWindow: class {},
  WebContentsView: class {}
}))

import type { WebContents, WebFrameMain } from 'electron'
import type { MeetingFile } from './meetingFiles'
import {
  allowsCapture,
  answerCaptureRequests,
  answerDisplayMedia,
  checksCapture,
  offerShare,
  shareContent,
  shareLoads,
  shareUrl
} from './meetingShare'

type FakeContents = { mainFrame: { owner: FakeContents }; destroyed: boolean; isDestroyed(): boolean }

function contents(): FakeContents {
  const made = { destroyed: false, isDestroyed: () => made.destroyed } as FakeContents
  made.mainFrame = { owner: made }
  return made
}

const as = (fake: FakeContents) => fake as unknown as WebContents
const frameOf = (fake: FakeContents) => fake.mainFrame as unknown as WebFrameMain

const meeting = contents()
const other = contents()

afterEach(() => {
  offerShare(as(meeting), null)
  offerShare(as(other), null)
  vi.useRealTimers()
})

describe('what a meeting page gets when it asks to capture a screen', () => {
  it('is denied when no share page is offered to it', () => {
    expect(answerDisplayMedia(frameOf(meeting))).toBeNull()
    expect(answerDisplayMedia(null)).toBeNull()
  })

  it('is the share page offered to that meeting page, and nothing else', () => {
    const page = contents()
    offerShare(as(meeting), as(page))
    expect(answerDisplayMedia(frameOf(meeting))).toEqual({ video: page.mainFrame })
    // Another page of the session, or a frame of no page, gets nothing.
    expect(answerDisplayMedia(frameOf(other))).toBeNull()
    expect(answerDisplayMedia({} as WebFrameMain)).toBeNull()
    // The share page itself cannot ask for a screen either.
    expect(answerDisplayMedia(frameOf(page))).toBeNull()
  })

  it('is denied again once the offer is taken back or the share page is gone', () => {
    const page = contents()
    offerShare(as(meeting), as(page))
    page.destroyed = true
    expect(answerDisplayMedia(frameOf(meeting))).toBeNull()
    page.destroyed = false
    offerShare(as(meeting), null)
    expect(answerDisplayMedia(frameOf(meeting))).toBeNull()
  })

  it('answers the session only with the share page or a denial: no audio, no screen, no window', () => {
    type Handler = (request: { frame: WebFrameMain | null }, callback: (streams: unknown) => void) => void
    let handler: Handler | null = null
    answerCaptureRequests({ setDisplayMediaRequestHandler: (given: unknown) => void (handler = given as Handler) } as never)
    const answers: unknown[] = []
    const ask = (frame: WebFrameMain | null): void => handler!({ frame }, (streams) => answers.push(streams))
    ask(frameOf(meeting))
    const page = contents()
    offerShare(as(meeting), as(page))
    ask(frameOf(meeting))
    ask(frameOf(other))
    offerShare(as(meeting), null)
    ask(frameOf(meeting))
    expect(answers).toEqual([null, { video: page.mainFrame }, null, null])
  })
})

describe('the permission to capture', () => {
  const capture = { mediaTypes: [] }

  it('is denied without an offer, and for the camera and microphone always', () => {
    expect(allowsCapture(as(meeting), 'media', capture)).toBe(false)
    expect(checksCapture(as(meeting), 'display-capture')).toBe(false)
    offerShare(as(meeting), as(contents()))
    expect(allowsCapture(as(meeting), 'media', { mediaTypes: ['video'] })).toBe(false)
    expect(allowsCapture(as(meeting), 'media', { mediaTypes: ['audio'] })).toBe(false)
    expect(allowsCapture(as(meeting), 'media', {})).toBe(false)
    expect(allowsCapture(as(meeting), 'notifications', capture)).toBe(false)
    expect(allowsCapture(as(meeting), 'openExternal', capture)).toBe(false)
    expect(allowsCapture(as(other), 'media', capture)).toBe(false)
    expect(allowsCapture(null, 'media', capture)).toBe(false)
    expect(checksCapture(as(meeting), 'media')).toBe(false)
    expect(checksCapture(as(other), 'display-capture')).toBe(false)
  })

  it('passes once after the offer, and not again', () => {
    offerShare(as(meeting), as(contents()))
    expect(checksCapture(as(meeting), 'display-capture')).toBe(true)
    expect(allowsCapture(as(meeting), 'display-capture', {})).toBe(true)
    expect(allowsCapture(as(meeting), 'media', capture)).toBe(true)
    expect(allowsCapture(as(meeting), 'media', capture)).toBe(false)
    expect(allowsCapture(as(meeting), 'display-capture', {})).toBe(false)
  })

  it('does not pass when the page asks long after the bot clicked Share', () => {
    vi.useFakeTimers()
    offerShare(as(meeting), as(contents()))
    vi.advanceTimersByTime(10_000)
    expect(allowsCapture(as(meeting), 'media', capture)).toBe(false)
  })
})

describe('what the share page shows', () => {
  const file = (kind: MeetingFile['kind'], mime: string, text: string): MeetingFile => ({ kind, mime, name: `a.${kind}`, bytes: Buffer.from(text) })

  it('serves an HTML file as it is, with nothing loaded from anywhere', () => {
    const { page, file: extra } = shareContent(file('html', 'text/html', '<script>fetch("https://x")</script>'))
    expect(page.body).toEqual(Buffer.from('<script>fetch("https://x")</script>'))
    expect(page.csp).toContain("default-src 'none'")
    expect(page.csp).not.toMatch(/connect-src|https?:|\*/)
    expect(extra).toBeUndefined()
  })

  it('renders Markdown in main, and lets no script in it run', () => {
    const { page } = shareContent(file('markdown', 'text/markdown', '# Plan\n\n<script>alert(1)</script>'))
    expect(String(page.body)).toContain('<h1>Plan</h1>')
    expect(page.csp).toContain("default-src 'none'")
    expect(page.csp).not.toContain('script-src')
  })

  it('shows an image whole in a page of its own, and a PDF as the PDF', () => {
    const image = shareContent(file('image', 'image/png', 'png'))
    expect(String(image.page.body)).toContain('<img src="file"')
    expect(image.file).toMatchObject({ type: 'image/png', body: Buffer.from('png') })
    const pdf = shareContent(file('pdf', 'application/pdf', '%PDF-'))
    // Chromium's PDF viewer does not load under a content security policy.
    expect(pdf.page).toEqual({ body: Buffer.from('%PDF-'), type: 'application/pdf', csp: null })
  })

  it('opens a PDF at the page asked for, at a new address each time', () => {
    const pdf = file('pdf', 'application/pdf', '%PDF-')
    expect(shareUrl(pdf, 1)).toBe('notetaker-share://page/1/#page=1&toolbar=0&navpanes=0&view=Fit')
    expect(shareUrl(pdf, 2, 7)).toBe('notetaker-share://page/2/#page=7&toolbar=0&navpanes=0&view=Fit')
    expect(shareUrl(file('markdown', 'text/markdown', ''), 3, 2)).toBe('notetaker-share://page/3/')
  })

  it('loads nothing from the network or the disk', () => {
    for (const url of ['https://example.com/a.png', 'http://localhost:9333/json', 'ws://x', 'wss://x', 'ftp://x', 'file:///etc/passwd', ' FILE:///x']) {
      expect(shareLoads(url)).toBe(false)
    }
    expect(shareLoads('notetaker-share://page/1/')).toBe(true)
    expect(shareLoads('data:image/png;base64,AAAA')).toBe(true)
  })
})
