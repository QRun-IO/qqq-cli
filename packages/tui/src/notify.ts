/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Notifications: things that happened while you were looking elsewhere (a job finished, someone
 * commented on a record you have open). Every notification goes into an in-app list (the last 50,
 * F9 > Work > Notifications, `:notifications`); the Notifications setting decides what reaches
 * the terminal as well: `bell` rings (BEL), `desktop` also sends OSC 9 (Windows Terminal, iTerm2,
 * WezTerm and kitty turn it into a desktop notification), `off` keeps only the list. Bell and
 * desktop are only sent while the terminal is not the focused window (when the terminal reports
 * focus at all); the status line flashes the text either way.
 *
 * Sources: job status changes (job.status and job.progress events on `record:jobs_job:{id}`
 * channels, subscribed for every active job the 15 second poll has seen, and the poll itself: a job
 * that left the active list is looked up in the recent ones, so this works without the stream),
 * and `comment.added` from the collaboration extension.
 */

import { readConfig, writeConfig } from '@qrun-io/qqq-core'
import { ChoiceOverlay } from './overlays/basic'
import { recordChannel, type LiveData } from './live'
import type { AppStore } from './store'

export type NotifyMode = 'bell' | 'desktop' | 'off'
export const NOTIFY_MODES: NotifyMode[] = ['desktop', 'bell', 'off']
export const NOTIFY_LIMIT = 50

/** What Enter opens from the list. */
export type NotifyTarget = { kind: 'record'; table: string; pk: string } | { kind: 'job'; jobId: string }

export interface Notice {
  at: number
  title: string
  detail: string
  target?: NotifyTarget
  read: boolean
}

/** What the jobs poll knows of a job (JobSummaryV1). */
export interface JobInfo {
  jobId?: number | string
  label?: string
  processName?: string
  status?: string
  message?: string
}

const TERMINAL = /^(complete|completed|succeeded|success|finished|failed|failure|error|errored|cancelled|canceled)$/i

/** Whether a job status is an end state (the server's names: COMPLETE, FAILED, CANCELLED; the spellings around them too). */
export function isTerminalJobStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL.test(status.trim())
}

function jobVerb(status: string | undefined): string {
  if (!status) return 'finished'
  if (/^(failed|failure|error|errored)$/i.test(status)) return 'failed'
  if (/^cancel/i.test(status)) return 'was cancelled'
  return 'finished'
}

/** The text of an OSC sequence: no control characters (they would end it or run a command), and not long. */
export function osc9Text(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

export class Notifications {
  /** Newest first, at most NOTIFY_LIMIT. */
  list: Notice[] = []
  mode: NotifyMode = 'desktop'
  /** Whether the terminal window has the focus; undefined until the terminal reports it (then treated as not focused). */
  focused?: boolean
  /** Writes raw bytes to the terminal; main.tsx sets one that goes through the renderer, tests capture it. */
  write: (text: string) => void = () => undefined
  /** Jobs the poll has seen active: the channel each is subscribed on. */
  private tracked = new Map<string, { label?: string; release: () => void }>()
  private finished = new Set<string>()

  constructor(private readonly store: AppStore) {}

  unread(): number {
    return this.list.filter((n) => !n.read).length
  }

  markAllRead(): void {
    for (const n of this.list) n.read = true
  }

  /** Adds a notification and delivers it as the setting says. */
  add(title: string, detail: string, target?: NotifyTarget): Notice {
    const notice: Notice = { at: Date.now(), title, detail, target, read: false }
    this.list.unshift(notice)
    if (this.list.length > NOTIFY_LIMIT) this.list.length = NOTIFY_LIMIT
    this.deliver(notice)
    this.store.bump()
    return notice
  }

  private deliver(notice: Notice): void {
    if (this.mode === 'off') return
    const text = notice.detail ? `${notice.title}: ${notice.detail}` : notice.title
    this.store.flash(text)
    if (this.focused === true) return
    try {
      this.write(this.mode === 'desktop' ? `\x1b]9;${osc9Text(text)}\x07\x07` : '\x07')
    } catch {
      // a terminal that cannot be written to is not a reason to fail
    }
  }

  /** Called with every realtime event. */
  onEvent(event: string, raw: unknown): void {
    const data = (raw && typeof raw === 'object' ? raw : {}) as LiveData
    if ((event === 'job.status' || event === 'job.progress') && data.jobId !== undefined && isTerminalJobStatus(data.status)) {
      this.jobEnded(String(data.jobId), data.status, typeof data.message === 'string' ? data.message : undefined)
    } else if (event === 'comment.added') {
      this.commentAdded(data)
    }
  }

  /**
   * collaboration's comment.added. The event names are in the API description; the payload is not, so
   * this reads what a comment event would carry (table, pk, the author's name or id) and tolerates
   * its absence.
   */
  private commentAdded(data: LiveData): void {
    const author = String(data.authorDisplayName ?? data.authorName ?? data.authorUserId ?? data.userId ?? data.changedBy ?? '')
    if (author && this.store.isSelf(author)) return
    const table = typeof data.table === 'string' ? data.table : undefined
    const pk = data.pk !== undefined && data.pk !== null ? String(data.pk) : undefined
    const label = table ? `${this.store.meta?.tables?.[table]?.label ?? table}${pk ? ` ${pk}` : ''}` : 'a record'
    this.add('New comment', `${author || 'someone'} commented on ${label}`, table && pk ? { kind: 'record', table, pk } : undefined)
  }

  /** A job reached an end state; each job is announced once however many sources report it. */
  jobEnded(jobId: string, status: string | undefined, message?: string): void {
    if (this.finished.has(jobId)) return
    this.finished.add(jobId)
    if (this.finished.size > 500) this.finished.delete(this.finished.values().next().value as string)
    const tracked = this.tracked.get(jobId)
    tracked?.release()
    this.tracked.delete(jobId)
    this.add(`Job ${tracked?.label ?? `#${jobId}`} ${jobVerb(status)}`, message ?? '', { kind: 'job', jobId })
  }

  /**
   * The jobs poll's result: subscribes to each active job's channel (so its end arrives at once),
   * and announces the ones that were active and are gone, looking up how they ended.
   */
  pollJobs(active: JobInfo[], recent: () => Promise<JobInfo[]>): void {
    const now = new Set<string>()
    for (const j of active) {
      if (j.jobId === undefined) continue
      const id = String(j.jobId)
      if (isTerminalJobStatus(j.status)) {
        this.jobEnded(id, j.status, j.message)
        continue
      }
      now.add(id)
      if (!this.tracked.has(id) && !this.finished.has(id)) {
        this.tracked.set(id, { label: j.label ?? j.processName, release: this.store.live.listen([recordChannel('jobs_job', id)], () => undefined, { always: true }) })
      }
    }
    const gone = [...this.tracked.keys()].filter((id) => !now.has(id))
    if (!gone.length) return
    recent().catch(() => [] as JobInfo[]).then((jobs) => {
      for (const id of gone) {
        const job = jobs.find((j) => String(j.jobId) === id)
        this.jobEnded(id, job?.status, job?.message)
      }
    })
  }

  /** Stops following jobs (a server switch). */
  reset(): void {
    for (const t of this.tracked.values()) t.release()
    this.tracked.clear()
    this.finished.clear()
  }

  /** Enter on a notification: the record or the job it is about. */
  open(notice: Notice): void {
    const t = notice.target
    if (!t) return this.store.flash('nothing to open for this notification')
    if (t.kind === 'job') return void this.store.commands().run(`job get ${t.jobId}`)
    void import('./nav').then(({ openRecord }) => openRecord(this.store, t.table, t.pk))
  }
}

/** F9 > Work > Notifications and `:notifications`: the list; Enter opens what a notification is about. */
export function openNotifications(store: AppStore): void {
  const n = store.notifications
  if (!n.list.length) return store.message('No notifications yet.\n\nA job that finishes or fails, and a comment on a record you have open, appear here.', 'info', 'Notifications')
  const choices = n.list.map((x, i) => ({
    label: `${x.read ? ' ' : '*'} ${new Date(x.at).toLocaleTimeString('en-GB')}  ${x.title}`,
    value: i,
    detail: x.detail,
  }))
  n.markAllRead()
  store.open(new ChoiceOverlay<number>(store, 'Notifications', choices, (i) => { const x = n.list[i]; if (x) n.open(x) }, 'Enter opens it · Esc closes'))
}

// ---- the Notifications setting (config ui.notifications; desktop unless changed) ----

export function readNotifyMode(env: NodeJS.ProcessEnv = process.env): NotifyMode {
  try {
    const v = (readConfig(env).ui as { notifications?: string } | undefined)?.notifications
    return v === 'bell' || v === 'off' ? v : 'desktop'
  } catch {
    return 'desktop'
  }
}

export function writeNotifyMode(mode: NotifyMode, env: NodeJS.ProcessEnv = process.env): void {
  const config = readConfig(env)
  config.ui = { ...config.ui, notifications: mode } as typeof config.ui
  writeConfig(config, env)
}

export function describeNotifyMode(mode: NotifyMode): string {
  return mode === 'bell' ? 'ring the terminal bell when the window is not focused' : mode === 'desktop' ? 'desktop notification (OSC 9) and bell when the window is not focused' : 'only the in-app list'
}

/** Settings > Notifications and `:notify bell|desktop|off`: applies now and saves it. */
export function setNotifyMode(store: AppStore, mode: NotifyMode): void {
  store.settings.notifications = mode
  store.notifications.mode = mode
  store.bump()
  try {
    writeNotifyMode(mode)
  } catch (e) {
    return store.error(e)
  }
  store.flash(`notifications: ${mode} (saved) · ${describeNotifyMode(mode)}`)
}
