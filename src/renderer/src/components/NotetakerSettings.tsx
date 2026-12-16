import { useEffect, useState } from 'react'
import type {
  CalendarProvider,
  MeetingSource,
  MeetingState,
  NotetakerAccount,
  NotetakerMeeting,
  NotetakerStatus
} from '../../../shared/notetaker'
import { useWorkspace } from '../workspace'
import { SettingRow } from './Modals'
import { Toggle } from './Toggle'

const PRIMARY_BUTTON =
  'rounded-lg bg-accent px-3 py-2 text-[12px] font-medium text-accent-ink hover:brightness-110 active:translate-y-px disabled:opacity-50'
const OUTLINE_BUTTON = 'rounded-lg border border-line px-3 py-2 text-[12px] text-ink hover:bg-raised disabled:opacity-50'
const SELECT = 'max-w-40 truncate rounded-lg border border-line bg-surface px-2 py-1.5 text-[12px] text-ink outline-none disabled:opacity-50'
const INPUT =
  'w-full rounded-lg border border-line bg-canvas px-3 py-2 text-[12.5px] text-ink outline-none placeholder:text-muted/60 focus:border-accent/60'

const STATES: Record<MeetingState, string> = {
  planned: 'Planned',
  joining: 'Joining',
  lobby: 'Waiting to be let in',
  recording: 'Recording',
  transcribing: 'Transcribing',
  noting: 'Writing notes',
  done: 'Done',
  skipped: 'Skipped',
  failed: 'Failed',
  unsupported: 'Google Meet is not supported yet'
}

/** Past recording, skipping changes nothing. */
const FINISHED = new Set<MeetingState>(['transcribing', 'noting', 'done', 'skipped', 'failed'])
/** Once its notes run started, a meeting's project stays. */
const NOTED = new Set<MeetingState>(['noting', 'done', 'skipped', 'failed'])
/** The bot is joining or in a meeting, and joins no other. */
const IN_MEETING = new Set<MeetingState>(['joining', 'lobby', 'recording'])
const SOURCES: Record<MeetingSource, string> = { microsoft: 'Microsoft', google: 'Google', manual: 'Joined by link' }

function errorText(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

/** The meeting notetaker: which calendars it reads and the meetings it would join. Everything runs in the main process. */
export function NotetakerSettings(): React.JSX.Element {
  const [status, setStatus] = useState<NotetakerStatus | null>(null)

  useEffect(() => {
    let live = true
    const notetaker = window.workbench.notetaker
    const off = notetaker.onEvent((next) => {
      if (live) setStatus(next)
    })
    void notetaker.get().then(
      (next) => {
        if (live) setStatus((current) => current ?? next)
      },
      () => {
        // No status to show: the section stays empty.
      }
    )
    return () => {
      live = false
      off()
    }
  }, [])

  if (!status) return <p className="text-[12px] leading-5 text-muted">Loading.</p>
  const account = (provider: CalendarProvider): NotetakerAccount =>
    status.accounts.find((item) => item.provider === provider) ?? { provider, configured: false, connected: false }
  return (
    <div data-testid="settings-notetaker-body" className="divide-y divide-line">
      <SettingRow
        label="Join my online meetings and take notes"
        help="Teams meetings from the calendars below, Google Calendar included. Google Meet is not supported yet."
      >
        <Toggle
          on={status.enabled}
          label="Join my online meetings and take notes"
          testId="notetaker-enabled"
          onClick={() => void window.workbench.notetaker.setEnabled(!status.enabled).then(setStatus, () => {})}
        />
      </SettingRow>
      <SettingRow
        label="Act on my instructions during meetings"
        help="Only you can instruct it, by saying its name; it answers in the meeting chat."
      >
        <Toggle
          on={status.actOnInstructions}
          label="Act on my instructions during meetings"
          testId="notetaker-act"
          onClick={() => void window.workbench.notetaker.setActing(!status.actOnInstructions).then(setStatus, () => {})}
        />
      </SettingRow>
      <CallWordsRow key={status.callWords.join(',')} status={status} onStatus={setStatus} />
      <SettingRow
        label="Include transcripts in git"
        help="A project's meeting transcripts are kept out of git by a .gitignore in Meetings/Transcripts. Turn this on to commit them."
      >
        <Toggle
          on={status.transcriptsInGit}
          label="Include transcripts in git"
          testId="notetaker-transcripts-in-git"
          onClick={() =>
            void window.workbench.notetaker.setTranscriptsInGit(!status.transcriptsInGit).then(setStatus, () => {})
          }
        />
      </SettingRow>
      <AccountRow account={account('microsoft')} onStatus={setStatus} />
      <AccountRow account={account('google')} onStatus={setStatus} />
      <div data-testid="notetaker-appearance">
        <div className="pt-3 text-[11px] font-medium text-faint">Appearance</div>
        <div className="divide-y divide-line">
          <NameRow key={status.displayName} status={status} onStatus={setStatus} />
          <PictureRow status={status} onStatus={setStatus} />
        </div>
      </div>
      {status.botId && <NotesRow botId={status.botId} />}
      <JoinNowRow status={status} onStatus={setStatus} />
      <Meetings status={status} onStatus={setStatus} />
    </div>
  )
}

type Part = { status: NotetakerStatus; onStatus: (status: NotetakerStatus) => void }

const SETUP: Record<CalendarProvider, React.JSX.Element> = {
  microsoft: (
    <ol className="mt-1 list-decimal pl-4">
      <li>In the Microsoft Entra admin center, open App registrations and make a New registration for this organization only.</li>
      <li>
        Under Authentication, add the platform Mobile and desktop applications with the redirect URI{' '}
        <span className="font-mono text-ink">http://localhost</span>.
      </li>
      <li>
        Under API permissions, add the Microsoft Graph delegated permissions{' '}
        <span className="font-mono text-ink">User.Read</span> and <span className="font-mono text-ink">Calendars.Read</span>.
      </li>
      <li>Copy the Application (client) ID and the Directory (tenant) ID from the Overview here.</li>
    </ol>
  ),
  google: (
    <ol className="mt-1 list-decimal pl-4">
      <li>In the Google Cloud console, make or pick a project and enable the Google Calendar API.</li>
      <li>
        Set up the OAuth consent screen. For a Workspace account choose Internal. For a personal account publish the app
        to In production: in Testing the sign-in ends after 7 days.
      </li>
      <li>Under Credentials, Create OAuth client ID of the type Desktop app.</li>
      <li>Copy its client ID and client secret here.</li>
    </ol>
  )
}

function AccountRow({ account, onStatus }: { account: NotetakerAccount; onStatus: Part['onStatus'] }): React.JSX.Element {
  const provider = account.provider
  const microsoft = provider === 'microsoft'
  const [clientId, setClientId] = useState(account.clientId ?? '')
  const [tenantId, setTenantId] = useState(account.tenantId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [busy, setBusy] = useState<'save' | 'connect' | 'disconnect' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const notetaker = window.workbench.notetaker
  const canSave = clientId.trim() && (microsoft ? tenantId.trim() : clientSecret.trim() || account.configured)

  async function run(kind: 'save' | 'connect' | 'disconnect', call: () => Promise<NotetakerStatus>): Promise<void> {
    setBusy(kind)
    setError(null)
    try {
      onStatus(await call())
      if (kind === 'save') setClientSecret('')
    } catch (caught) {
      setError(errorText(caught, 'Could not save the change'))
    } finally {
      setBusy(null)
    }
  }

  const who = account.name ? `${account.name} (${account.email ?? 'no address'})` : account.email
  return (
    <SettingRow
      stacked
      label={microsoft ? 'Microsoft account' : 'Google account'}
      help={
        account.connected ? (
          <span data-testid={`notetaker-${provider}-connected`}>
            Connected as <span className="text-ink">{who ?? 'an unknown account'}</span>
          </span>
        ) : microsoft ? (
          'A Microsoft 365 work account, for its Outlook calendar and Teams meetings.'
        ) : (
          'A Google account, for the Teams meetings on its Google Calendar.'
        )
      }
    >
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (canSave) {
            void run('save', () =>
              notetaker.saveAccount(
                provider,
                microsoft ? { clientId, tenantId } : { clientId, clientSecret }
              )
            )
          }
        }}
      >
        <input
          data-testid={`notetaker-${provider}-client-id`}
          aria-label="Client ID"
          autoComplete="off"
          spellCheck={false}
          className={INPUT}
          placeholder="Client ID"
          value={clientId}
          onChange={(event) => setClientId(event.target.value)}
        />
        {microsoft ? (
          <input
            data-testid="notetaker-microsoft-tenant-id"
            aria-label="Tenant ID"
            autoComplete="off"
            spellCheck={false}
            className={INPUT}
            placeholder="Tenant ID"
            value={tenantId}
            onChange={(event) => setTenantId(event.target.value)}
          />
        ) : (
          <input
            type="password"
            data-testid="notetaker-google-client-secret"
            aria-label="Client secret"
            autoComplete="off"
            spellCheck={false}
            className={INPUT}
            placeholder={account.configured ? 'Client secret saved' : 'Client secret'}
            value={clientSecret}
            onChange={(event) => setClientSecret(event.target.value)}
          />
        )}
        <div className="flex items-center gap-2">
          <button
            type="submit"
            data-testid={`notetaker-${provider}-save`}
            className={OUTLINE_BUTTON}
            disabled={busy !== null || !canSave}
          >
            {busy === 'save' ? 'Saving' : 'Save'}
          </button>
          {account.connected ? (
            <button
              type="button"
              data-testid={`notetaker-${provider}-disconnect`}
              className="rounded-md px-2 py-1 text-[11px] text-muted hover:bg-raised hover:text-ink"
              disabled={busy !== null}
              onClick={() => void run('disconnect', () => notetaker.disconnect(provider))}
            >
              Disconnect
            </button>
          ) : (
            <button
              type="button"
              data-testid={`notetaker-${provider}-connect`}
              className={PRIMARY_BUTTON}
              disabled={!account.configured || busy === 'save' || busy === 'disconnect'}
              onClick={() => void run('connect', () => notetaker.connect(provider))}
            >
              {busy === 'connect' ? 'Waiting for the browser' : 'Connect'}
            </button>
          )}
        </div>
      </form>
      {busy === 'connect' && (
        <p className="mt-2 text-[11.5px] leading-[17px] text-muted">
          Sign in in your browser. Press Connect again to start over.
        </p>
      )}
      {(error ?? account.error) && (
        <p data-testid={`notetaker-${provider}-error`} className="mt-2 text-[11px] leading-4 text-red-400">
          {error ?? account.error}
        </p>
      )}
      <details className="mt-2 text-[11.5px] leading-[17px] text-muted">
        <summary className="cursor-pointer select-none hover:text-ink">How to set this up</summary>
        {SETUP[provider]}
      </details>
    </SettingRow>
  )
}

function CallWordsRow({ status, onStatus }: Part): React.JSX.Element {
  const [words, setWords] = useState(status.callWords.join(', '))
  const [error, setError] = useState<string | null>(null)

  async function save(): Promise<void> {
    const list = words.split(',')
    if (list.join(',').trim() === status.callWords.join(',')) return
    setError(null)
    try {
      const next = await window.workbench.notetaker.setCallWords(list)
      onStatus(next)
      setWords(next.callWords.join(', '))
    } catch (caught) {
      setError(errorText(caught, 'Could not save the call words'))
    }
  }

  return (
    <SettingRow
      stacked
      label="Call words"
      help={'Say one of these words to address the Notetaker; pick a word the meeting\'s captions spell right in your language, for example "Assistent".'}
    >
      <input
        data-testid="notetaker-call-words"
        aria-label="Call words"
        autoComplete="off"
        disabled={!status.actOnInstructions}
        className={`${INPUT} disabled:opacity-50`}
        value={words}
        onChange={(event) => setWords(event.target.value)}
        onBlur={() => void save()}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void save()
        }}
      />
      {error && <p className="mt-2 text-[11px] leading-4 text-red-400">{error}</p>}
    </SettingRow>
  )
}

function NameRow({ status, onStatus }: Part): React.JSX.Element {
  const [name, setName] = useState(status.displayName)
  const [error, setError] = useState<string | null>(null)

  async function save(): Promise<void> {
    if (name.trim() === status.displayName) return
    setError(null)
    try {
      const next = await window.workbench.notetaker.setDisplayName(name)
      onStatus(next)
      setName(next.displayName)
    } catch (caught) {
      setError(errorText(caught, 'Could not save the name'))
    }
  }

  return (
    <SettingRow stacked label="Name in meetings" help="The name the notetaker joins under. Leave it empty for the default.">
      <input
        data-testid="notetaker-display-name"
        aria-label="Name in meetings"
        autoComplete="off"
        className={INPUT}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onBlur={() => void save()}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void save()
        }}
      />
      {error && <p className="mt-2 text-[11px] leading-4 text-red-400">{error}</p>}
    </SettingRow>
  )
}

/** The picture the notetaker's camera shows in meetings. The image is picked and kept in the main process. */
function PictureRow({ status, onStatus }: Part): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const notetaker = window.workbench.notetaker

  async function run(call: () => Promise<NotetakerStatus>, fallback: string): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      onStatus(await call())
    } catch (caught) {
      setError(errorText(caught, fallback))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingRow stacked label="Picture" help="Shown as the notetaker's camera in meetings. Without one its camera is off.">
      <div className="flex items-center gap-3">
        <div className="flex aspect-video w-32 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-line bg-canvas">
          {status.picture ? (
            <img data-testid="notetaker-picture" src={status.picture} alt="" className="h-full w-full bg-black object-contain" />
          ) : (
            <span data-testid="notetaker-picture-empty" className="text-[11px] text-muted">
              No picture
            </span>
          )}
        </div>
        <button
          type="button"
          data-testid="notetaker-picture-choose"
          className={OUTLINE_BUTTON}
          disabled={busy}
          onClick={() => void run(notetaker.pickPicture, 'Could not save the picture')}
        >
          Choose picture…
        </button>
        {status.picture && (
          <button
            type="button"
            data-testid="notetaker-picture-remove"
            className="rounded-md px-2 py-1 text-[11px] text-muted hover:bg-raised hover:text-ink"
            disabled={busy}
            onClick={() => void run(notetaker.removePicture, 'Could not remove the picture')}
          >
            Remove
          </button>
        )}
      </div>
      {error && <p className="mt-2 text-[11px] leading-4 text-red-400">{error}</p>}
    </SettingRow>
  )
}

/** Where the meeting notes go: the Notetaker bot's own vault, which its page shows in the knowledge pane. */
function NotesRow({ botId }: { botId: string }): React.JSX.Element {
  const { openBot, setShowSettings, setShowKnowledge } = useWorkspace()

  return (
    <SettingRow
      stacked
      label="Meeting notes"
      help="After each meeting the Notetaker bot writes a note with the summary, decisions and action items in its own vault."
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="notetaker-open-notes"
          className={OUTLINE_BUTTON}
          onClick={() => {
            openBot(botId)
            setShowKnowledge(true)
            setShowSettings(false)
          }}
        >
          Open meeting notes
        </button>
        <button
          type="button"
          data-testid="notetaker-open-bot"
          className="rounded-md px-2 py-1 text-[11px] text-muted hover:bg-raised hover:text-ink"
          onClick={() => {
            openBot(botId)
            setShowSettings(false)
          }}
        >
          Open the Notetaker bot
        </button>
      </div>
    </SettingRow>
  )
}

/** Sends the bot into a Teams meeting that is on no calendar, by its join link. */
function JoinNowRow({ status, onStatus }: Part): React.JSX.Element {
  const { projects } = useWorkspace()
  const folders = projects.filter((project) => project.path)
  const [link, setLink] = useState('')
  const [projectId, setProjectId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inMeeting = status.meetings.some((meeting) => IN_MEETING.has(meeting.state))

  async function join(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      onStatus(await window.workbench.notetaker.joinNow(link, projectId || null))
      setLink('')
    } catch (caught) {
      setError(errorText(caught, 'Could not join the meeting'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingRow
      stacked
      label="Join a meeting now"
      help="Paste the join link of a Teams meeting that is not on your calendar. The Notetaker joins at once and leaves when the meeting ends or you leave."
    >
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (link.trim() && !inMeeting && !busy) void join()
        }}
      >
        <input
          data-testid="notetaker-join-link"
          aria-label="Meeting link"
          autoComplete="off"
          spellCheck={false}
          className={INPUT}
          placeholder="https://teams.microsoft.com/…"
          value={link}
          onChange={(event) => setLink(event.target.value)}
        />
        <select
          data-testid="notetaker-join-project"
          aria-label="Project of the meeting"
          title="The project its notes are saved with"
          className={SELECT}
          value={projectId}
          onChange={(event) => setProjectId(event.target.value)}
        >
          <option value="">No project</option>
          {folders.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <button
          type="submit"
          data-testid="notetaker-join"
          className={`${PRIMARY_BUTTON} shrink-0`}
          disabled={busy || inMeeting || !link.trim()}
        >
          {busy ? 'Joining' : 'Join'}
        </button>
      </form>
      {error && (
        <p data-testid="notetaker-join-error" className="mt-2 text-[11px] leading-4 text-red-400">
          {error}
        </p>
      )}
    </SettingRow>
  )
}

function when(meeting: NotetakerMeeting): string {
  const start = new Date(meeting.start)
  const time = (date: Date): string => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const day = start.toDateString() === new Date().toDateString() ? '' : `${start.toLocaleDateString([], { weekday: 'short' })} `
  return `${day}${time(start)}–${time(new Date(meeting.end))}`
}

function Meetings({ status, onStatus }: Part): React.JSX.Element {
  const { projects } = useWorkspace()
  const folders = projects.filter((project) => project.path)
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const notetaker = window.workbench.notetaker

  async function run(call: () => Promise<NotetakerStatus>, fallback: string): Promise<void> {
    setError(null)
    try {
      onStatus(await call())
    } catch (caught) {
      setError(errorText(caught, fallback))
    }
  }

  async function sync(): Promise<void> {
    setSyncing(true)
    await run(notetaker.sync, 'Could not read the calendars')
    setSyncing(false)
  }

  const connected = status.accounts.some((account) => account.connected)
  return (
    <SettingRow
      stacked
      label="Upcoming meetings"
      help={
        status.syncError ? (
          <span data-testid="notetaker-sync-error" className="text-red-400">
            {status.syncError}
          </span>
        ) : status.lastSync ? (
          <span data-testid="notetaker-last-sync">
            The next 24 hours. Read at {new Date(status.lastSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.
          </span>
        ) : (
          'The next 24 hours.'
        )
      }
    >
      <button
        type="button"
        data-testid="notetaker-sync"
        className={OUTLINE_BUTTON}
        disabled={syncing || !connected}
        onClick={() => void sync()}
      >
        {syncing ? 'Reading calendars' : 'Sync now'}
      </button>
      {status.meetings.length === 0 ? (
        <p data-testid="notetaker-meetings-empty" className="mt-3 text-[11.5px] leading-[17px] text-muted">
          {connected ? 'No Teams or Meet meetings in the next 24 hours.' : 'Connect a calendar to see your meetings.'}
        </p>
      ) : (
        <div data-testid="notetaker-meetings" className="mt-3 flex flex-col gap-2">
          {status.meetings.map((meeting) => (
            <div key={meeting.id} data-testid={`notetaker-meeting-${meeting.id}`} className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-[12px] text-ink">{meeting.title}</div>
                <div className="text-[11px] text-muted">
                  {when(meeting)} · {meeting.platform === 'teams' ? 'Teams' : 'Meet'} ·{' '}
                  {SOURCES[meeting.provider]} ·{' '}
                  <span className={meeting.state === 'failed' ? 'text-red-400' : undefined} title={meeting.error}>
                    {meeting.skip && meeting.state === 'planned'
                      ? 'Skipped'
                      : meeting.state === 'failed' && meeting.error
                        ? `Failed: ${meeting.error}`
                        : STATES[meeting.state]}
                  </span>
                </div>
              </div>
              {meeting.state !== 'unsupported' && (
                <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted">
                  <select
                    data-testid={`notetaker-project-${meeting.id}`}
                    aria-label={`Project of ${meeting.title}`}
                    title="The project its notes are saved with"
                    className={SELECT}
                    value={meeting.projectId ?? ''}
                    disabled={NOTED.has(meeting.state)}
                    onChange={(event) =>
                      void run(
                        () => notetaker.setProject(meeting.id, event.target.value || null),
                        'Could not save the change'
                      )
                    }
                  >
                    <option value="">No project</option>
                    {meeting.projectId && !folders.some((project) => project.id === meeting.projectId) && (
                      <option value={meeting.projectId}>Removed project</option>
                    )}
                    {folders.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                  Skip
                  <Toggle
                    on={meeting.skip}
                    label={`Skip ${meeting.title}`}
                    testId={`notetaker-skip-${meeting.id}`}
                    disabled={FINISHED.has(meeting.state)}
                    onClick={() =>
                      void run(() => notetaker.setSkip(meeting.id, !meeting.skip), 'Could not save the change')
                    }
                  />
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {error && <p className="mt-2 text-[11px] leading-4 text-red-400">{error}</p>}
    </SettingRow>
  )
}
