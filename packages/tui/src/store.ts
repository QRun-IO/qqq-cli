/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The application state and the one place keys are dispatched. React components only draw what is
 * here; key handlers read and change it directly (no closures over render-time state), then ask for
 * a repaint. Order of dispatch: the lock screen, the top overlay, the global function keys, the
 * focused pane (sidebar or screen), then the global fallbacks (Esc back, Tab, `:`).
 */

import { openRealtimeStream, type RealtimeMessage } from '@qrun-io/qqq-ui-api-client'
import type { UpdateStatus } from '@qrun-io/qqq-cli/program'
import { History, MetaDataIndex, addRecent, currentCredential, readIdleMinutes, type MetaDataDocument, type RecentItem } from '@qrun-io/qqq-core'
import { TUI_CHANNEL, TuiClient, type VersionInfo } from './client'
import { charOf, isPrintable, normalizeKeypad, type Key } from './keys'
import { bankKey, legacyProfile, shiftNumber, type LegacyProfile } from './keys/fkeys'
import { ignoredNote, keyId, loadUserKeys, type UserKeys } from './keys/user-keys'
import { readMouse } from './mouse/settings'
import { describeFocus, readerMode, setReaderMode } from './reader'
import { ChoiceOverlay, ConfirmOverlay, CliCommandOverlay, MessageOverlay } from './overlays/basic'
import { undoLast, type UndoEntry } from './edit-guard'
import { Extensions } from './extensions'
import { DEFAULT_LOAD_SETTINGS, loadDisplay, type LoadSettings } from './loading'
import { PrintTracker, printScreen } from './printing'
import { collaborationPresence, presenceSource, setPresenceSource } from './presence'
import { realtimeEvents } from './saver/model'
import { LiveHub, readLiveUpdates } from './live'
import { Notifications, readNotifyMode, type JobInfo, type NotifyMode } from './notify'
import { setAscii, setTheme, theme } from './theme'
import type { FKeyLabels, Overlay, RestoreTarget, Screen } from './types'
import { errorText } from './util/text'
import { SQL_EXTENSION, hideRunnerApps } from './sql/apps'
import { AssistantPanel, SIDE_MIN_WIDTH, sideWidth } from './assistant/panel'

/** From this width the F-key bar also has the 11 and 12 slots (12 is the Assistant). */
export const FKEY_WIDE = 120

export interface Settings {
  theme: string
  ascii: boolean
  linear: boolean
  mouse: boolean
  /** Single-key shortcuts (s, v, n, e …); the server's keyboard.singleKeyShortcuts preference turns them off. */
  singleKeys: boolean
  /** Copy CLI equivalents to the clipboard automatically (ui.copyCliCommands; default off). */
  copyCli?: boolean
  /** The F-key bar: one row, two rows (primary and Shift), or auto (two from 30 lines); keys/shift-bank.ts. */
  fkeyBar?: 'one' | 'two' | 'auto'
  /**
   * Screen-reader mode (reader.ts): linear layout and ASCII glyphs for the run (the saved values of
   * `linear` and `ascii` are not changed), no animation, the real cursor on the focused row.
   */
  screenReader?: boolean
  /** How a screen's load shows (ui.loading): a dialog, a status-line bar or nothing, optionally only when slow. */
  loading?: LoadSettings
  /** Open grids and records follow changes from the realtime stream (ui.liveUpdates; default on). */
  liveUpdates?: boolean
  /** What a notification does in the terminal: bell, desktop (OSC 9 and bell) or nothing (ui.notifications; default desktop). */
  notifications?: NotifyMode
  /** Check for newer qqq releases on start (ui.updateCheck; default on). */
  updateCheck?: boolean
}

export interface Status {
  server: string
  profile: string
  /** The profile's short name (2 to 6 characters) for the footer and the Home header. */
  short?: string
  user: string
  /** The id saved records carry for their owner (email, id reference, user name or subject). */
  userId?: string
  auth: string
  apiVersion: string
  pingMs: number | null
  stream: 'off' | 'connecting' | 'connected' | 'reconnecting' | 'n/a'
  lastEvent: string
  jobs: string
  /** Print jobs being followed (`print 1/2 RECEIVED`), when any. */
  print?: string
  build: string
  clock: string
  alerts?: number
}

export interface Target {
  name: string
  server: string
}

export interface StoreOptions {
  settings: Settings
  /** Ends the program (renderer.destroy). */
  quit: () => void
  build?: string
  target?: Target
  /** Starts the ping, clock and realtime timers (off in tests). */
  timers?: boolean
}

type Listener = () => void

/** One navigation stack. A tab restored from the last session is built when first shown (`pending`). */
export interface Tab {
  routes: Screen[]
  /** The saved stack of a restored tab that has not been opened yet (session.ts). */
  pending?: RestoreTarget[]
}

/** At most this many tabs. */
export const MAX_TABS = 9

// Presence is shared by the renderer. A late repaint from an old session must not release its successor's lease.
let presenceOwner: AppStore | undefined

export class AppStore {
  /**
   * The tabs: each is its own navigation stack and exactly one is active. `routes` and `screen` are
   * the active tab's stack and its top, so everything that pushes, pops or reads the stack works on
   * the tab in front without knowing tabs exist; switching tabs just changes which array they see.
   */
  tabs: Tab[] = [{ routes: [] }]
  activeTab = 0
  get routes(): Screen[] {
    return this.tabs[this.activeTab]!.routes
  }

  set routes(value: Screen[]) {
    this.tabs[this.activeTab]!.routes = value
  }

  overlays: Overlay[] = []
  /** Help-authoring mode (:helpkeys): F1 shows every help slot's key. */
  helpKeys = false
  /** Latest update-check result for this binary (updates.ts). */
  updateStatus?: UpdateStatus
  /** True while an update check request is in flight. */
  updateChecking = false
  focus: 'content' | 'sidebar' | 'assistant' = 'content'
  /** The assistant panel (kept while closed, so reopening finds the conversation). */
  assistant?: AssistantPanel
  assistantOpen = false
  width = 120
  height = 40
  client?: TuiClient
  meta?: MetaDataDocument
  /** The search index over the metadata, built once per metadata document. */
  index?: MetaDataIndex
  version?: VersionInfo
  extensions = new Extensions()
  target?: Target
  settings: Settings
  status: Status
  /** Print jobs queued from this session, followed until they end. */
  readonly printTracker: PrintTracker
  /** The screen as drawn, as text (set by main.tsx from the renderer; tests set the test frame). */
  captureScreen?: () => string
  flashText?: { text: string; kind: 'info' | 'error'; at: number }
  /** The screen saver or lock, when shown. */
  lock?: Overlay
  readonly history = new History('commands')
  readonly filterHistory = new History('filters')
  /** The last saved changes of this session (edit-guard.ts), oldest first; Ctrl+Z and :undo take the newest. */
  undoStack: UndoEntry[] = []
  lastMenuSection = 0
  /** Last visited category in SettingsOverlay during this session (overlays/settings.tsx). */
  lastSettingsCategory?: string
  lastInput = Date.now()
  sidebarFactory?: (store: AppStore) => SidebarLike
  /** How to sign in again (profile switch, sign out); set by main. */
  signInDeps?: import('./screens/signin').SignInDeps
  /** Monotonic counter bumped by F5 so ErrorBoundary can recover a crashed screen. */
  errorRetry = 0
  /** Opens text in $EDITOR and returns the edited text (set by main; suspends the renderer). */
  editExternal: (text: string) => Promise<string> = async () => { throw new Error('no external editor in this session') }
  /** Copies text to the clipboard (set by main); returns how it was copied, or undefined when there is no clipboard. */
  copyText: (text: string) => string | undefined = () => undefined
  sidebar?: SidebarLike
  /** How this terminal numbers its legacy shifted F-keys (keys/fkeys.ts; QQQ_FKEYS overrides). */
  fkeyProfile: LegacyProfile = legacyProfile()
  /** One-row bar: the Shift row is shown instead of the primary row until this time (after a Shift+F press). */
  shiftRowUntil = 0
  private shiftRowTimer?: ReturnType<typeof setTimeout>
  /** What the open screens follow on the realtime stream (live.ts). */
  readonly live = new LiveHub()
  /** The in-app notification list and how it reaches the terminal (notify.ts). */
  readonly notifications = new Notifications(this)
  /** A stream of realtime messages to use instead of the server's (tests). */
  streamSource?: (signal: AbortSignal) => AsyncIterable<RealtimeMessage>
  /** When this client last wrote each record (`table:pk`), to tell its own change events from others'. */
  private ownWrites = new Map<string, number>()
  private listeners = new Set<Listener>()
  private timers: Array<ReturnType<typeof setInterval>> = []
  /** Timers run (the clock, the ping; screens' repaint while loading); off in tests. */
  readonly liveTimers: boolean
  private streamAbort?: AbortController
  private readonly quitImpl: () => void
  private paintQueued = false

  constructor(options: StoreOptions) {
    this.settings = options.settings
    this.quitImpl = options.quit
    this.target = options.target
    setTheme(options.settings.theme)
    this.settings.liveUpdates ??= readLiveUpdates()
    this.settings.notifications ??= readNotifyMode()
    this.live.setEnabled(this.settings.liveUpdates)
    this.notifications.mode = this.settings.notifications
    this.live.sender = (connectionId, add, remove) => this.client!.call('updateRealtimeSubscriptions', { json: { connectionId, add, remove } })
    setReaderMode(Boolean(options.settings.screenReader))
    setAscii(options.settings.ascii || Boolean(options.settings.screenReader))
    this.status = {
      server: options.target?.server ?? '', profile: options.target?.name ?? '', user: '', auth: '', apiVersion: '…', pingMs: null,
      stream: 'off', lastEvent: 'no events yet', jobs: 'n/a', build: options.build ?? 'dev', clock: clock(readerMode()),
    }
    this.liveTimers = Boolean(options.timers)
    this.printTracker = new PrintTracker(this, 1000, Boolean(options.timers))
    if (options.timers) this.startClock()
  }

  private clockTimer?: ReturnType<typeof setInterval>

  /** The footer clock and the idle check; started again by `connect` after a server switch disposed it. */
  private startClock(): void {
    if (this.clockTimer) return
    this.clockTimer = setInterval(() => {
      this.status.clock = clock(readerMode())
      this.checkIdle()
      this.bump()
    }, this.clockIntervalMs)
    this.timers.push(this.clockTimer)
  }

  /** The clock repaints every second; in screen-reader mode once a minute (each repaint is something to announce). */
  get clockIntervalMs(): number {
    return readerMode() ? 60_000 : 1000
  }

  private restartClock(): void {
    if (!this.clockTimer) return
    clearInterval(this.clockTimer)
    this.timers = this.timers.filter((t) => t !== this.clockTimer)
    this.clockTimer = undefined
    this.startClock()
  }

  // ---- rendering ----

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Asks for a repaint (coalesced). */
  bump(): void {
    if (this.paintQueued) return
    this.paintQueued = true
    queueMicrotask(() => {
      this.paintQueued = false
      this.syncPresence()
      this.announceFocus()
      this.onNavigate?.()
      for (const l of this.listeners) l()
    })
  }

  get screen(): Screen | undefined {
    return this.routes[this.routes.length - 1]
  }

  /**
   * Puts a tab in front. The tab being left keeps its screens and their state untouched; the one
   * entered resumes its top screen (a record reloads, so it is fresh after a time in the background).
   * Presence follows on the next repaint (syncPresence), so only the tab in front holds a lease.
   */
  selectTab(index: number): void {
    if (index < 0 || index >= this.tabs.length || index === this.activeTab) return
    this.closeNavOverlays()
    this.activeTab = index
    this.focus = 'content'
    this.tabEntered?.(this.tabs[index]!)
    this.screen?.resume?.()
    this.bump()
  }

  /** Adds a tab (in front) with the given stack; the caller checks MAX_TABS. */
  addTab(routes: Screen[] = [], pending?: RestoreTarget[]): void {
    this.closeNavOverlays()
    this.tabs.push({ routes, ...(pending ? { pending } : {}) })
    this.activeTab = this.tabs.length - 1
    this.focus = 'content'
    this.bump()
  }

  /** Removes a tab and disposes its screens; the neighbour on the left (or the first) comes to the front. */
  removeTab(index: number): void {
    if (this.tabs.length <= 1 || index < 0 || index >= this.tabs.length) return
    this.closeNavOverlays()
    const [gone] = this.tabs.splice(index, 1)
    for (const s of gone!.routes) s.dispose?.()
    if (index === this.activeTab) {
      this.activeTab = Math.max(0, index - 1)
      this.tabEntered?.(this.tabs[this.activeTab]!)
      this.screen?.resume?.()
    } else if (index < this.activeTab) this.activeTab--
    this.focus = 'content'
    this.bump()
  }

  /** Drops every tab but a single empty one (the server was switched or the user signed out). */
  clearTabs(): void {
    for (const t of this.tabs) for (const s of t.routes) s.dispose?.()
    this.tabs = [{ routes: [] }]
    this.activeTab = 0
  }

  /** Builds a restored tab's stack when it comes to the front (set by session.ts). */
  tabEntered?: (tab: Tab) => void
  /** Tab keys (Ctrl+T, Ctrl+W, Ctrl+PageUp/PageDown, Alt+Left/Right); set by tabs.ts. True when the key was used. */
  tabKeys?: (key: Key, phase: 'before' | 'after') => boolean
  /** Called on every repaint: lets session.ts notice a changed set of screens (debounced save). */
  onNavigate?: () => void
  /** Runs first when quitting (session.ts saves the session). */
  onQuit?: () => void
  /** Runs when the store is disposed (session.ts drops its pending save). */
  onDispose?: () => void

  get singleKeys(): boolean {
    return this.settings.singleKeys
  }

  /** The linear layout: the setting, or screen-reader mode (which does not change the saved setting). */
  get linear(): boolean {
    return this.settings.linear || Boolean(this.settings.screenReader)
  }

  get showSidebar(): boolean {
    return !this.linear &&this.width >= 100 && Boolean(this.meta) && Boolean(this.sidebar)
  }

  // ---- navigation ----

  /** Replaces the metadata and rebuilds the search index (once per document). */
  setMeta(meta: MetaDataDocument): void {
    this.meta = hideRunnerApps(meta, this.extensions.has(SQL_EXTENSION))
    this.index = new MetaDataIndex(meta)
  }

  /** Dialogs that belong to the screen they were opened on (the F9 menu) close when navigation happens. */
  private closeNavOverlays(): void {
    this.overlays = this.overlays.filter((o) => !(o as { closesOnNavigate?: boolean }).closesOnNavigate)
  }

  push(screen: Screen): void {
    this.closeNavOverlays()
    this.routes.push(screen)
    this.focus = 'content'
    this.bump()
  }

  /**
   * Tells the presence source which scope is on top (called on every repaint; cheap when unchanged).
   * The screen saver or lock keeps the lease on the scope that was on top (the extension has no idle
   * state: the user stays as a viewer rather than vanishing from the others' screens, as a person
   * who stepped away from a record) and waking re-syncs.
   */
  private syncPresence(): void {
    if (this.lock || presenceOwner !== this) return
    presenceSource().enter?.(this.screen?.presenceScope?.())
  }

  /** Replaces the top screen (a form that saved becomes the record). */
  replace(screen: Screen): void {
    this.closeNavOverlays()
    const old = this.routes.pop()
    old?.dispose?.()
    this.routes.push(screen)
    this.bump()
  }

  /** Back one screen; the screen below resumes with its state intact. */
  back(): void {
    this.closeNavOverlays()
    if (this.routes.length <= 1) {
      if (!this.linear && this.sidebar && this.showSidebar) this.focus = 'sidebar'
      this.bump()
      return
    }
    const old = this.routes.pop()
    old?.dispose?.()
    this.screen?.resume?.()
    this.bump()
  }

  /** Back to the first screen (home). */
  home(): void {
    this.closeNavOverlays()
    while (this.routes.length > 1) this.routes.pop()?.dispose?.()
    this.screen?.resume?.()
    this.bump()
  }

  // ---- the assistant panel ----

  /** Where the assistant panel is drawn: beside the screen, over the whole body (narrow), or not at all. */
  assistantLayout(): { mode: 'side'; width: number } | { mode: 'full' } | undefined {
    if (!this.assistantOpen || !this.assistant) return undefined
    return this.width >= SIDE_MIN_WIDTH ? { mode: 'side', width: sideWidth(this.width) } : { mode: 'full' }
  }

  /** Opens (and focuses) the panel; with a question, asks it. Without the extension it says so instead. */
  openAssistant(question?: string): void {
    if (!this.extensions.has('assistant')) {
      this.flash(`the assistant needs the assistant extension (qbit-assistant), which this server does not have (installed: ${this.extensions.describe() || 'none'})`, 'error')
      return
    }
    this.closeNavOverlays()
    this.assistant ??= new AssistantPanel(this)
    this.assistantOpen = true
    this.focus = 'assistant'
    this.assistant.capturePageContext()
    for (const exchange of this.assistant.exchanges) {
      for (const proposal of exchange.answer?.pendingActions ?? []) {
        if (proposal.actionKind === 'save_dashboard' && !exchange.actionStates?.[proposal.actionId]?.busy) {
          void this.assistant.refreshPendingAction(exchange, proposal.actionId)
        }
      }
    }
    void this.assistant.loadConfig()
    if (question?.trim()) this.assistant.askWhenReady(question)
    this.bump()
  }

  /** Closes the panel (the conversation stays for the next open). */
  closeAssistant(): void {
    this.assistant?.closeReviews()
    this.assistantOpen = false
    if (this.focus === 'assistant') this.focus = 'content'
    this.bump()
  }

  /**
   * F12 (and Ctrl+G, and `:ask` without a question): shows the panel (focus on the question line,
   * the current screen as context) or hides it. Hiding keeps the conversation, the context and the
   * draft; the next press shows them again. When the panel is shown but the screen beside it has the
   * focus, the press goes back to the question line instead.
   */
  toggleAssistant(): void {
    if (!this.assistantOpen) return this.openAssistant()
    // shown beside a screen that has the focus (a link was opened from it): back to the question line
    if (this.focus !== 'assistant') {
      this.focus = 'assistant'
      return this.bump()
    }
    this.closeAssistant()
  }

  // ---- overlays and messages ----

  open(overlay: Overlay): void {
    this.overlays.push(overlay)
    this.bump()
  }

  closeOverlay(overlay?: Overlay): void {
    if (!overlay) this.overlays.pop()
    else this.overlays = this.overlays.filter((o) => o !== overlay)
    this.bump()
  }

  /** The CLI equivalent dialog; copies at once when the preference is on. */
  showCli(command: string): void {
    this.open(new CliCommandOverlay(this, command))
  }

  message(text: string, kind: 'info' | 'error' = 'info', title?: string): void {
    this.open(new MessageOverlay(this, text, kind, title))
  }

  /** A short note in the status area that fades on its own. */
  /** How the current screen's load shows now (Settings > Loading progress): dialog, status-line bar, or nothing. */
  loadingDisplay(now: number = Date.now()): 'modal' | 'bar' | undefined {
    if (this.focus !== 'content' && this.focus !== 'sidebar') return undefined
    return loadDisplay(this.screen?.loadProgress?.(), this.settings.loading ?? DEFAULT_LOAD_SETTINGS, now)
  }

  flash(text: string, kind: 'info' | 'error' = 'info'): void {
    this.flashText = { text, kind, at: Date.now() }
    this.bump()
    setTimeout(() => {
      if (this.flashText && Date.now() - this.flashText.at >= 3900) {
        this.flashText = undefined
        this.bump()
      }
    }, 4000)
  }

  confirm(text: string, onYes: () => void, onNo?: () => void): void {
    this.open(new ConfirmOverlay(this, text, onYes, onNo))
  }

  /** Requests belong to the sign-in that was current when they started. */
  authGeneration = 0

  private signingIn(): boolean {
    return this.tabs.some((tab) => tab.routes.some((r) => r.kind === 'signin' || r.kind === 'splash'))
  }

  /**
   * The server answered 401 mid-use: the sign-in screen opens on top of the current screens and,
   * once signed in again, the screen that was open refreshes (nothing typed in a form is lost).
   */
  sessionExpired(client: TuiClient, generation: number): void {
    const current = () => this.client === client && this.authGeneration === generation && this.screen && !this.signingIn()
    if (!this.target || !this.signInDeps || !current()) return
    if (process.env.QQQ_TOKEN) {
      this.flash('QQQ_TOKEN was rejected. Replace or unset it and restart qqq ui.', 'error')
      return
    }
    const target = this.target
    const deps = this.signInDeps
    void import('./screens/signin').then(({ SignInScreen }) => {
      if (!current()) return
      this.push(new SignInScreen(this, deps, target, 'your session expired: sign in again to continue where you were', true))
    })
  }

  /** Resume background work only after the replacement session has been verified. */
  onReauthenticated(): void {
    this.authGeneration++
    if (!this.liveTimers) return
    this.loadJobs()
    if (this.streamAbort) {
      this.streamAbort.abort()
      this.streamAbort = undefined
      this.startStream()
    }
  }

  error(error: unknown): void {
    this.message(errorText(error), 'error')
  }

  /** Runs async work; failures become an error message instead of an unhandled rejection. */
  run<T>(work: Promise<T>, onDone?: (value: T) => void): void {
    work.then((value) => {
      onDone?.(value)
      this.bump()
    }).catch((e) => this.error(e))
  }

  // ---- keys ----

  handleKey(input: Key): void {
    this.lastInput = Date.now()
    // keypad Enter/digits/arrows (kitty protocol: kpenter, kp7, kpup…) act as their main-keyboard keys
    const raw = normalizeKeypad(input)
    // Ctrl+F / Ctrl+B page forward and back everywhere: no terminal or tmux intercepts them
    let key: Key = raw.ctrl && (raw.name === 'f' || raw.name === 'b') ? { name: raw.name === 'f' ? 'pagedown' : 'pageup', sequence: '' } : raw
    // F-key fallbacks for terminals that take the F-keys: Esc then a digit (arrives as Alt+digit) or Ctrl+digit; 0 is F10.
    // Skip Ctrl+Alt+digit (Windows AltGr sends Ctrl+Alt for @, #, {, [, ], }, ~ on international keyboards).
    const digit = /^[0-9]$/.test(raw.name) ? raw.name : /^[0-9]$/.test(raw.sequence?.slice(-1) ?? '') && raw.meta ? raw.sequence.slice(-1) : undefined
    if (digit !== undefined && (raw.meta || raw.ctrl) && !(raw.ctrl && raw.meta)) key = { name: `f${digit === '0' ? 10 : digit}`, sequence: '' }
    // Shift+F1…F12 (any terminal's form, keys/fkeys.ts) are the Shift bank: shift+f1…shift+f12
    key = bankKey(key, this.fkeyProfile)
    // the user's key bindings (keys.json): a remap acts as the other key, anywhere
    const bound = this.userKeys.lookup.get(keyId(key) ?? '')
    if (bound?.action.kind === 'key') key = bound.action.key
    const flash = this.flashText
    try {
      if (bound?.action.kind === 'command' && this.commandKeysAllowed()) void this.commands().run(bound.action.line)
      else this.dispatch(key)
    } catch (e) {
      this.error(e)
    }
    this.announceFocus(flash, true)
    this.bump()
  }

  /** keys.json as read at start (`:keys reload` reads it again). */
  userKeys: UserKeys = loadUserKeys()
  /** The "entries ignored" line, shown once after sign-in (a reload shows it at once). */
  private userKeysNote? = ignoredNote(this.userKeys)

  reloadUserKeys(): UserKeys {
    this.userKeys = loadUserKeys()
    this.userKeysNote = undefined
    this.bump()
    return this.userKeys
  }

  /** A command binding fires only where typing is safe: no lock, no dialog, no text field or assistant question line. */
  private commandKeysAllowed(): boolean {
    if (this.lock || this.overlays.length) return false
    if (this.focus === 'assistant' && this.assistantOpen) return false
    return !(this.screen?.capturesText?.() ?? false)
  }

  /**
   * Screen-reader mode: a focus change writes a short description of the focused item to the status
   * line. Called after every key (`before` is the flash from before it: one this key produced, an error
   * or a saved note, is not replaced) and on every repaint (rows that arrive after the screen opened;
   * only a description of ours or no message at all is replaced).
   */
  private lastFocus?: string
  private announcement?: AppStore['flashText']
  private announceFocus(before?: AppStore['flashText'], afterKey = false): void {
    if (!readerMode() || this.lock || this.overlays.length || this.focus !== 'content') return
    let focus: ReturnType<typeof describeFocus>
    try {
      focus = describeFocus(this.screen)
    } catch {
      return
    }
    if (!focus || focus.id === this.lastFocus) return
    if (afterKey ? this.flashText !== before : Boolean(this.flashText) && this.flashText !== this.announcement) return
    this.lastFocus = focus.id
    this.flash(focus.text)
    this.announcement = this.flashText
  }

  /** Bracketed paste: to the top dialog, else the screen, when it takes text. */
  handlePaste(text: string): void {
    this.lastInput = Date.now()
    const top = (this.lock ?? this.overlays[this.overlays.length - 1]) as { paste?: (t: string) => void } | undefined
    const target = top ?? (this.focus === 'assistant' && this.assistantOpen ? this.assistant : this.screen as { paste?: (t: string) => void } | undefined)
    try {
      target?.paste?.(text)
    } catch (e) {
      this.error(e)
    }
    this.bump()
  }

  private dispatch(key: Key): void {
    if (this.lock) {
      this.lock.onKey(key)
      return
    }
    const top = this.overlays[this.overlays.length - 1]
    if (top) {
      top.onKey(key)
      return
    }
    // the loading dialog is modal: Esc hides it (the status line keeps the progress), F10 still quits,
    // and the tab keys still work (another tab is not the page that is loading)
    if (this.loadingDisplay() === 'modal') {
      if (this.tabKeys?.(key, 'before') || this.tabKeys?.(key, 'after')) return
      if (key.name === 'escape') {
        this.screen!.loadProgress!()!.dismissed = true
      } else if (key.name === 'f10') this.requestQuit()
      return
    }
    // Ctrl+PageUp/PageDown and Alt+Left/Right switch tabs before any screen sees them (grids use those keys unmodified)
    if (this.tabKeys?.(key, 'before')) return
    const screen = this.screen
    if (this.focus === 'content' && screen?.claimsKey?.(key) && screen.onKey(key)) return
    // Ctrl+P prints what you see on every screen; Print Screen too when the terminal passes it on
    // (kitty keyboard protocol); F8 prints where the screen has no Delete for it
    if ((key.ctrl && key.name === 'p') || key.name === 'printscreen' || (key.name === 'f8' && this.fkeys().find((k) => k.n === 8)?.label === 'Print')) return printScreen(this)
    const shifted = shiftNumber(key)
    if (shifted !== undefined) return this.commands().shiftKey(shifted)
    if (key.name === 'f1') return this.commands().help()
    if (this.backslash && charOf(key) === '?') {
      this.backslash = false
      return this.commands().help()
    }
    if (key.name === 'f2') return this.commands().search()
    if (key.ctrl && key.name === 'k') return this.commands().palette()
    if (key.name === 'f9') return this.commands().menu()
    if (key.ctrl && key.name === 'o') return this.commands().servers()
    // Ctrl+Z undoes the last saved change (not while a text field has the keys)
    if (key.ctrl && key.name === 'z' && !screen?.capturesText?.()) return undoLast(this)
    if (key.ctrl && key.name === 'r') return this.reloadMetadata()
    if (key.name === 'f10') return this.requestQuit()
    // F12 shows and hides the Assistant panel (Ctrl+G where the terminal or the OS takes F12); F11 is reserved
    if (key.name === 'f12' || (key.ctrl && key.name === 'g')) return this.toggleAssistant()
    if (this.focus === 'assistant' && this.assistantOpen && this.assistant) {
      // the panel has every other key while it has focus (text goes to the question line)
      this.assistant.onKey(key)
      return
    }
    if (this.focus === 'sidebar' && this.sidebar && this.showSidebar) {
      if (this.sidebar.onKey(key)) return
    } else if (screen?.onKey(key)) {
      return
    }
    const typing = screen?.capturesText?.() ?? false
    // Ctrl+T and Ctrl+W come after the screen: a text field's Ctrl+W (delete word) and a form's Ctrl+T win
    if (!typing && this.tabKeys?.(key, 'after')) return
    switch (key.name) {
      case 'escape':
        if (this.focus === 'sidebar') this.focus = 'content'
        else this.back()
        return
      case 'tab':
        if (this.showSidebar) this.focus = this.focus === 'sidebar' ? 'content' : 'sidebar'
        return
      case 'f5':
        this.errorRetry++
        screen?.refresh?.()
        return
      case 'f3': case 'f4': case 'f6': case 'f7': case 'f8':
        this.flash(`${key.name.toUpperCase()} does nothing on this screen`)
        return
      default:
        break
    }
    if (typing) return
    const ch = charOf(key)
    if (ch === ':') return this.commands().commandLine()
    if (ch === '?') return this.commands().help()
    if (ch === '/' || ch === '.' || ch === '\\') return this.pendingBackslash(ch)
    this.backslash = false
    if (this.singleKeys && ch === 'v') return this.commands().viewSettings()
  }

  private backslash = false
  /** `/` and `.` open the search; a backslash followed by `?` is an alias of `?` (the keyboard reference). */
  private pendingBackslash(ch: string): void {
    if (ch === '\\') {
      this.backslash = true
      return
    }
    this.backslash = false
    this.commands().palette()
  }

  /** The command layer (menu, palette, `:` line); set by commands.ts to avoid an import cycle. */
  commandsImpl?: (store: AppStore) => CommandsLike
  commands(): CommandsLike {
    return this.commandsImpl!(this)
  }

  // ---- quitting ----

  /** F10: a small dialog with Quit, Reset (home screen) and Cancel. */
  requestQuit(): void {
    this.open(new ChoiceOverlay<'quit' | 'reset' | 'cancel'>(this, 'Quit qqq?', [
      { label: 'Quit', value: 'quit', detail: 'end the program' },
      { label: 'Reset: go to the home screen', value: 'reset', detail: 'keeps the session' },
      { label: 'Cancel', value: 'cancel', detail: 'Esc' },
    ], (choice) => {
      if (choice === 'quit') this.guard('quit', () => this.quit())
      else if (choice === 'reset') this.reset()
    }, 'Enter chooses'))
  }

  /** Warns about unsaved forms or running processes before `then`. */
  private guard(what: 'quit' | 'reset', then: () => void): void {
    // quitting ends every tab; a reset only touches the one in front
    const all = what === 'quit' ? this.tabs.flatMap((t) => t.routes) : this.routes
    const dirty = all.some((s) => s.dirty?.())
    const busy = all.some((s) => s.busy?.())
    if (!dirty && !busy) return then()
    const where = what === 'quit' && this.tabs.length > 1 ? ' (in some tab)' : ''
    const warn = dirty ? `A form has unsaved changes${where} that will be lost.` : `A process is still running${where}; it continues on the server.`
    this.confirm(`${warn} ${what === 'quit' ? 'Quit' : 'Reset'} anyway?`, then)
  }

  /**
   * Reset: closes dialogs and every screen above Home (after the same warning), refreshes the
   * metadata, and returns to Home with the Apps tree focused. The session and profile stay.
   */
  reset(): void {
    this.guard('reset', () => {
      this.overlays = []
      while (this.routes.length > 1) this.routes.pop()?.dispose?.()
      this.sidebar = this.sidebarFactory?.(this) ?? this.sidebar
      this.screen?.resume?.()
      this.focus = this.showSidebar ? 'sidebar' : 'content'
      this.reloadMetadata('reset: home screen, metadata refreshed')
      this.bump()
    })
  }

  quit(): void {
    this.onQuit?.()
    this.dispose()
    this.quitImpl()
  }

  dispose(): void {
    this.authGeneration++
    this.client?.clearCaches()
    this.onDispose?.()
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    if (this.shiftRowTimer) clearTimeout(this.shiftRowTimer)
    this.shiftRowTimer = undefined
    this.clockTimer = undefined
    this.streamAbort?.abort()
    this.streamAbort = undefined
    this.live.setConnection(undefined)
    this.notifications.reset()
    if (presenceOwner === this) {
      presenceOwner = undefined
      setPresenceSource(undefined)
    }
    this.printTracker.dispose()
    this.assistant?.dispose()
    for (const t of this.tabs) for (const s of t.routes) s.dispose?.()
  }

  // ---- connection ----

  /** The public version endpoint and a warm cache cannot confirm that a session is valid. */
  async connect(client: TuiClient): Promise<void> {
    this.client?.clearCaches()
    this.client = client
    client.onWrite = (table, pk) => this.noteWrite(table, pk)
    this.status.server = client.server
    // a read that hit connection trouble is being sent again: say so, and mark the parts still loading
    client.onRetry = ({ attempt, max }) => {
      this.flash(`connection trouble · retrying (${attempt}/${max})…`)
      this.screen?.loadProgress?.()?.retrying(attempt, max)
    }
    const [version, meta] = await Promise.all([client.version(), client.metaData(true)])
    this.authGeneration++
    this.version = version
    this.extensions.load(version)
    this.setMeta(meta)
    presenceOwner = this
    setPresenceSource(collaborationPresence(this.extensions.registry, client, this.status.user))
    this.status.apiVersion = version.apiVersion
    this.sidebar = this.sidebarFactory?.(this)
    this.bump()
  }

  /** Called once the splash or sign-in route has been removed. */
  startBackgroundWork(): void {
    const client = this.client
    if (!client) return
    if (this.liveTimers) {
      this.startClock()
      const ping = () => client.ping().then((ms) => { this.status.pingMs = ms }).catch(() => { this.status.pingMs = null }).finally(() => this.bump())
      ping()
      this.timers.push(setInterval(ping, 5000))
      this.loadJobs()
      this.timers.push(setInterval(() => this.loadJobs(), 15000))
      this.startStream()
    }
    if (this.userKeysNote) {
      this.flash(this.userKeysNote, 'error')
      this.userKeysNote = undefined
    }
    this.bump()
  }

  private loadJobs(): void {
    const client = this.client
    if (!client || this.signingIn()) return
    const generation = this.authGeneration
    if (!(this.version?.features ?? []).includes('durableJobs')) {
      this.status.jobs = 'n/a'
      return
    }
    client.data<{ activeCount?: number; jobs?: JobInfo[] }>('listJobs', { query: { scope: 'mine', state: 'active' } })
      .then((r) => {
        if (generation !== this.authGeneration) return
        this.status.jobs = String(r.activeCount ?? r.jobs?.length ?? 0)
        // a job that left the active list is a notification (the stream may not be there to say so)
        this.notifications.pollJobs(r.jobs ?? [], () => client.data<{ jobs?: JobInfo[] }>('listJobs', { query: { scope: 'mine', state: 'recent' } }).then((x) => x.jobs ?? []))
      })
      .catch(() => { if (generation === this.authGeneration) this.status.jobs = 'n/a' })
      .finally(() => this.bump())
  }

  /** The realtime stream: state in the footer, last event, reconnect with backoff, heartbeat timeout. */
  startStream(): void {
    if ((!this.streamSource && !(this.version?.features ?? []).includes('realtime')) || !this.client || !this.target) {
      this.status.stream = 'n/a'
      return
    }
    const abort = new AbortController()
    this.streamAbort = abort
    const target = this.target
    let delay = 1000
    const loop = async () => {
      while (!abort.signal.aborted) {
        this.status.stream = this.status.stream === 'off' ? 'connecting' : 'reconnecting'
        this.bump()
        try {
          const credential = this.streamSource ? { cookie: undefined, bearer: undefined } : await currentCredential({ store: storeFor(), target, clientChannel: TUI_CHANNEL })
          if (abort.signal.aborted) return
          let heartbeat = 30_000
          let last = Date.now()
          const watchdog = setInterval(() => { if (Date.now() - last > heartbeat * 2) inner.abort() }, 5000)
          const inner = new AbortController()
          const onAbort = () => inner.abort()
          abort.signal.addEventListener('abort', onAbort, { once: true })
          try {
            for await (const message of this.streamSource ? this.streamSource(inner.signal) : openRealtimeStream({ baseUrl: target.server, clientChannel: TUI_CHANNEL, signal: inner.signal, headers: credential.cookie ? { Cookie: credential.cookie } : undefined, token: () => credential.bearer })) {
              if (abort.signal.aborted) return
              last = Date.now()
              delay = 1000
              this.status.stream = 'connected'
              if (message.event === 'hello') {
                const hello = (message.data ?? {}) as { heartbeatSeconds?: number; connectionId?: string }
                heartbeat = Number(hello.heartbeatSeconds ?? 30) * 1000
                // a new connection: the screens' channels are subscribed on it again
                this.live.setConnection(hello.connectionId)
              } else {
                this.status.lastEvent = `${message.event} @ ${clock()}`
                realtimeEvents.note()
                this.onStreamEvent(message.event, message.data)
              }
              this.onRealtime?.(message.event, message.data)
              this.bump()
            }
          } finally {
            clearInterval(watchdog)
            abort.signal.removeEventListener('abort', onAbort)
          }
        } catch {
          // reconnect below
        }
        if (abort.signal.aborted) return
        this.status.stream = 'reconnecting'
        this.bump()
        await new Promise<void>((resolve) => {
          const onWaitAbort = () => { clearTimeout(timer); resolve() }
          const timer = setTimeout(() => { abort.signal.removeEventListener('abort', onWaitAbort); resolve() }, delay)
          abort.signal.addEventListener('abort', onWaitAbort, { once: true })
        })
        delay = Math.min(30_000, delay * 2)
      }
    }
    void loop()
  }

  /** One realtime event (not hello): the open screens, the notifications, and the server's metadata. */
  private onStreamEvent(event: string, data: unknown): void {
    try {
      this.live.dispatch(event, data)
      this.notifications.onEvent(event, data)
      if (event === 'metadata.changed' || event === 'resync') this.reloadMetadata()
    } catch {
      // a screen's failure must not end the stream
    }
  }

  private metadataReload?: { client: TuiClient; generation: number; again: boolean }

  /** A change during a read requires a fresh snapshot. Collapse a burst into one trailing read. */
  reloadMetadata(success = 'metadata refreshed'): void {
    const client = this.client
    if (!client || this.signingIn()) return
    const generation = this.authGeneration
    const pending = this.metadataReload
    if (pending?.client === client && pending.generation === generation) {
      pending.again = true
      client.clearCaches()
      return
    }
    const request = this.metadataReload = { client, generation, again: false }
    const current = () => this.client === client && generation === this.authGeneration && !this.signingIn()
    const refresh = async () => {
      try {
        do {
          request.again = false
          const cleared = client.invalidateMetadata()
          const meta = await client.metaData(true).catch(() => undefined)
          if (!current()) return
          if (request.again) continue
          // Do not offer a stale menu when visibility may have changed.
          this.setMeta(meta ?? {})
          if (!meta) this.flash('metadata unavailable · Ctrl+R retries', 'error')
          else if (!cleared) this.flash('metadata refreshed · could not clear local cache', 'error')
          else this.flash(success)
        } while (request.again)
      } finally {
        if (this.metadataReload === request) this.metadataReload = undefined
      }
    }
    this.run(refresh())
  }

  /** Records that this client just wrote a record (the client calls this on update and delete). */
  noteWrite(table: string, pk: unknown): void {
    const now = Date.now()
    for (const [k, at] of this.ownWrites) if (now - at > 10_000) this.ownWrites.delete(k)
    this.ownWrites.set(`${table}:${String(pk)}`, now)
  }

  /** Whether a name or id is the signed-in user's. */
  isSelf(who: string | undefined): boolean {
    if (!who) return false
    const w = who.trim().toLowerCase()
    return [this.status.userId, this.status.user].some((x) => Boolean(x) && x!.trim().toLowerCase() === w)
  }

  /**
   * Whether a record.changed event is this client's own save: the event names the signed-in user,
   * or (the server may name the user differently, or not at all) this client wrote that record
   * within the last 3 seconds.
   */
  isOwnChange(table: string, pk: unknown, changedBy?: string): boolean {
    return this.isSelf(changedBy) || this.wroteRecently(table, pk)
  }

  /** Whether this client saved that record within the last 3 seconds. */
  wroteRecently(table: string, pk: unknown): boolean {
    const at = this.ownWrites.get(`${table}:${String(pk)}`)
    return at !== undefined && Date.now() - at < 3000
  }

  /** Realtime events for the presence and extension hooks. */
  onRealtime?: (event: string, data: unknown) => void

  // ---- misc ----

  remember(item: Omit<RecentItem, 'at'>): void {
    if (!this.client) return
    try {
      addRecent(this.client.server, item)
    } catch {
      // not critical
    }
  }

  setTheme(name: string): void {
    const t = setTheme(name)
    this.settings.theme = t.name
    this.applyBackground(t.bg)
    this.bump()
  }

  /** Paints the screen's background (set by main: the renderer's background); undefined: the terminal's own. */
  applyBackground: (color: string | undefined) => void = () => undefined

  /** Presses a key as if typed (the mouse layer: a click does what its key does). */
  readonly pressKey = (key: Key): void => this.handleKey(key)

  /** Turns mouse tracking on or off in the terminal (set by main: the renderer's useMouse). */
  applyMouse: (on: boolean) => void = () => undefined

  setMouse(on: boolean): void {
    this.settings.mouse = on
    this.applyMouse(on)
    this.bump()
  }

  setAscii(ascii: boolean): void {
    this.settings.ascii = ascii
    setAscii(ascii || Boolean(this.settings.screenReader))
    this.bump()
  }

  /**
   * Screen-reader mode on or off for this run (reader.ts). The linear layout and ASCII glyphs follow it
   * without changing their own settings; the mouse goes off while it is on and comes back as saved.
   */
  setScreenReader(on: boolean): void {
    this.settings.screenReader = on
    setReaderMode(on)
    setAscii(this.settings.ascii || on)
    this.setMouse(on ? false : readMouse())
    this.status.clock = clock(on)
    this.restartClock()
    if (!this.showSidebar && this.focus === 'sidebar') this.focus = 'content'
    this.lastFocus = undefined
    this.bump()
  }

  resize(width: number, height: number): void {
    this.width = width
    this.height = height
    if (!this.showSidebar && this.focus === 'sidebar') this.focus = 'content'
    if (this.focus === 'assistant' && !this.assistantOpen) this.focus = 'content'
    this.bump()
  }

  /** One-row bar: shows the Shift row for `ms` (keys/shift-bank.ts SHIFT_ROW_MS), then the primary row again. */
  showShiftRow(ms = 2000): void {
    this.shiftRowUntil = Date.now() + ms
    if (this.shiftRowTimer) clearTimeout(this.shiftRowTimer)
    this.shiftRowTimer = setTimeout(() => {
      this.shiftRowTimer = undefined
      this.bump()
    }, ms + 10)
    ;(this.shiftRowTimer as { unref?: () => void }).unref?.()
  }

  /** Whether one-row mode shows the Shift row now. */
  shiftRowShown(): boolean {
    return Date.now() < this.shiftRowUntil
  }

  /** The function-key bar for the current context; from 120 columns also 11 (reserved, blank) and 12 (the Assistant). */
  fkeys(): Array<{ n: number; label: string | null; global: string }> {
    const defaults: Record<number, string> = { 1: 'Help', 2: 'Search', 3: 'View', 4: 'Edit', 5: 'Refresh', 6: 'Filter', 7: 'New', 8: 'Delete', 9: 'Menu', 10: 'Quit' }
    const overrides: FKeyLabels = this.focus === 'assistant' && this.assistantOpen && this.assistant ? this.assistant.fkeys() : this.screen?.fkeys?.() ?? { 3: null, 4: null, 6: null, 7: null, 8: null }
    const keys = Object.entries(defaults).map(([n, label]): { n: number; label: string | null; global: string } => {
      const k = Number(n)
      const shown = k in overrides ? overrides[k]! : label
      // F8 prints on screens that have no Delete for it
      return { n: k, label: k === 8 && shown === null ? 'Print' : shown, global: label }
    })
    if (this.width >= FKEY_WIDE) keys.push({ n: 11, label: null, global: '' }, { n: 12, label: this.extensions.has('assistant') ? 'Ask' : null, global: 'Ask' })
    // a remapped F-key (keys.json "f11": "f12") shows what it now does: the label of the key it acts as
    const base = keys.map((k) => ({ ...k }))
    for (const b of this.userKeys.bindings) {
      if (b.action.kind !== 'key') continue
      const from = /^f(\d+)$/.exec(b.chord)
      const to = /^f(\d+)$/.exec(b.action.to)
      const slot = from && keys.find((k) => k.n === Number(from[1]))
      const target = to && base.find((k) => k.n === Number(to[1]))
      if (slot && target) {
        slot.label = target.label
        slot.global = target.global
      }
    }
    return keys
  }

  themeTokens() {
    return theme()
  }

  private checkIdle(): void {
    // the saver is an animation: a screen reader would announce every frame (`:lock` still locks)
    if (this.lock || !this.client || readerMode()) return
    let minutes = 0
    try {
      minutes = readIdleMinutes()
    } catch {
      minutes = 0
    }
    if (minutes > 0 && Date.now() - this.lastInput > minutes * 60_000) this.commands().lock()
  }
}

/** What the store needs from the sidebar (screens/sidebar.tsx). */
export interface SidebarLike {
  onKey(key: Key): boolean
  render(width: number, height: number, focused: boolean): import('react').ReactNode
}

/** What the store needs from the command layer (commands.ts). */
export interface CommandsLike {
  help(): void
  palette(initial?: string): void
  /** F2: the Search screen. */
  search(initial?: string): void
  menu(): void
  /** The Settings dialog (`F9 › Settings`, `:settings [category]`). */
  settings(category?: string): void
  /** The Servers dialog (Ctrl+O). */
  servers(): void
  reconnect(target: Target): void
  /** Shift+Fn: the Shift bank's key n (keys/shift-bank.ts). */
  shiftKey(n: number): void
  commandLine(initial?: string): void
  viewSettings(): void
  lock(): void
  run(line: string): Promise<void>
}

let secretStoreFactory: () => import('@qrun-io/qqq-core').SecretStore = () => { throw new Error('no secret store') }
export function setSecretStoreFactory(factory: () => import('@qrun-io/qqq-core').SecretStore): void {
  secretStoreFactory = factory
}
function storeFor() {
  return secretStoreFactory()
}

/** The time of day; without seconds in screen-reader mode, where it changes once a minute. */
export function clock(minutes = false): string {
  const t = new Date().toLocaleTimeString('en-GB')
  return minutes ? t.slice(0, 5) : t
}
