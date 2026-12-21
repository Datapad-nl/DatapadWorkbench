import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/nowhere' } }))

import {
  ALONE_MS,
  JOIN_TABLES,
  JoinError,
  LOBBY_MS,
  OVERTIME_MS,
  USER_GONE_MS,
  USER_MS,
  USER_UNSEEN,
  allowedMeetingUrl,
  findScript,
  guestName,
  participantCount,
  postMeetingChat,
  readRoster,
  readRosterNames,
  runJoinSteps,
  watchMeeting,
  watchUser,
  type Clock,
  type Hit,
  type Locator,
  type PageDriver,
  type UserWatch
} from './meetingJoin'
import type { MeetingFile } from './meetingFiles'
import { meetingStage, type SharePage } from './meetingShare'

const TEAMS = JOIN_TABLES.teams!

function fakeClock(start = 0): Clock & { at: number } {
  const clock = {
    at: start,
    now: () => clock.at,
    sleep: async (ms: number) => {
      clock.at += ms
    }
  }
  return clock
}

/**
 * A page as a set of controls that show, each a locator list of the table. `click` runs what the page does then.
 * Every click and typed text is logged by the control's name.
 */
function fakePage(controls: Record<string, Locator[]>) {
  const names = new Map(Object.entries(controls).map(([name, locators]) => [locators, name]))
  const page = {
    shown: new Set<string>(),
    disabled: new Set<string>(),
    texts: {} as Record<string, string>,
    log: [] as string[],
    onClick: {} as Record<string, () => void>,
    onType: (_text: string) => {},
    driver: {
      find: async (locators: Locator[]) => {
        const name = names.get(locators)
        if (!name || !page.shown.has(name)) return null
        return { x: 1, y: 1, text: page.texts[name] ?? name, disabled: page.disabled.has(name) }
      },
      click: async (hit: Hit) => {
        page.log.push(`click ${hit.text}`)
        page.onClick[hit.text]?.()
      },
      type: async (hit: Hit, text: string) => {
        page.log.push(`type ${hit.text} ${text}`)
        page.onType(text)
      }
    } satisfies PageDriver,
    show: (...shown: string[]) => {
      page.shown = new Set(shown)
    }
  }
  return page
}

function teamsPage() {
  return fakePage({
    launcher: TEAMS.through[0].locators,
    devices: TEAMS.through[1].locators,
    name: TEAMS.nameInput,
    join: TEAMS.joinNow,
    video: TEAMS.cameraOff,
    mute: TEAMS.micOff,
    audio: TEAMS.audio,
    lobby: TEAMS.lobby,
    leave: TEAMS.leave,
    failed: TEAMS.failed,
    ended: TEAMS.ended,
    removed: TEAMS.removed,
    people: TEAMS.participants
  })
}

/** The Teams chat panel: the Chat button opens it; the compose box reads as its label when empty. */
function chatPage() {
  const page = fakePage({ open: TEAMS.chat.open, compose: TEAMS.chat.compose })
  page.texts.open = 'Chat'
  page.texts.compose = 'Type a message'
  page.onClick.Chat = () => page.show('open', 'compose')
  page.onType = (text) => {
    page.texts.compose = text
  }
  const sends = { on: true }
  const driver = {
    ...page.driver,
    press: async (key: 'Enter') => {
      page.log.push(`press ${key}`)
      if (sends.on) page.texts.compose = 'Type a message'
    }
  }
  return { page, driver, sends }
}

describe('postMeetingChat', () => {
  it('opens the chat panel, types the text in the box, presses Enter and sees the box empty', async () => {
    const { page, driver } = chatPage()
    page.show('open')
    await postMeetingChat(TEAMS.chat, driver, 'Notetaker: "list the actions" – working on it.', fakeClock())
    expect(page.log).toEqual(['click Chat', 'type Type a message Notetaker: "list the actions" – working on it.', 'press Enter'])
  })

  it('uses the box when the panel is open', async () => {
    const { page, driver } = chatPage()
    page.show('open', 'compose')
    await postMeetingChat(TEAMS.chat, driver, 'Done.', fakeClock())
    expect(page.log).toEqual(['type Type a message Done.', 'press Enter'])
  })

  it('throws when the text stays in the box', async () => {
    const { page, driver, sends } = chatPage()
    sends.on = false
    page.show('open', 'compose')
    await expect(postMeetingChat(TEAMS.chat, driver, 'Done.', fakeClock())).rejects.toThrow('stayed in the chat box')
  })

  it('throws when there is no Chat button, or the panel does not open', async () => {
    const none = chatPage()
    await expect(postMeetingChat(TEAMS.chat, none.driver, 'Done.', fakeClock())).rejects.toThrow('no Chat button')
    const stuck = chatPage()
    stuck.page.show('open')
    stuck.page.onClick.Chat = () => {}
    await expect(postMeetingChat(TEAMS.chat, stuck.driver, 'Done.', fakeClock())).rejects.toThrow('did not open')
    expect(stuck.page.log).toEqual(['click Chat'])
  })
})

describe('guestName', () => {
  it('keeps only what Teams takes from a guest', () => {
    expect(guestName("Ann Smith's Notetaker (AI) 🤖", 'teams')).toBe("Ann Smith's Notetaker AI")
    expect(guestName('Zoë Ö-Brien_2 @work.nl', 'teams')).toBe('Zoë Ö-Brien_2 @work.nl')
    expect(guestName('<>!!', 'teams')).toBe('Notetaker')
  })

  it('only tidies the spaces for Meet', () => {
    expect(guestName('  Ann  (AI) ', 'meet')).toBe('Ann (AI)')
  })
})

describe('allowedMeetingUrl', () => {
  it('lets the meeting page stay on its own platform over https', () => {
    expect(allowedMeetingUrl('teams', 'https://teams.microsoft.com/l/meetup-join/x')).toBe(true)
    expect(allowedMeetingUrl('teams', 'https://teams.live.com/meet/1')).toBe(true)
    expect(allowedMeetingUrl('teams', 'https://login.microsoftonline.com/common/oauth2')).toBe(true)
  })

  it('blocks other hosts, Google Meet, http and app links', () => {
    expect(allowedMeetingUrl('teams', 'http://teams.microsoft.com/x')).toBe(false)
    expect(allowedMeetingUrl('teams', 'https://teams.microsoft.com.evil.com/x')).toBe(false)
    expect(allowedMeetingUrl('teams', 'https://meet.google.com/abc-defg-hij')).toBe(false)
    expect(allowedMeetingUrl('teams', 'msteams:/l/meetup-join/x')).toBe(false)
    expect(allowedMeetingUrl('meet', 'https://meet.google.com/abc-defg-hij')).toBe(false)
    expect(allowedMeetingUrl('meet', 'not a url')).toBe(false)
  })
})

describe('participantCount', () => {
  it('reads the badge or the button text', () => {
    expect(participantCount('2')).toBe(2)
    expect(participantCount('12 People')).toBe(12)
    expect(participantCount('People')).toBeNull()
  })
})

describe('runJoinSteps', () => {
  it('goes through the launcher, the device dialog and the pre-join screen, then waits in the lobby', async () => {
    const page = teamsPage()
    const clock = fakeClock()
    let lobbies = 0
    page.show('launcher')
    page.onClick.launcher = () => page.show('devices')
    page.onClick.devices = () => {
      page.show('name', 'join', 'video', 'mute', 'audio')
      page.disabled.add('join')
    }
    page.onType = () => page.disabled.delete('join')
    page.onClick.video = () => page.shown.delete('video')
    page.onClick.mute = () => page.shown.delete('mute')
    page.onClick.audio = () => page.shown.delete('audio')
    page.onClick.join = () => page.show('lobby', 'join')
    // Let in after a minute.
    const sleep = clock.sleep
    clock.sleep = async (ms) => {
      await sleep(ms)
      if (page.shown.has('lobby') && clock.at > 60_000) page.show('leave')
    }
    await runJoinSteps(TEAMS, page.driver, {
      name: 'Ann Notetaker',
      onLobby: () => lobbies++,
      clock
    })
    expect(page.log).toEqual(['click launcher', 'click devices', 'type name Ann Notetaker', 'click video', 'click mute', 'click audio', 'click join'])
    expect(lobbies).toBe(1)
  })

  it('keeps the camera on when it shows the picture, and still turns the microphone off', async () => {
    const page = teamsPage()
    page.show('name', 'join', 'video', 'mute')
    page.onClick.video = () => page.shown.delete('video')
    page.onClick.mute = () => page.shown.delete('mute')
    page.onClick.join = () => page.show('leave')
    await runJoinSteps(TEAMS, page.driver, {
      name: 'N',
      camera: true,
      onLobby: () => {},
      clock: fakeClock()
    })
    expect(page.log).toEqual(['type name N', 'click mute', 'click join'])

    const off = teamsPage()
    off.show('name', 'join', 'video', 'mute')
    off.onClick.video = () => off.shown.delete('video')
    off.onClick.mute = () => off.shown.delete('mute')
    off.onClick.join = () => off.show('leave')
    await runJoinSteps(TEAMS, off.driver, {
      name: 'N',
      camera: false,
      onLobby: () => {},
      clock: fakeClock()
    })
    expect(off.log).toEqual(['type name N', 'click video', 'click mute', 'click join'])
  })

  it('joins straight in when the page lets it', async () => {
    const page = teamsPage()
    page.show('name', 'join')
    page.onClick.join = () => page.show('leave')
    await runJoinSteps(TEAMS, page.driver, {
      name: 'N',
      onLobby: () => {},
      clock: fakeClock()
    })
    expect(page.log).toEqual(['type name N', 'click join'])
  })

  it('gives up after 10 minutes in the lobby', async () => {
    const page = teamsPage()
    const clock = fakeClock()
    page.show('lobby')
    const error = await runJoinSteps(TEAMS, page.driver, {
      name: 'N',
      onLobby: () => {},
      clock
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(JoinError)
    expect((error as JoinError).step).toBe('lobby')
    expect((error as JoinError).message).toBe('nobody let me in within 10 minutes')
    expect(clock.at).toBeGreaterThanOrEqual(LOBBY_MS)
  })

  it('stops at a page that refuses the bot, quoting it', async () => {
    const page = teamsPage()
    page.show('failed')
    page.texts.failed = "We can't find this meeting"
    const error = (await runJoinSteps(TEAMS, page.driver, {
      name: 'N',
      onLobby: () => {},
      clock: fakeClock()
    }).catch((e: unknown) => e)) as JoinError
    expect(error.step).toBe('refused')
    expect(error.message).toContain(`"We can't find this meeting"`)
  })

  it('stops at once when the lobby gives way to a page that refuses or removes the bot', async () => {
    for (const refusal of ['removed', 'ended'] as const) {
      const page = teamsPage()
      const clock = fakeClock()
      page.show('lobby')
      const sleep = clock.sleep
      clock.sleep = async (ms) => {
        await sleep(ms)
        if (clock.at >= 60_000) page.show(refusal)
      }
      const error = (await runJoinSteps(TEAMS, page.driver, { name: 'N', onLobby: () => {}, clock }).catch((e: unknown) => e)) as JoinError
      expect(error.step).toBe('refused')
      expect(clock.at).toBeLessThan(2 * 60_000)
    }
  })

  it('names the step it got stuck on', async () => {
    const launcher = teamsPage()
    launcher.show('launcher')
    const stuck = (await runJoinSteps(TEAMS, launcher.driver, {
      name: 'N',
      onLobby: () => {},
      clock: fakeClock()
    }).catch((e: unknown) => e)) as JoinError
    expect(stuck.step).toBe('launcher')
    expect(stuck.message).toBe('I could not get past the page that asks how to join')

    const disabled = teamsPage()
    disabled.show('name', 'join')
    disabled.disabled.add('join')
    const name = (await runJoinSteps(TEAMS, disabled.driver, {
      name: 'N',
      onLobby: () => {},
      clock: fakeClock()
    }).catch((e: unknown) => e)) as JoinError
    expect(name.step).toBe('name')
    expect(disabled.log).toEqual(['type name N'])

    const blank = teamsPage()
    const load = (await runJoinSteps(TEAMS, blank.driver, {
      name: 'N',
      onLobby: () => {},
      clock: fakeClock()
    }).catch((e: unknown) => e)) as JoinError
    expect(load.message).toBe('the meeting page did not load')
  })

  it('stops when told to', async () => {
    const page = teamsPage()
    page.show('lobby')
    const abort = new AbortController()
    const clock = fakeClock()
    const sleep = clock.sleep
    clock.sleep = async (ms) => {
      await sleep(ms)
      if (clock.at > 10_000) abort.abort()
    }
    const error = await runJoinSteps(TEAMS, page.driver, {
      name: 'N',
      onLobby: () => {},
      signal: abort.signal,
      clock
    }).catch((e: unknown) => e)
    expect(error).not.toBeInstanceOf(JoinError)
    expect((error as Error).message).toBe('stopped')
  })
})

describe('watchMeeting', () => {
  const END = 60 * 60_000

  function inCall(people: string | null) {
    const page = teamsPage()
    page.show('leave', ...(people === null ? [] : ['people']))
    if (people !== null) page.texts.people = people
    return page
  }

  it('leaves when the meeting ends or the bot is removed', async () => {
    const ended = inCall('3')
    const clock = fakeClock()
    const watching = watchMeeting(TEAMS, ended.driver, { end: END, isClosed: () => false, clock })
    ended.shown.add('ended')
    expect((await watching).reason).toBe('ended')

    const removed = inCall('3')
    removed.shown.add('removed')
    expect((await watchMeeting(TEAMS, removed.driver, { end: END, isClosed: () => false, clock: fakeClock() })).reason).toBe(
      'removed'
    )
  })

  it('takes the call controls going away as the end', async () => {
    const page = inCall('3')
    page.shown.delete('leave')
    const end = await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => false, clock: fakeClock() })
    expect(end).toEqual({ reason: 'ended', detail: 'the call controls went away' })
  })

  it('leaves after 5 minutes alone, and counts again when someone comes back', async () => {
    const page = inCall('1')
    const clock = fakeClock()
    const sleep = clock.sleep
    let back = false
    clock.sleep = async (ms) => {
      await sleep(ms)
      // Someone joins for a moment after 4 minutes alone.
      if (!back && clock.at >= 4 * 60_000) {
        back = true
        page.texts.people = '2'
      } else if (back) page.texts.people = '1'
    }
    const end = await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => false, clock })
    expect(end.reason).toBe('alone')
    expect(clock.at).toBeGreaterThanOrEqual(4 * 60_000 + ALONE_MS)
  })

  it('stays when the count cannot be read, until 15 minutes past the end', async () => {
    const page = inCall(null)
    const clock = fakeClock()
    const end = await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => false, clock })
    expect(end.reason).toBe('overtime')
    expect(clock.at).toBeGreaterThanOrEqual(END + OVERTIME_MS)
  })

  describe('without a number on the People button', () => {
    /** A call whose People button has no badge; the roster and the chat share the right-side panel. */
    function rosterCall(options: { people: () => number; readable?: boolean; panel?: 'chat' | 'roster' | 'none' }) {
      const page = fakePage({
        leave: TEAMS.leave,
        rosterOpen: TEAMS.roster.open,
        total: TEAMS.roster.total,
        attendee: TEAMS.roster.attendee,
        chatOpen: TEAMS.chat.open,
        compose: TEAMS.chat.compose
      })
      const state = { panel: options.panel ?? 'none', opens: 0 }
      const sync = () => {
        const roster = state.panel === 'roster' && options.readable !== false
        page.show('leave', 'rosterOpen', 'chatOpen', ...(state.panel === 'chat' ? ['compose'] : []), ...(roster ? ['total'] : []))
      }
      page.onClick.rosterOpen = () => {
        state.panel = state.panel === 'roster' ? 'none' : 'roster'
        if (state.panel === 'roster') state.opens++
        page.texts.total = `In this meeting (${options.people()})`
        sync()
      }
      page.onClick.chatOpen = () => {
        state.panel = 'chat'
        sync()
      }
      sync()
      return { page, state }
    }

    it('leaves after 5 minutes of the roster saying 1, and puts the chat panel back', async () => {
      const { page, state } = rosterCall({ people: () => 1, panel: 'chat' })
      const clock = fakeClock()
      const end = await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => false, clock })
      expect(end.reason).toBe('alone')
      expect(clock.at).toBeGreaterThanOrEqual(ALONE_MS)
      expect(state.panel).toBe('chat')
    })

    it('closes the roster again when nothing was open, and leaves a roster that was open', async () => {
      const closed = rosterCall({ people: () => 2 })
      expect(await readRoster(TEAMS, closed.page.driver, fakeClock())).toBe(2)
      expect(closed.state.panel).toBe('none')
      const open = rosterCall({ people: () => 2, panel: 'roster' })
      open.page.texts.total = 'In this meeting (3)'
      expect(await readRoster(TEAMS, open.page.driver, fakeClock())).toBe(3)
      expect(open.state.opens).toBe(0)
      expect(open.state.panel).toBe('roster')
    })

    it('counts the attendees when the total is missing', async () => {
      const { page } = rosterCall({ people: () => 2, readable: false })
      page.driver.count = async () => 4
      page.onClick.rosterOpen = () => page.show('leave', 'rosterOpen', 'attendee')
      expect(await readRoster(TEAMS, page.driver, fakeClock())).toBe(4)
    })

    it('stays when the roster says 2', async () => {
      const { page } = rosterCall({ people: () => 2 })
      const end = await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => false, clock: fakeClock() })
      expect(end.reason).toBe('overtime')
    })

    it('stays until overtime when the roster cannot be read', async () => {
      const { page } = rosterCall({ people: () => 1, readable: false })
      const clock = fakeClock()
      const end = await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => false, clock })
      expect(end.reason).toBe('overtime')
      expect(clock.at).toBeGreaterThanOrEqual(END + OVERTIME_MS)
    })

    it('opens the roster no more often than every ROSTER_MS', async () => {
      const { page, state } = rosterCall({ people: () => 2 })
      const clock = fakeClock()
      let closed = false
      const sleep = clock.sleep
      clock.sleep = async (ms) => {
        await sleep(ms)
        if (clock.at >= 10 * 60_000) closed = true
      }
      await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => closed, clock })
      expect(state.opens).toBeGreaterThanOrEqual(9)
      expect(state.opens).toBeLessThanOrEqual(10)
    })

    it('never opens the roster while the badge shows a number', async () => {
      const page = inCall('3')
      const clicks = vi.spyOn(page.driver, 'click')
      let polls = 0
      await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => ++polls > 30, clock: fakeClock() })
      expect(clicks).not.toHaveBeenCalled()
    })

    it('reads the names from the attendees, and puts the chat panel back', async () => {
      const { page, state } = rosterCall({ people: () => 2, panel: 'chat' })
      const asked: Locator[][] = []
      page.driver.attendees = async (locators) => {
        asked.push(locators)
        return [
          { tid: 'attendeesInMeeting-Peter Sinke', text: 'Peter Sinke\nOrganizer' },
          { tid: 'attendeesInMeeting-Peter Sinke (Guest)', text: '' }
        ]
      }
      expect(await readRosterNames(TEAMS, page.driver, fakeClock())).toEqual([
        { name: 'Peter Sinke', text: 'Peter Sinke\nOrganizer' },
        { name: 'Peter Sinke (Guest)', text: '' }
      ])
      expect(asked).toEqual([TEAMS.roster.attendee])
      expect(state.panel).toBe('chat')
    })

    it('reads no names when the roster does not open or lists nobody', async () => {
      const shut = rosterCall({ people: () => 2, readable: false })
      shut.page.driver.attendees = async () => [{ tid: 'attendeesInMeeting-Peter Sinke', text: '' }]
      expect(await readRosterNames(TEAMS, shut.page.driver, fakeClock())).toBeNull()
      expect(shut.state.panel).toBe('none')
      const empty = rosterCall({ people: () => 2 })
      empty.page.driver.attendees = async () => []
      expect(await readRosterNames(TEAMS, empty.page.driver, fakeClock())).toBeNull()
      expect(await readRosterNames(TEAMS, rosterCall({ people: () => 2 }).page.driver, fakeClock())).toBeNull()
    })

    it('runs the roster check inside the exclusive guard', async () => {
      const { page } = rosterCall({ people: () => 2 })
      let held = 0
      let polls = 0
      await watchMeeting(TEAMS, page.driver, {
        end: END,
        isClosed: () => ++polls > 30,
        clock: fakeClock(),
        exclusive: async (work) => {
          held++
          return work()
        }
      })
      expect(held).toBe(3)
    })
  })

  describe('when the user leaves', () => {
    const USER = ['Peter Sinke']
    const ROW = { tid: 'attendeesInMeeting-Peter Sinke', text: 'Peter Sinke\nOrganizer' }
    const OTHERS = [
      { tid: 'attendeesInMeeting-Ann Smith', text: 'Ann Smith' },
      { tid: "attendeesInMeeting-Peter Sinke's Notetaker", text: "Peter Sinke's Notetaker\nGuest" }
    ]

    /** A call of three, in which the user is listed until `leftAt`, when that is set. */
    function userCall(leftAt: number | null, clock: Clock & { at: number }) {
      const page = fakePage({ leave: TEAMS.leave, people: TEAMS.participants, rosterOpen: TEAMS.roster.open, attendee: TEAMS.roster.attendee })
      page.texts.people = '3'
      page.show('leave', 'people', 'rosterOpen')
      const opened = { roster: 0 }
      page.onClick.rosterOpen = () => {
        if (page.shown.has('attendee')) return page.show('leave', 'people', 'rosterOpen')
        opened.roster++
        page.show('leave', 'people', 'rosterOpen', 'attendee')
      }
      page.driver.attendees = async () => (leftAt === null || clock.at < leftAt ? [ROW, ...OTHERS] : OTHERS)
      return { page, opened }
    }

    it('leaves once the user has been missing from the roster for a minute, also with others in the call', async () => {
      const clock = fakeClock()
      const { page } = userCall(10 * 60_000, clock)
      const end = await watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => false, clock, userNames: USER })
      expect(end.reason).toBe('user-left')
      expect(clock.at).toBeGreaterThanOrEqual(10 * 60_000 + USER_GONE_MS)
      expect(clock.at).toBeLessThan(10 * 60_000 + USER_GONE_MS + 2 * USER_MS)
    })

    it('stays when the user never joined, or without the user names', async () => {
      const never = fakeClock()
      const absent = userCall(0, never)
      expect((await watchMeeting(TEAMS, absent.page.driver, { end: END, isClosed: () => false, clock: never, userNames: USER })).reason).toBe(
        'overtime'
      )
      const unnamed = fakeClock()
      const call = userCall(10 * 60_000, unnamed)
      expect((await watchMeeting(TEAMS, call.page.driver, { end: END, isClosed: () => false, clock: unnamed })).reason).toBe('overtime')
      expect(call.opened.roster).toBe(0)
    })
  })

  /**
   * The page as elements the real page script looks through: each with its tag, the selectors it matches, the
   * selectors of the boxes it is in, and its text.
   */
  function domPage(elements: { tag: string; is?: string[]; in?: string[]; text: string }[]): PageDriver {
    const parts = (css: string): string[] => css.split(',').map((part) => part.trim())
    const nodes = elements.map((element) => ({
      tagName: element.tag.toUpperCase(),
      innerText: element.text,
      parentElement: null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
      closest: (css: string) => (parts(css).some((part) => element.in?.includes(part)) ? {} : null),
      matches: (css: string) => parts(css).some((part) => part === element.tag || element.is?.includes(part))
    }))
    const document = { querySelectorAll: (css: string) => nodes.filter((node) => node.matches(css)) }
    const getComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1' })
    return {
      find: async (locators) =>
        new Function('document', 'getComputedStyle', `return ${findScript(locators)}`)(document, getComputedStyle) as Hit | null,
      click: async () => {},
      type: async () => {}
    }
  }

  it('does not take the captions or the chat saying the meeting ended as the end', async () => {
    const said = (box: string) => ({ tag: 'span', in: [box], text: 'The meeting has ended, I think.' })
    const page = domPage([
      { tag: 'button', is: ['[data-tid="hangup-main-btn"]'], text: 'Leave' },
      said('[data-tid="closed-caption-renderer-wrapper"]'),
      said('[data-tid="message-pane-layout"]')
    ])
    let polls = 0
    const end = await watchMeeting(TEAMS, page, { end: END, isClosed: () => ++polls > 5, clock: fakeClock() })
    expect(end).toEqual({ reason: 'left' })

    // The same words outside them still end the watch, and so does the screen after the call.
    const ended = domPage([{ tag: 'span', text: 'The meeting has ended' }])
    expect(await watchMeeting(TEAMS, ended, { end: END, isClosed: () => false, clock: fakeClock() })).toMatchObject({
      reason: 'ended',
      detail: 'the page showed "The meeting has ended"'
    })
    const screen = domPage([{ tag: 'div', is: ['[data-tid="calling-quality-feedback-screen"]'], text: 'How was the call?' }])
    expect((await watchMeeting(TEAMS, screen, { end: END, isClosed: () => false, clock: fakeClock() })).reason).toBe('ended')
  })

  it('says left once the bot left on its own', async () => {
    const page = inCall('3')
    let closed = false
    const clock = fakeClock()
    const watching = watchMeeting(TEAMS, page.driver, { end: END, isClosed: () => closed, clock })
    closed = true
    expect(await watching).toEqual({ reason: 'left' })
  })
})

describe('the picture and the shared screen in a meeting', () => {
  const file = (name: string): MeetingFile => ({ kind: 'markdown', mime: 'text/markdown', name, bytes: Buffer.from(name) })

  /** A call whose Share button starts the share at once, as Teams does, unless `starts` is off. */
  function call(options: { camera?: boolean; starts?: boolean } = {}) {
    const page = fakePage({ Share: TEAMS.share.open, 'Stop sharing': TEAMS.share.stop })
    page.show('Share')
    if (options.starts !== false) page.onClick['Share'] = () => page.show('Share', 'Stop sharing')
    page.onClick['Stop sharing'] = () => page.show('Share')
    const log = page.log
    let pages = 0
    /** The share page the meeting page may capture now; null when its request is denied. */
    const state = { offered: null as SharePage | null, failShow: false }
    const stage = meetingStage({
      table: TEAMS.share,
      page: page.driver,
      clock: fakeClock(),
      camera: options.camera === false ? null : { settings: 'data:image/png;base64,SETTINGS', show: (url) => void log.push(`camera ${url}`) },
      openPage: () => {
        const id = ++pages
        log.push(`open page ${id}`)
        return {
          contents: { id } as unknown as SharePage['contents'],
          show: async (shown, at) => {
            if (state.failShow) throw new Error('ERR_FAILED')
            log.push(`page ${id} shows ${shown.name}${at ? ` at ${at}` : ''}`)
          },
          close: () => void log.push(`close page ${id}`)
        }
      },
      offer: (offered) => {
        state.offered = offered
        log.push(offered ? 'offer' : 'no offer')
      }
    })
    return { page, log, stage, state }
  }

  it('shows the file in a page of its own, offers only that page, then clicks Share', async () => {
    const { log, stage, state } = call()
    await stage.share(file('plan.md'), 3)
    expect(log).toEqual(['open page 1', 'page 1 shows plan.md at 3', 'offer', 'click Share'])
    expect(state.offered).not.toBeNull()
  })

  it('replaces what is shown while sharing, without asking Teams again', async () => {
    const { log, stage } = call()
    await stage.share(file('plan.md'))
    log.length = 0
    await stage.share(file('budget.md'))
    expect(log).toEqual(['page 1 shows budget.md'])
  })

  it('stops the share: clicks Stop sharing, takes the offer back and closes the page', async () => {
    const { log, stage, state } = call()
    await stage.share(file('plan.md'))
    log.length = 0
    await stage.stopShare()
    expect(log).toEqual(['click Stop sharing', 'no offer', 'close page 1'])
    expect(state.offered).toBeNull()
    await expect(stage.stopShare()).rejects.toThrow('You are not sharing anything.')
    // A new share after it starts with a new page.
    log.length = 0
    await stage.share(file('budget.md'))
    expect(log).toEqual(['open page 2', 'page 2 shows budget.md', 'offer', 'click Share'])
  })

  it('says so when Teams does not start the share, and leaves nothing behind', async () => {
    const { log, stage, state } = call({ starts: false })
    await expect(stage.share(file('plan.md'))).rejects.toThrow('Teams did not start the share: the organiser may not let guests share.')
    expect(log.slice(-2)).toEqual(['no offer', 'close page 1'])
    expect(state.offered).toBeNull()
  })

  it('says so when the meeting has no Share button it can use, and never offers the page', async () => {
    for (const how of ['gone', 'disabled']) {
      const { page, log, stage } = call()
      if (how === 'gone') page.show()
      else page.disabled.add('Share')
      await expect(stage.share(file('plan.md'))).rejects.toThrow('no Share button the bot can use')
      expect(log).not.toContain('offer')
      expect(log).not.toContain('click Share')
      expect(log.at(-1)).toBe('close page 1')
    }
  })

  it('says so when the file cannot be shown, before Teams is asked anything', async () => {
    const { log, stage, state } = call()
    state.failShow = true
    await expect(stage.share(file('plan.md'))).rejects.toThrow('plan.md could not be shown.')
    expect(log).toEqual(['open page 1', 'no offer', 'close page 1'])
  })

  it('ends the share and refuses everything once the bot leaves or the meeting ends', async () => {
    const { log, stage, state } = call()
    await stage.share(file('plan.md'))
    log.length = 0
    stage.close()
    expect(log).toEqual(['no offer', 'close page 1'])
    expect(state.offered).toBeNull()
    await expect(stage.share(file('plan.md'))).rejects.toThrow('not in the meeting any more')
    await expect(stage.setPicture(null)).rejects.toThrow('not in the meeting any more')
    await expect(stage.stopShare()).rejects.toThrow('not in the meeting any more')
    expect(log).toEqual(['no offer', 'close page 1'])
  })

  it('puts another picture on the camera, and the one from Settings back', async () => {
    const { log, stage } = call()
    await stage.setPicture({ kind: 'image', mime: 'image/jpeg', name: 'logo.jpg', bytes: Buffer.from('jpeg') })
    await stage.setPicture(null)
    expect(log).toEqual([`camera data:image/jpeg;base64,${Buffer.from('jpeg').toString('base64')}`, 'camera data:image/png;base64,SETTINGS'])
    const off = call({ camera: false })
    await expect(off.stage.setPicture(null)).rejects.toThrow('Your camera is off in this meeting')
  })
})

describe('watchUser', () => {
  const read = (presences: Array<['present' | 'absent' | 'unknown', number]>): UserWatch =>
    presences.reduce((watch, [presence, at]) => watchUser(watch, presence, at), USER_UNSEEN)

  it('never counts a user who was not seen in the call as gone', () => {
    expect(read([['absent', 0], ['absent', 30_000], ['absent', 10 * 60_000]]).left).toBe(false)
    expect(read([['unknown', 0], ['absent', 30_000], ['absent', 10 * 60_000]]).left).toBe(false)
  })

  it('stays while the user has been missing for less than a minute', () => {
    expect(read([['present', 0], ['absent', 30_000], ['absent', 60_000]]).left).toBe(false)
  })

  it('leaves once the user has been missing for a minute over two readings or more', () => {
    expect(read([['present', 0], ['absent', 30_000], ['absent', 60_000], ['absent', 90_000]]).left).toBe(true)
    // One reading, however long after, is not enough.
    expect(read([['present', 0], ['absent', 5 * 60_000]]).left).toBe(false)
  })

  it('starts over when the user is seen again', () => {
    expect(read([['present', 0], ['absent', 30_000], ['absent', 60_000], ['present', 70_000], ['absent', 90_000], ['absent', 120_000]]).left).toBe(
      false
    )
    expect(read([['present', 0], ['absent', 30_000], ['present', 60_000]])).toEqual({ ...USER_UNSEEN, seen: true })
  })

  it('takes a reading that cannot be told as nothing', () => {
    const missing = read([['present', 0], ['absent', 30_000]])
    expect(watchUser(missing, 'unknown', 120_000)).toBe(missing)
    expect(read([['present', 0], ['absent', 30_000], ['unknown', 60_000], ['unknown', 90_000]]).left).toBe(false)
  })
})
