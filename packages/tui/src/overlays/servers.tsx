/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The Servers dialog (Ctrl+O, `:servers`, F9 › Connection › Servers): every saved profile in two
 * lines (name, short name, server, status, last used; then who is signed in, the sign-in and the
 * description). Enter switches (the stored sign-in is reused, else the sign-in runs) and Home opens
 * on the new server; n adds, e edits, d removes, * makes the default, r probes again, typing filters.
 */

import { AUTH_MODES, defaultShortName, probeServer, type AuthMode } from '@qrun-io/qqq-core'
import type { Key } from '../keys'
import { charOf } from '../keys'
import { LineEditor } from '../line-editor'
import { ServersModel, ago, statusText, type ProfileInput, type ServerRow } from '../servers'
import type { AppStore } from '../store'
import { glyphs, theme } from '../theme'
import type { Overlay } from '../types'
import { errorText, cellWidth, fitKeyLine, pad, padLeft, trunc, type KeyToken } from '../util/text'
import { ConfirmOverlay, EditorLine, overlayId } from './basic'
import { Frame, Line } from './frame'
import { tokenAt } from '../mouse/hit'
import { pickRow } from '../mouse/keys'
import { Zone } from '../mouse/zone'

/** Key hints in one line of `width` cells, dropping whole tokens with the highest `drop` first (util/text fitKeyLine). */
function hint(tokens: KeyToken[], width: number): string {
  return fitKeyLine(tokens, width, 1)[0] ?? ''
}

export type ServersDensity = 'spacious' | 'compact'

/**
 * Picks vertical density and total frame height for the Servers dialog / splash connect picker.
 * Keeps the spacious rules and inter-row breathing room whenever it fits without demoting the
 * large Query splash header (31 rows) or crowding an 80×24 terminal.
 */
export function serversDialogMetrics(rowCount: number, screenHeight: number, forSplash = false): { density: ServersDensity; height: number; chrome: number; rowGap: number } {
  const count = Math.max(1, rowCount)
  const compactChrome = 6
  const spaciousChrome = 9
  const compactH = Math.max(10, Math.min(30, count * 2 + compactChrome))
  const spaciousH = Math.max(13, Math.min(30, count * 2 + Math.max(0, count - 1) + spaciousChrome))
  const largeHeader = 31
  const canKeepLargeWithCompact = forSplash && screenHeight > largeHeader + compactH + 1
  const spaciousDemotesLarge = canKeepLargeWithCompact && screenHeight <= largeHeader + spaciousH + 1
  const spacious = screenHeight >= (forSplash ? 28 : 26) && !spaciousDemotesLarge
  const density: ServersDensity = spacious ? 'spacious' : 'compact'
  const chrome = spacious ? spaciousChrome : compactChrome
  const rowGap = spacious ? 1 : 0
  const height = forSplash ? (spacious ? spaciousH : compactH) : Math.max(10, Math.min(screenHeight - 2, 30))
  return { density, height, chrome, rowGap }
}

export interface ServerColumnWidths {
  prefixW: number
  padRight: number
  gap: number
  nameW: number
  shortW: number
  serverW: number
  statusW: number
  lastW: number
  showLast: boolean
  stripScheme: boolean
}

/**
 * Allocates tabular column widths inside `inner` cells with an explicit gutter (`gap >= 2` on
 * normal terminals) so adjacent columns never collide, and scales `Name` and `Server` from the
 * actual rows instead of hard-capping `Name` at 16 while leaving empty space on the right.
 */
export function serverColumns(inner: number, rows: ServerRow[], statuses: string[], lastUseds: string[]): ServerColumnWidths {
  const prefixW = inner >= 68 ? 6 : 5
  const padRight = 1
  const usable = Math.max(20, inner - prefixW - padRight)
  const gap = usable >= 62 ? 2 : 1
  const showLast = usable >= 58

  const shortW = Math.min(6, Math.max(5, ...rows.map((r) => cellWidth(r.short))))
  const maxStatus = Math.max(6, ...statuses.map(cellWidth))
  const statusW = usable >= 68 ? Math.min(18, Math.max(13, maxStatus)) : Math.min(14, Math.max(11, maxStatus))
  const lastW = showLast ? Math.min(12, Math.max(9, ...lastUseds.map(cellWidth))) : 0

  const cols = showLast ? 5 : 4
  const fixed = shortW + statusW + lastW + gap * (cols - 1)
  const flex = Math.max(14, usable - fixed)

  const wantName = Math.max(4, ...rows.map((r) => cellWidth(r.name)))
  const wantServerFull = Math.max(6, ...rows.map((r) => cellWidth(r.server)))

  let nameW: number
  let serverW: number
  if (wantName + wantServerFull <= flex) {
    // Both fit without truncation: give Name a tiny cushion (up to 28) and let Server take the rest so Status/Last stay right-anchored.
    nameW = Math.min(Math.max(wantName, 10), 28, Math.max(10, flex - wantServerFull))
    serverW = Math.max(6, flex - nameW)
  } else {
    const maxName = Math.min(28, Math.max(10, Math.floor(flex * 0.4)))
    nameW = Math.max(8, Math.min(wantName, maxName))
    serverW = Math.max(6, flex - nameW)
  }

  const stripScheme = serverW < wantServerFull && serverW < 30
  return { prefixW, padRight, gap, nameW, shortW, serverW, statusW, lastW, showLast, stripScheme }
}

/** Chooses a balanced dialog width: wide enough for full names, URLs and key hints without leaving cavernous empty space. */
export function serversDialogWidth(sw: number, rows: ServerRow[], statuses: string[], lastUseds: string[]): number {
  const maxAllowed = sw >= 96 ? Math.min(sw - 4, 116) : Math.max(30, sw - 2)
  if (maxAllowed <= 98) return maxAllowed
  const wantName = Math.min(28, Math.max(12, ...rows.map((r) => cellWidth(r.name))))
  const wantShort = Math.min(6, Math.max(5, ...rows.map((r) => cellWidth(r.short))))
  const wantServer = Math.min(44, Math.max(24, ...rows.map((r) => cellWidth(r.server))))
  const wantStatus = Math.min(18, Math.max(13, ...statuses.map(cellWidth)))
  const wantLast = Math.min(12, Math.max(10, ...lastUseds.map(cellWidth)))
  // 2 borders + 6 prefix + 8 gutters + 1 right pad + 4 extra breathing room for server column
  const ideal = 2 + 6 + wantName + wantShort + wantServer + wantStatus + wantLast + 8 + 1 + 4
  return Math.min(maxAllowed, Math.max(98, ideal))
}

/** Command keys while the filter is empty; any other character starts the filter (/ starts it too). */
const COMMAND_KEYS = new Set(['n', 'e', 'd', '*', 'r', '/'])

/** The dialog as the start-up profile picker (over the splash): its title, Enter and Esc, the preselected row. */
export interface ServersOverlayOptions {
  title?: string
  /** The Enter hint (`Enter connects`). */
  enterLabel?: string
  /** The Esc hint (`Esc quits`). */
  escLabel?: string
  /** Esc with an empty filter: instead of closing. */
  onEscape?: () => void
  /** The profile the cursor starts on (else the one in use). */
  select?: string
  /** The frame's first row for a screen height (below the splash's header), and only as tall as its rows need. */
  top?: (screenHeight: number) => number
}

export class ServersOverlay implements Overlay {
  readonly id = overlayId('servers')
  readonly filter = new LineEditor('')
  readonly model: ServersModel
  index = 0
  private scroll = 0
  /** A line under the list: what just happened, or why something was refused. */
  note = ''
  noteKind: 'info' | 'error' = 'info'
  /** `/` was pressed: every character goes to the filter. */
  private filtering = false

  constructor(private store: AppStore, private switchTo: (row: ServerRow) => void, model?: ServersModel, readonly options: ServersOverlayOptions = {}) {
    this.model = model ?? new ServersModel({ current: store.target?.name, secrets: store.signInDeps?.secrets, probe: (server) => probeServer(server, { fetch: store.signInDeps?.fetch }), onChange: () => store.bump() })
    const at = options.select !== undefined && this.model.rows.some((r) => r.name === options.select) ? this.model.rows.findIndex((r) => r.name === options.select) : this.model.rows.findIndex((r) => r.isCurrent)
    this.index = Math.max(0, at)
    void this.model.probeAll()
    void this.model.readSignIns()
  }

  list(): ServerRow[] {
    return this.model.visible(this.filter.value)
  }

  selected(): ServerRow | undefined {
    return this.list()[this.index]
  }

  private say(text: string, kind: 'info' | 'error' = 'info'): void {
    this.note = text
    this.noteKind = kind
    this.store.bump()
  }

  paste(text: string): void {
    this.filter.insert(text.replace(/[\r\n]+/g, ' '))
    this.index = 0
  }

  onKey(key: Key): void {
    const list = this.list()
    const ch = charOf(key)
    const commands = !this.filter.value && !this.filtering
    if (key.name === 'escape') {
      if (this.filter.value || this.filtering) {
        this.filter.set('')
        this.filtering = false
        this.index = 0
      } else if (this.options.onEscape) this.options.onEscape()
      else this.store.closeOverlay(this)
    } else if (key.name === 'down') this.index = Math.min(Math.max(0, list.length - 1), this.index + 1)
    else if (key.name === 'up') this.index = Math.max(0, this.index - 1)
    else if (key.name === 'pagedown') this.index = Math.min(Math.max(0, list.length - 1), this.index + 5)
    else if (key.name === 'pageup') this.index = Math.max(0, this.index - 5)
    else if (key.name === 'return') this.switchSelected()
    else if (key.name === 'f7' || (commands && ch === 'n')) this.openForm()
    else if (key.name === 'f4' || (commands && ch === 'e')) {
      const row = this.selected()
      if (row) this.openForm(row.name)
    } else if (key.name === 'f8' || (commands && ch === 'd')) this.removeSelected()
    else if (commands && ch === '*') this.defaultSelected()
    else if (key.name === 'f5' || (commands && ch === 'r')) {
      this.say('probing every server…')
      void this.model.probeAll().then(() => this.say('probed'))
    } else if (commands && ch === '/') this.filtering = true
    else if (this.filter.handle(key)) {
      this.index = 0
      if (!this.filter.value) this.filtering = false
    }
  }

  switchSelected(): void {
    const row = this.selected()
    if (!row) return
    if (row.isCurrent) {
      this.store.closeOverlay(this)
      this.store.flash(`already on ${row.name} (${row.server})`)
      return
    }
    this.store.closeOverlay(this)
    this.switchTo(row)
  }

  private removeSelected(): void {
    const row = this.selected()
    if (!row) return
    if (row.isCurrent) return this.say(`${row.name} is in use; switch to another server first`, 'error')
    this.store.open(new ConfirmOverlay(this.store, `Remove the profile "${row.name}" (${row.server}) and its stored sign-in?`, () => {
      this.model.remove(row.name).then(() => {
        this.index = Math.min(this.index, Math.max(0, this.list().length - 1))
        this.say(`removed ${row.name}`)
      }).catch((e) => this.say(errorText(e), 'error'))
    }))
  }

  private defaultSelected(): void {
    const row = this.selected()
    if (!row) return
    try {
      this.model.setDefault(row.name)
      this.say(`${row.name} is the default profile (qqq and qqq ui use it without --profile)`)
    } catch (e) {
      this.say(errorText(e), 'error')
    }
  }

  openForm(name?: string): void {
    this.store.open(new ProfileFormOverlay(this.store, this.model, name, (saved, message) => {
      const at = this.list().findIndex((r) => r.name === saved)
      if (at >= 0) this.index = at
      this.say(message)
      void this.model.probeAll()
      void this.model.readSignIns()
    }))
  }

  render(sw: number, sh: number) {
    const t = theme()
    const g = glyphs()
    const allStatuses = this.model.rows.map((r) => statusText(this.model.probes.get(r.server)))
    const allLasts = this.model.rows.map((r) => ago(r.lastUsedAt))
    const width = serversDialogWidth(sw, this.model.rows, allStatuses, allLasts)
    const top = this.options.top ? this.options.top(sh) : 1
    const metrics = serversDialogMetrics(this.model.rows.length, sh, Boolean(this.options.top))
    const height = this.options.top ? Math.max(10, Math.min(sh - top - 1, metrics.height)) : metrics.height
    const spacious = metrics.density === 'spacious' && height >= 12
    const chrome = spacious ? 9 : 6
    const rowGap = spacious ? 1 : 0
    const inner = width - 2
    const list = this.list()
    if (this.index >= list.length) this.index = Math.max(0, list.length - 1)

    const cols = serverColumns(inner, this.model.rows, allStatuses, allLasts)
    const sep = ' '.repeat(cols.gap)
    const rightPad = ' '.repeat(cols.padRight)
    const serverDisplay = (url: string) => (cols.stripScheme ? url.replace(/^https?:\/\//, '') : url)
    const statusColor = (server: string) => {
      const p = this.model.probes.get(server)
      if (!p || p.state === 'probing') return t.dim
      return p.state === 'ok' ? t.ok : t.err
    }

    const listHeight = Math.max(2, height - chrome)
    const visibleRows = Math.max(1, Math.floor((listHeight + rowGap) / (2 + rowGap)))
    if (this.index < this.scroll) this.scroll = this.index
    if (this.index >= this.scroll + visibleRows) this.scroll = this.index - visibleRows + 1

    const lines: React.ReactNode[] = []
    const slice = list.slice(this.scroll, this.scroll + visibleRows)
    slice.forEach((r, k) => {
      const i = this.scroll + k
      const sel = i === this.index
      const pointer = sel ? g.pointer : ' '
      const defMark = r.isDefault ? '*' : ' '
      const curMark = r.isCurrent ? g.mark : ' '
      const probe = this.model.probes.get(r.server)
      const down = probe?.state === 'down'
      const nameStr = pad(r.name, cols.nameW)
      const shortStr = pad(r.short, cols.shortW)
      const serverStr = pad(serverDisplay(r.server), cols.serverW)
      const statusStr = pad(statusText(probe), cols.statusW)
      const lastStr = cols.showLast ? padLeft(ago(r.lastUsedAt), cols.lastW) : ''
      const second = [r.user || (r.signIn ? '' : 'not signed in'), this.model.authText(r), r.description].filter(Boolean).join(' · ')
      const indent = ' '.repeat(cols.prefixW)
      const secondLine = indent + pad(second, Math.max(1, inner - cols.prefixW - cols.padRight)) + rightPad
      const bg = sel ? t.selBg : undefined
      // the mouse: either line of a profile selects it, a double-click switches to it (Enter)
      const mouse = pickRow(() => { this.index = i }, () => this.onKey({ name: 'return', sequence: '' }))
      const markerPart = cols.prefixW === 6 ? (
        <>
          <span fg={sel ? t.selFg : t.acc2} bg={bg}>{` ${pointer} `}</span>
          <span fg={sel ? t.selFg : t.acc2} bg={bg}>{defMark}</span>
          <span fg={sel ? t.selFg : t.ok} bg={bg}>{`${curMark} `}</span>
        </>
      ) : (
        <>
          <span fg={sel ? t.selFg : t.acc2} bg={bg}>{` ${pointer}`}</span>
          <span fg={sel ? t.selFg : t.acc2} bg={bg}>{defMark}</span>
          <span fg={sel ? t.selFg : t.ok} bg={bg}>{`${curMark} `}</span>
        </>
      )
      lines.push(
        <Zone key={`${r.name}1`} {...mouse}>
          <box flexShrink={0} height={1}>
            <text flexShrink={0} wrapMode="none" bg={bg}>
              {markerPart}
              <span fg={sel ? t.selFg : down ? t.dim : t.fg} bg={bg}><strong>{nameStr}</strong></span>
              <span fg={sel ? t.selFg : t.dim} bg={bg}>{sep}</span>
              <span fg={sel ? t.selFg : down ? t.dim : t.acc2} bg={bg}>{shortStr}</span>
              <span fg={sel ? t.selFg : t.dim} bg={bg}>{sep}</span>
              <span fg={sel ? t.selFg : down ? t.dim : t.fg} bg={bg}>{serverStr}</span>
              <span fg={sel ? t.selFg : t.dim} bg={bg}>{sep}</span>
              <span fg={sel ? t.selFg : statusColor(r.server)} bg={bg}>{statusStr}</span>
              {cols.showLast && <span fg={sel ? t.selFg : t.dim} bg={bg}>{sep + lastStr}</span>}
              <span fg={sel ? t.selFg : t.dim} bg={bg}>{rightPad}</span>
            </text>
          </box>
        </Zone>,
      )
      lines.push(
        <Zone key={`${r.name}2`} {...mouse}>
          <box flexShrink={0} height={1}>
            <Line text={secondLine} width={inner} fg={sel ? t.selFg : t.dim} bg={bg} />
          </box>
        </Zone>,
      )
      if (rowGap && k < slice.length - 1) lines.push(<Line key={`${r.name}gap`} text="" width={inner} />)
    })
    if (!list.length) lines.push(<Line key="none" text={`${' '.repeat(cols.prefixW)}${this.model.rows.length ? `no profile matches "${this.filter.value}"` : 'no profiles yet: n adds one'}`} width={inner} fg={t.dim} />)
    while (lines.length < listHeight) lines.push(<Line key={`pad${lines.length}`} text="" width={inner} />)

    const more = list.length > visibleRows ? ` ${this.scroll > 0 ? g.up : ' '}${this.scroll + visibleRows < list.length ? g.down : ' '}` : ''
    const headerCols = [
      pad('Name', cols.nameW),
      pad('Short', cols.shortW),
      pad('Server', cols.serverW),
      pad('Status', cols.statusW),
      ...(cols.showLast ? [padLeft('Last used', cols.lastW)] : []),
    ].join(sep)
    const header = `${' '.repeat(cols.prefixW)}${headerCols}${rightPad}`
    const headerLine = more ? pad(header, Math.max(1, inner - more.length)) + more : pad(header, inner)
    const rule = ` ${g.rule.repeat(Math.max(1, inner - 2))} `

    const commands = !this.filter.value && !this.filtering
    const enter = this.options.enterLabel ?? 'Enter switches'
    const keys = commands
      ? [{ text: enter }, { text: 'n add' }, { text: 'e edit' }, { text: 'd remove', drop: 1 }, { text: '* default', drop: 1 }, { text: 'r probe', drop: 3 }, { text: 'type to filter', drop: 2 }, { text: this.options.escLabel ?? 'Esc closes' }]
      : [{ text: `${list.length} of ${this.model.rows.length}` }, { text: enter }, { text: 'F7 add', drop: 2 }, { text: 'F4 edit', drop: 2 }, { text: 'F8 remove', drop: 3 }, { text: 'Esc clears' }]
    const countLabel = this.filter.value ? `${list.length} of ${this.model.rows.length}` : `${this.model.rows.length} ${this.model.rows.length === 1 ? 'server' : 'servers'}`
    const legendGap = inner - 21 - (cellWidth(countLabel) + 1)
    const showCount = legendGap >= 2
    const filterLabel = 'Filter '
    const filterW = Math.max(10, inner - 2 - filterLabel.length)

    return (
      <Frame title={this.options.title ?? 'Servers  (Ctrl+O)'} width={width} height={height} screenWidth={sw} screenHeight={sh} top={top}>
        <box flexDirection="row" paddingLeft={1} height={1} flexShrink={0}>
          <text flexShrink={0} wrapMode="none" fg={commands ? t.dim : t.acc}>{filterLabel}</text>
          <EditorLine editor={this.filter} width={filterW} focused={!commands || undefined} placeholder="filter by name, short, server or description · / then any letter" />
        </box>
        {spacious && <Line text="" width={inner} />}
        <Line text={headerLine} width={inner} fg={t.acc} bold />
        {spacious && <Line text={rule} width={inner} fg={t.border} />}
        {lines}
        {spacious && <Line text={rule} width={inner} fg={t.border} />}
        {this.note ? (
          <Line text={` ${this.note}`} width={inner} fg={this.noteKind === 'error' ? t.err : t.acc2} />
        ) : (
          <text flexShrink={0} wrapMode="none">
            <span fg={t.acc2}>{' *'}</span>
            <span fg={t.dim}>{' default   '}</span>
            <span fg={t.ok}>{g.mark}</span>
            <span fg={t.dim}>{showCount ? ` in use${' '.repeat(legendGap)}${countLabel} ` : pad(' in use', Math.max(1, inner - 14))}</span>
          </text>
        )}
        <Line text={` ${hint(keys, inner - 2)}`} width={inner} fg={t.dim} />
      </Frame>
    )
  }
}

type FieldName = 'name' | 'short' | 'description' | 'brand' | 'server' | 'authMode'
const FIELDS: Array<{ name: FieldName; label: string }> = [
  { name: 'name', label: 'Name' }, { name: 'short', label: 'Short name' }, { name: 'description', label: 'Description' }, { name: 'brand', label: 'App name' }, { name: 'server', label: 'Server' }, { name: 'authMode', label: 'Sign-in' },
]
const AUTH_HELP: Record<AuthMode, string> = { auto: 'the server decides; an OAuth2 server asks browser or device', browser: 'OAuth2: in the browser (PKCE)', device: 'OAuth2: a code on another device' }

/** Adds or edits one profile: name, short name, description, server, sign-in mode; checks the server answers. */
export class ProfileFormOverlay implements Overlay {
  readonly id = overlayId('profile-form')
  readonly editors: Record<Exclude<FieldName, 'authMode'>, LineEditor>
  authMode: AuthMode
  field = 0
  status = ''
  statusKind: 'info' | 'error' = 'info'
  busy = false
  /** The last save found the server unreachable: the next save keeps it anyway. */
  private force = false
  private closed = false

  constructor(private store: AppStore, private model: ServersModel, readonly editing: string | undefined, private onSaved: (name: string, message: string) => void) {
    const input = model.inputOf(editing)
    this.editors = { name: new LineEditor(input.name), short: new LineEditor(input.short), description: new LineEditor(input.description), brand: new LineEditor(input.brand ?? ''), server: new LineEditor(input.server || (editing ? '' : 'http://')) }
    this.authMode = input.authMode
  }

  input(): ProfileInput {
    return { name: this.editors.name.value, short: this.editors.short.value, description: this.editors.description.value, brand: this.editors.brand.value, server: this.editors.server.value, authMode: this.authMode }
  }

  paste(text: string): void {
    const f = FIELDS[this.field]!.name
    if (f !== 'authMode') this.editors[f].insert(text.replace(/[\r\n]+/g, ' '))
  }

  onKey(key: Key): void {
    if (key.name === 'escape') {
      this.closed = true
      return this.store.closeOverlay(this)
    }
    if (this.busy) return
    const f = FIELDS[this.field]!.name
    if ((key.ctrl && key.name === 's') || (key.name === 'return' && this.field === FIELDS.length - 1)) return void this.save()
    if (key.name === 'down' || key.name === 'return' || (key.name === 'tab' && !key.shift)) this.field = Math.min(FIELDS.length - 1, this.field + 1)
    else if (key.name === 'up' || (key.name === 'tab' && key.shift)) this.field = Math.max(0, this.field - 1)
    else if (f === 'authMode') {
      if (key.name === 'left' || key.name === 'right' || charOf(key) === ' ') {
        const i = AUTH_MODES.indexOf(this.authMode)
        this.authMode = AUTH_MODES[(i + (key.name === 'left' ? AUTH_MODES.length - 1 : 1)) % AUTH_MODES.length]!
      }
    } else if (this.editors[f].handle(key)) {
      this.force = false
      if (f === 'server' || f === 'name') this.status = ''
    }
  }

  async save(): Promise<void> {
    const input = this.input()
    this.busy = true
    this.status = this.force ? 'saving…' : `checking ${input.server.trim()}/qqq/v1/version…`
    this.statusKind = 'info'
    this.store.bump()
    try {
      const result = await this.model.check(input, this.editing, this.force)
      if (this.closed) return
      if (!result.ok) {
        this.status = result.unreachable ? `${result.error}; Ctrl+S again saves anyway` : result.error
        this.statusKind = 'error'
        this.force = Boolean(result.unreachable)
        return
      }
      let name = input.name.trim()
      if (this.editing) name = await this.model.edit(this.editing, input)
      else this.model.add(input)
      if (this.editing && this.store.target?.name === this.editing) {
        // the profile in use was renamed (or its short name changed): the footer follows
        this.store.target = { ...this.store.target, name }
        this.store.status.profile = name
        this.store.status.short = this.model.rows.find((r) => r.name === name)?.short ?? name
      }
      const version = result.probe?.apiVersion ? ` (UI API ${result.probe.apiVersion})` : ''
      this.store.closeOverlay(this)
      this.onSaved(name, `${this.editing ? 'saved' : 'added'} ${name}${version}`)
    } catch (e) {
      this.status = errorText(e)
      this.statusKind = 'error'
    } finally {
      this.busy = false
      this.store.bump()
    }
  }

  render(sw: number, sh: number) {
    const t = theme()
    const width = Math.max(30, Math.min(sw - 4, 84))
    const inner = width - 2
    const labelW = 15
    const fieldW = Math.max(8, inner - labelW - 3)
    const rows = FIELDS.map((f, i) => {
      const focused = i === this.field
      const label = <span fg={focused ? t.acc : t.fg}>{pad(` ${focused ? glyphs().pointer : ' '} ${f.label}`, labelW + 1)}</span>
      if (f.name === 'authMode') {
        const text = AUTH_MODES.map((m) => (m === this.authMode ? `[${m}]` : ` ${m} `)).join(' ')
        // a click on a mode chooses it
        return <Zone key={f.name} onClick={(e) => { this.field = i; const m = tokenAt(text, e.x - labelW - 1, AUTH_MODES.map((x) => (x === this.authMode ? `[${x}]` : ` ${x} `))); if (m) this.authMode = AUTH_MODES.find((x) => m.includes(x))! }}><text flexShrink={0} wrapMode="none">{label}<span fg={focused ? t.inputFg : t.fg} bg={focused ? t.inputBg : undefined}>{pad(text, fieldW)}</span></text></Zone>
      }
      const placeholder = f.name === 'short' ? `2 to 6 characters; empty: ${this.editors.name.value ? defaultShortName(this.editors.name.value) : 'from the name'}` : f.name === 'description' ? 'what the server is (optional)' : f.name === 'brand' ? 'optional, e.g. Makers4; empty: qqq' : f.name === 'server' ? 'http://localhost:8077' : 'letters, digits, . - _'
      return <Zone key={f.name} onClick={() => { this.field = i }}><box flexDirection="row">{<text flexShrink={0} wrapMode="none">{label}</text>}<EditorLine editor={this.editors[f.name]} width={fieldW} focused={focused} placeholder={placeholder} /></box></Zone>
    })
    const help = FIELDS[this.field]!.name === 'authMode' ? `← → or Space: ${AUTH_HELP[this.authMode]}` : FIELDS[this.field]!.name === 'short' ? 'shown in the footer, the Home header and the F9 Connection line' : FIELDS[this.field]!.name === 'brand' ? 'the name the app shows for itself with this server: splash, window title, About' : FIELDS[this.field]!.name === 'server' ? 'the server is checked (GET /qqq/v1/version) when you save' : ''
    return (
      <Frame title={this.editing ? `Edit server profile ${this.editing}` : 'Add a server profile'} width={width} height={FIELDS.length + 6} screenWidth={sw} screenHeight={sh}>
        <Line text="" width={inner} />
        {rows}
        <Line text="" width={inner} />
        <Line text={` ${this.status || help}`} width={inner} fg={this.status ? (this.statusKind === 'error' ? t.err : t.acc2) : t.dim} />
        <Line text={` ${hint([{ text: '↑↓ Tab fields' }, { text: 'Ctrl+S or Enter on Sign-in saves' }, { text: 'Esc cancels' }], inner - 2)}`} width={inner} fg={t.dim} />
      </Frame>
    )
  }
}
