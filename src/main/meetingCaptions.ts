import type { Clock, Locator, PageDriver } from './meetingJoin'

/**
 * The meeting's live captions: turned on once the bot is in the call, then read from the page about once a second.
 * Each line comes out once, in order, as final when it is done; the line still being spoken comes out as it grows,
 * not final. Nothing stays in the meeting page but the read. No Electron here, so tests drive it with a fake page.
 */

/** Waits after opening the menu, before looking for the captions item. */
const MENU_MS = 1000
/** How long the captions may take to show after the click. */
const SHOW_MS = 5000
const SHOW_POLL_MS = 500
/** How often the captions are read. */
export const READ_MS = 1000
/** A line whose text has not changed for this long is done. */
export const FINAL_MS = 3000

/** One platform's captions: how to turn them on, and where the lines are. Plain CSS for the read. */
export type CaptionsTable = {
  /** The toolbar button that opens the menu with the captions item. */
  more: Locator[]
  /** The menu item that turns the captions on. */
  item: Locator[]
  /** The captions box; it shows once captions are on. */
  container: string
  /** One line in the box, oldest first. */
  line: string
  /** In a line: the speaker's name. */
  author: string
  /** In a line: what was said. */
  text: string
}

/** What one line on the page says. The speaker stays apart from the text everywhere until the transcript. */
export type CaptionText = { speaker: string; text: string }

/** A line as it comes out: `atMs` is when it first showed, by the clock; `final` once it will not change. */
export type CaptionLine = CaptionText & { atMs: number; final: boolean }

export type CaptionsPage = Pick<PageDriver, 'find' | 'click'> & {
  /** The lines in the captions box now, oldest first; null when the box is not there. */
  readCaptions(table: CaptionsTable): Promise<CaptionText[] | null>
}

export type Captions = {
  /** The captions showed; when not, there are no lines and `stop` does nothing. */
  active: boolean
  /** Stops reading; every line not out yet comes out as final. */
  stop(): void
}

/** The page script that reads the lines, run in the page's main world. */
export function readCaptionsScript(table: CaptionsTable): string {
  const css = JSON.stringify({ container: table.container, line: table.line, author: table.author, text: table.text })
  return `((t) => {
  const box = document.querySelector(t.container);
  if (!box) return null;
  const clean = (el) => (el ? el.innerText || el.textContent || '' : '').replace(/\\s+/g, ' ').trim();
  return [...box.querySelectorAll(t.line)].map((el) => ({ speaker: clean(el.querySelector(t.author)), text: clean(el.querySelector(t.text)) })).filter((l) => l.text);
})(${css})`
}

type Entry = CaptionText & { atMs: number; changedAt: number; done: boolean }

/**
 * Where the lines read last (`seen`) carry on in the lines read now: how many of the old ones scrolled out. The
 * rest must be the first lines now, by the same speakers, with the same text unless that line was not done yet
 * (only the newest one is revised in place). The fewest scrolled out wins, so a sentence said twice is a new line
 * and not the old one. When nothing lines up, every old line scrolled out.
 */
function scrolledOut(seen: Entry[], lines: CaptionText[]): number {
  for (let skip = 0; skip < seen.length; skip++) {
    const kept = seen.length - skip
    if (kept > lines.length) continue
    let match = true
    for (let i = 0; i < kept && match; i++) {
      const old = seen[skip + i]
      match = old.speaker === lines[i].speaker && (old.text === lines[i].text || !old.done)
    }
    if (match) return skip
  }
  return seen.length
}

/**
 * Turns what the page shows, read after read, into lines that each come out once. A line is final once a newer
 * line follows it, its text has not changed for `FINAL_MS`, or it scrolled out of the box.
 */
export function trackCaptions(onLine: (line: CaptionLine) => void): {
  update(lines: CaptionText[], now: number): void
  flush(): void
} {
  let seen: Entry[] = []
  const emit = (entry: Entry, final: boolean): void =>
    onLine({ speaker: entry.speaker, text: entry.text, atMs: entry.atMs, final })
  const finish = (entry: Entry): void => {
    if (entry.done) return
    entry.done = true
    emit(entry, true)
  }
  return {
    update: (lines, now) => {
      const skip = scrolledOut(seen, lines)
      for (const entry of seen.slice(0, skip)) finish(entry)
      const kept = seen.slice(skip)
      seen = lines.map((line, index) => {
        const entry = kept[index]
        if (!entry) return { ...line, atMs: now, changedAt: now, done: false }
        if (entry.text !== line.text) {
          entry.text = line.text
          entry.changedAt = now
        }
        return entry
      })
      seen.forEach((entry, index) => {
        if (index < seen.length - 1 || now - entry.changedAt >= FINAL_MS) finish(entry)
      })
      const last = seen.at(-1)
      if (last && !last.done && last.changedAt === now) emit(last, false)
    },
    flush: () => {
      for (const entry of seen) finish(entry)
    }
  }
}

/** Opens the menu and clicks the captions item, once more if the captions did not show. True once they show. */
async function turnOn(page: CaptionsPage, table: CaptionsTable, clock: Clock): Promise<boolean> {
  const container: Locator[] = [{ css: table.container }]
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await page.find(container)) return true
    const more = await page.find(table.more)
    if (!more) {
      await clock.sleep(MENU_MS)
      continue
    }
    await page.click(more)
    await clock.sleep(MENU_MS)
    const item = await page.find(table.item)
    if (!item) {
      // Closes the menu again.
      await page.click(more)
      continue
    }
    await page.click(item)
    for (const until = clock.now() + SHOW_MS; clock.now() < until; ) {
      await clock.sleep(SHOW_POLL_MS)
      if (await page.find(container)) return true
    }
  }
  return false
}

/**
 * Turns the captions on and reads them until stopped. When they do not show, `active` is false and the meeting
 * goes on without them.
 */
export async function startCaptions(
  page: CaptionsPage,
  table: CaptionsTable,
  options: { onLine: (line: CaptionLine) => void; clock: Clock }
): Promise<Captions> {
  const { clock } = options
  if (!(await turnOn(page, table, clock).catch(() => false))) return { active: false, stop: () => {} }
  const tracker = trackCaptions(options.onLine)
  let stopped = false
  void (async () => {
    while (!stopped) {
      const lines = await page.readCaptions(table).catch(() => null)
      if (stopped) break
      // The box gone for a moment, or the page busy: nothing changed.
      if (lines) tracker.update(lines, clock.now())
      await clock.sleep(READ_MS)
    }
  })()
  return {
    active: true,
    stop: () => {
      if (stopped) return
      stopped = true
      tracker.flush()
    }
  }
}
