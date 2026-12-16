import { BaseWindow, WebContentsView, session, webContents, type WebContents, type WebFrameMain } from 'electron'
import { markdownPage } from './fileViewPage'
import type { MeetingFile } from './meetingFiles'
import type { Clock, Locator, PageDriver } from './meetingJoin'

/**
 * What the Notetaker shows in a meeting besides the chat: another picture on its camera, and a file on its shared
 * screen. The screen it shares is never the user's: it is a hidden page of our own that shows the file, and the
 * meeting page's request to capture a screen is answered with that page or not at all.
 *
 * The file is untrusted, as is the page that shows it: sandboxed, no preload, a session of its own that reaches no
 * network and no file, every permission denied, no navigation and no new windows.
 */

const PARTITION = 'notetaker-share'
const SCHEME = 'notetaker-share'
const SIZE = { width: 1280, height: 720 }
/** How long Teams may take to show that the bot is sharing, after the click on Share. */
const SHARE_WAIT_MS = 10_000
const SHARE_POLL_MS = 500

/** Registered before the app is ready: Chromium's PDF viewer loads only from a standard scheme. */
export function meetingShareSchemePrivilege(): {
  scheme: string
  privileges: { standard: boolean; secure: boolean; stream: boolean }
} {
  return { scheme: SCHEME, privileges: { standard: true, secure: true, stream: true } }
}

// ---- What the meeting page may capture

/** The share page a meeting page may capture, and until when its one request to capture is let through. */
type Offer = { page: WebContents; armedUntil: number }

const offers = new Map<WebContents, Offer>()

/**
 * Offers `page` to the meeting page as the screen to share, and lets its next request to capture through, once,
 * within the time Teams gets to start the share. Null takes the offer back.
 */
export function offerShare(meeting: WebContents, page: WebContents | null): void {
  if (page) offers.set(meeting, { page, armedUntil: Date.now() + SHARE_WAIT_MS })
  else offers.delete(meeting)
}

/**
 * Whether a permission request of the meeting page is let through: only its one request to capture a screen after
 * the bot itself clicked Share. Electron asks for `media` with no media types then; with types it is the camera or
 * the microphone, which stay denied. Letting it through opens nothing yet: what is captured is `answerDisplayMedia`.
 */
export function allowsCapture(contents: WebContents | null, permission: string, details: unknown): boolean {
  const offer = contents ? offers.get(contents) : undefined
  const types = (details as { mediaTypes?: unknown } | null)?.mediaTypes
  if (!offer || Date.now() >= offer.armedUntil) return false
  // Asks for no device, and gets no further than `answerDisplayMedia` either.
  if (permission === 'display-capture') return true
  if (permission !== 'media' || !Array.isArray(types) || types.length > 0) return false
  offer.armedUntil = 0
  return true
}

/** Whether the meeting page is told it may ask to capture: only while a share page is offered to it. */
export function checksCapture(contents: WebContents | null, permission: string): boolean {
  return permission === 'display-capture' && contents !== null && offers.has(contents)
}

/**
 * The answer to a page's getDisplayMedia: the share page offered to the meeting page that asks, and nothing else.
 * Never a screen or a window. Null, which denies, when no share page is offered to it.
 */
export function answerDisplayMedia(frame: WebFrameMain | null): { video: WebFrameMain } | null {
  const requester = frame ? webContents.fromFrame(frame) : undefined
  const offer = requester ? offers.get(requester) : undefined
  if (!offer || offer.page.isDestroyed()) return null
  return { video: offer.page.mainFrame }
}

/** Makes `answerDisplayMedia` the session's only answer to a page that asks to capture a screen. */
export function answerCaptureRequests(ses: Pick<Electron.Session, 'setDisplayMediaRequestHandler'>): void {
  ses.setDisplayMediaRequestHandler((request, callback) => callback(answerDisplayMedia(request.frame)))
}

// ---- The share page

/** Scripts of an HTML file run, as in a browser, but nothing is fetched. Markdown may hold raw HTML: no script. */
const HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:"
const PAGE_CSP = `default-src 'none'; style-src 'unsafe-inline'; img-src data: ${SCHEME}:`

const IMAGE_PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><style>html, body { margin: 0; height: 100%; background: #16181d; } img { width: 100%; height: 100%; object-fit: contain; }</style></head><body><img src="file" alt=""></body></html>'

type Served = { body: string | Buffer; type: string; csp: string | null }

/** What the share page's scheme serves: the page, and for an image its file. All from memory. */
export function shareContent(file: MeetingFile): { page: Served; file?: Served } {
  if (file.kind === 'pdf') return { page: { body: file.bytes, type: file.mime, csp: null } }
  if (file.kind === 'html') return { page: { body: file.bytes, type: 'text/html; charset=utf-8', csp: HTML_CSP } }
  if (file.kind === 'markdown') {
    const html = markdownPage(file.name, file.bytes.toString('utf8'), 0)
    return { page: { body: html, type: 'text/html; charset=utf-8', csp: PAGE_CSP } }
  }
  return {
    page: { body: IMAGE_PAGE, type: 'text/html; charset=utf-8', csp: PAGE_CSP },
    file: { body: file.bytes, type: file.mime, csp: PAGE_CSP }
  }
}

/** The address the share page loads. A PDF opens at `page`, whole and without the viewer's toolbar. */
export function shareUrl(file: MeetingFile, count: number, page = 1): string {
  return `${SCHEME}://page/${count}/${file.kind === 'pdf' ? `#page=${page}&toolbar=0&navpanes=0&view=Fit` : ''}`
}

/** Whether the share page's session may load `url`: nothing from the network, and no file. */
export function shareLoads(url: string): boolean {
  return !/^(https?|wss?|ftp|file):/i.test(url.trim())
}

let shown: ReturnType<typeof shareContent> | null = null
let count = 0
let sessionReady = false

function shareSession(): Electron.Session {
  const ses = session.fromPartition(PARTITION)
  if (sessionReady) return ses
  sessionReady = true
  ses.setPermissionCheckHandler(() => false)
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !shareLoads(details.url) }))
  ses.on('will-download', (event) => event.preventDefault())
  ses.protocol.handle(SCHEME, (request) => {
    const served = new URL(request.url).pathname.endsWith('/file') ? shown?.file : shown?.page
    if (!served) return new Response('', { status: 404 })
    const body = typeof served.body === 'string' ? served.body : new Uint8Array(served.body)
    return new Response(body, {
      headers: {
        'Content-Type': served.type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        ...(served.csp ? { 'Content-Security-Policy': served.csp } : {})
      }
    })
  })
  return ses
}

export type SharePage = {
  contents: WebContents
  /** Shows the file in place of what was there: a PDF at `page`, Markdown and HTML scrolled `page` screens down. */
  show(file: MeetingFile, page?: number): Promise<void>
  close(): void
}

/** Opens the hidden page whose picture the bot shares. Parked like the meeting view: shown, so it paints, and invisible. */
export function openSharePage(): SharePage {
  const window = new BaseWindow({
    ...SIZE,
    useContentSize: true,
    show: false,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    opacity: 0
  })
  window.setIgnoreMouseEvents(true)
  if (process.platform === 'darwin') {
    window.setHiddenInMissionControl(true)
    window.excludedFromShownWindowsMenu = true
  }
  window.showInactive()
  const view = new WebContentsView({
    webPreferences: {
      session: shareSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false
    }
  })
  window.contentView.addChildView(view)
  view.setBounds({ x: 0, y: 0, ...SIZE })
  const contents = view.webContents
  contents.setAudioMuted(true)
  // No way out for a script either: without a proxy WebRTC sends nothing.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // The page only ever shows what main loads in it.
  contents.on('will-navigate', (event) => event.preventDefault())
  contents.on('will-redirect', (event) => event.preventDefault())
  return {
    contents,
    show: async (file, page = 1) => {
      shown = shareContent(file)
      await contents.loadURL(shareUrl(file, ++count, page))
      if (file.kind === 'markdown' || file.kind === 'html') {
        await contents.executeJavaScript(`window.scrollTo(0, ${page - 1} * window.innerHeight * 0.9)`).catch(() => undefined)
      }
    },
    close: () => {
      shown = null
      if (!contents.isDestroyed()) contents.close()
      if (!window.isDestroyed()) window.destroy()
    }
  }
}

// ---- The bot's picture and screen in the call

/** The Share button of the meeting's toolbar, and the control that stops the share, there while the bot shares. */
export type MeetingShareTable = { open: Locator[]; stop: Locator[] }

/** The picture and the shared screen of the bot in the meeting it is in. */
export type MeetingStage = {
  /** Shows the image on the bot's camera until the meeting ends; null shows the picture from Settings again. */
  setPicture(file: MeetingFile | null): Promise<void>
  /** Shares the file on the bot's screen, in place of what it shared before. */
  share(file: MeetingFile, page?: number): Promise<void>
  stopShare(): Promise<void>
}

const NOT_IN_MEETING = 'The bot is not in the meeting any more.'

/**
 * The bot's picture and shared screen for one meeting. `camera` puts a picture, as a data URL, on the camera, and
 * is null when the camera is off; `offer` hands the share page to the meeting page, or takes it back. `close`
 * stops the share for good, as when the bot leaves: the share page is closed, and nothing is shown after it.
 */
export function meetingStage(options: {
  table: MeetingShareTable
  page: PageDriver
  clock: Clock
  camera: { settings: string; show(dataUrl: string): void } | null
  openPage(): SharePage
  offer(page: SharePage | null): void
}): MeetingStage & { close(): void } {
  const { table, page, clock } = options
  let sharing: SharePage | null = null
  let over = false
  const drop = (): void => {
    options.offer(null)
    sharing?.close()
    sharing = null
  }
  return {
    setPicture: async (file) => {
      if (over) throw new Error(NOT_IN_MEETING)
      if (!options.camera) throw new Error('Your camera is off in this meeting: the user has set no picture for you in Settings.')
      options.camera.show(file ? `data:${file.mime};base64,${file.bytes.toString('base64')}` : options.camera.settings)
    },
    share: async (file, pageNumber) => {
      if (over) throw new Error(NOT_IN_MEETING)
      const shared = (sharing ??= options.openPage())
      try {
        await shared.show(file, pageNumber)
      } catch (error) {
        console.error('Notetaker: could not show the file to share', error)
        drop()
        throw new Error(`${file.name} could not be shown.`)
      }
      if (over) throw new Error(NOT_IN_MEETING)
      // Sharing already: the page now shows the new file.
      if (await page.find(table.stop)) return
      const button = await page.find(table.open)
      if (!button || button.disabled) {
        drop()
        throw new Error('The meeting has no Share button the bot can use: the organiser may not let guests share.')
      }
      if (over) throw new Error(NOT_IN_MEETING)
      options.offer(shared)
      await page.click(button)
      for (const until = clock.now() + SHARE_WAIT_MS; clock.now() < until; ) {
        await clock.sleep(SHARE_POLL_MS)
        if (await page.find(table.stop)) return
      }
      drop()
      throw new Error('Teams did not start the share: the organiser may not let guests share.')
    },
    stopShare: async () => {
      if (over) throw new Error(NOT_IN_MEETING)
      if (!sharing) throw new Error('You are not sharing anything.')
      const stop = await page.find(table.stop)
      if (stop) await page.click(stop)
      // Closing the page ends the capture, also when Teams showed no control to stop it.
      drop()
    },
    close: () => {
      over = true
      drop()
    }
  }
}
