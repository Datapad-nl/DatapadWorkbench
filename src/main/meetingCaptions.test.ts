import { describe, expect, it } from 'vitest'
import {
  FINAL_MS,
  READ_MS,
  startCaptions,
  trackCaptions,
  type CaptionLine,
  type CaptionsPage,
  type CaptionsTable,
  type CaptionText
} from './meetingCaptions'
import type { Clock, Hit, Locator } from './meetingJoin'

const TABLE: CaptionsTable = {
  more: [{ text: /^more$/i, css: 'button' }],
  item: [{ text: /^captions/i, css: '[role=menuitem]' }],
  container: '[data-tid="closed-caption-renderer-wrapper"]',
  line: '.fui-ChatMessageCompact',
  author: '[data-tid="author"]',
  text: '[data-tid="closed-caption-text"]'
}

const peter = (text: string): CaptionText => ({ speaker: 'Peter Sinke', text })
const ann = (text: string): CaptionText => ({ speaker: 'Ann', text })

/** Feeds the reads one by one, a second apart, and gives what came out as `final speaker: text` or `~ ...`. */
function track(reads: CaptionText[][], options: { flush?: boolean; step?: number } = {}): string[] {
  const out: string[] = []
  const tracker = trackCaptions((line) => out.push(`${line.final ? '' : '~ '}${line.speaker}: ${line.text} @${line.atMs}`))
  reads.forEach((lines, index) => tracker.update(lines, index * (options.step ?? 1000)))
  if (options.flush) tracker.flush()
  return out
}

const finals = (out: string[]): string[] => out.filter((line) => !line.startsWith('~'))

describe('trackCaptions', () => {
  it('follows the newest line as it is revised, and gives it once as final when a newer line follows', () => {
    const out = track([
      [peter('Hai')],
      [peter('Hai goeiedag')],
      [peter('Hai goeiedag.')],
      [peter('Hai goeiedag.'), peter('Ja')],
      [peter('Hai goeiedag.'), peter('Ja Laten we')]
    ])
    expect(out).toEqual([
      '~ Peter Sinke: Hai @0',
      '~ Peter Sinke: Hai goeiedag @0',
      '~ Peter Sinke: Hai goeiedag. @0',
      'Peter Sinke: Hai goeiedag. @0',
      '~ Peter Sinke: Ja @3000',
      '~ Peter Sinke: Ja Laten we @3000'
    ])
  })

  it('gives a line as final once its text stayed the same for 3 seconds', () => {
    const reads = [[peter('Links doen het nog steeds niet.')]]
    for (let at = READ_MS; at <= FINAL_MS; at += READ_MS) reads.push([peter('Links doen het nog steeds niet.')])
    expect(finals(track(reads))).toEqual(['Peter Sinke: Links doen het nog steeds niet. @0'])
    // Not before.
    expect(finals(track(reads.slice(0, -1)))).toEqual([])
  })

  it('keeps lines that scrolled out of the box, in order, and does not give the ones still there again', () => {
    const out = track(
      [
        [peter('one.'), peter('two.'), peter('three')],
        [peter('two.'), peter('three.'), peter('four')],
        [peter('four.'), peter('five')],
        // Everything from before scrolled out: a whole new box.
        [ann('six.'), ann('seven')]
      ],
      { flush: true }
    )
    expect(finals(out)).toEqual([
      'Peter Sinke: one. @0',
      'Peter Sinke: two. @0',
      'Peter Sinke: three. @0',
      'Peter Sinke: four. @1000',
      'Peter Sinke: five @2000',
      'Ann: six. @3000',
      'Ann: seven @3000'
    ])
  })

  it('gives the same sentence said twice as two lines', () => {
    const out = track(
      [[peter('Ja.')], [peter('Ja.'), peter('Ja.')], [peter('Ja.'), peter('Ja.'), ann('Nee.')], [peter('Ja.'), ann('Nee.')]],
      { flush: true }
    )
    expect(finals(out)).toEqual(['Peter Sinke: Ja. @0', 'Peter Sinke: Ja. @1000', 'Ann: Nee. @2000'])
  })

  it('keeps two speakers apart, each line with its own speaker', () => {
    const out = track(
      [
        [peter('Zullen we')],
        [peter('Zullen we beginnen?'), ann('Ja')],
        [peter('Zullen we beginnen?'), ann('Ja, prima.'), peter('Goed')],
        [ann('Ja, prima.'), peter('Goed.'), ann('Ik')]
      ],
      { flush: true }
    )
    expect(finals(out)).toEqual([
      'Peter Sinke: Zullen we beginnen? @0',
      'Ann: Ja, prima. @1000',
      'Peter Sinke: Goed. @2000',
      'Ann: Ik @3000'
    ])
  })
})

function fakeClock(): Clock & { at: number } {
  const clock = {
    at: 0,
    now: () => clock.at,
    sleep: async (ms: number) => {
      clock.at += ms
      // Lets the test and the page take turns.
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  return clock
}

/** A meeting page with the More button, its menu and the captions box, which shows when `onItem` says so. */
function fakePage(options: { onItem: () => boolean; menuItem?: boolean }) {
  const page = {
    on: false,
    menu: false,
    clicks: [] as string[],
    reads: [] as CaptionText[][],
    driver: {
      find: async (locators: Locator[]): Promise<Hit | null> => {
        const hit = (text: string): Hit => ({ x: 1, y: 1, text, disabled: false })
        if (locators === TABLE.more) return hit('More')
        if (locators === TABLE.item) return page.menu && options.menuItem !== false ? hit('Captions') : null
        if (locators[0]?.css === TABLE.container) return page.on ? hit('') : null
        return null
      },
      click: async (target: Hit) => {
        page.clicks.push(target.text)
        if (target.text === 'More') page.menu = !page.menu
        if (target.text === 'Captions') {
          page.menu = false
          page.on = options.onItem()
        }
      },
      readCaptions: async () => (page.on ? (page.reads.shift() ?? null) : null)
    } satisfies CaptionsPage
  }
  return page
}

describe('startCaptions', () => {
  it('turns the captions on from the More menu and reads their lines until stopped', async () => {
    const page = fakePage({ onItem: () => true })
    const lines: CaptionLine[] = []
    page.reads.push([peter('Hai')], [peter('Hai goeiedag.'), ann('Hoi')])
    const captions = await startCaptions(page.driver, TABLE, { onLine: (line) => lines.push(line), clock: fakeClock() })
    expect(captions.active).toBe(true)
    expect(page.clicks).toEqual(['More', 'Captions'])
    await expect.poll(() => lines.length).toBe(3)
    captions.stop()
    expect(lines.filter((line) => line.final).map((line) => [line.speaker, line.text])).toEqual([
      ['Peter Sinke', 'Hai goeiedag.'],
      ['Ann', 'Hoi']
    ])
    captions.stop()
    expect(lines.filter((line) => line.final)).toHaveLength(2)
  })

  it('does not click when the captions are on already', async () => {
    const page = fakePage({ onItem: () => true })
    page.on = true
    const captions = await startCaptions(page.driver, TABLE, { onLine: () => {}, clock: fakeClock() })
    expect(captions.active).toBe(true)
    expect(page.clicks).toEqual([])
    captions.stop()
  })

  it('tries once more, then says the captions are not active', async () => {
    let tries = 0
    const page = fakePage({ onItem: () => ++tries > 5 })
    const captions = await startCaptions(page.driver, TABLE, { onLine: () => {}, clock: fakeClock() })
    expect(captions.active).toBe(false)
    expect(page.clicks).toEqual(['More', 'Captions', 'More', 'Captions'])

    const noItem = fakePage({ onItem: () => true, menuItem: false })
    expect((await startCaptions(noItem.driver, TABLE, { onLine: () => {}, clock: fakeClock() })).active).toBe(false)
    // Each time the menu is closed again.
    expect(noItem.clicks).toEqual(['More', 'More', 'More', 'More'])
    expect(noItem.menu).toBe(false)
  })
})
