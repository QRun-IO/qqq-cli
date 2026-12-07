/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Live updates: what the realtime stream tells the open screens. Screens say which channels they
 * want (`record:{table}:{pk}`, `table:{table}`) and get every event back; the hub keeps the
 * server's subscriptions in step with what is open (reference counted, sent in one batch per
 * tick), and subscribes everything again when the stream reconnects with a new connection id.
 *
 * Events are routed by what is in their data (table, pk), never by the channel they arrived on:
 * the server may deliver one event on several channels, and a screen only ever cares about its
 * own table or record. Refused channels (no permission) are not an error: the screen then simply
 * does not get live updates and keeps working as before.
 */

import { readConfig, writeConfig } from '@qrun-io/qqq-core'
import type { AppStore } from './store'

/** The data of a realtime event (RealtimeEventV1.data); every property is optional. */
export interface LiveData {
  table?: string
  pk?: string | number | boolean | null
  changedBy?: string
  fields?: string[]
  version?: string | number | boolean | null
  jobId?: number | string
  status?: string
  message?: string
  [key: string]: unknown
}

export type LiveHandler = (event: string, data: LiveData) => void

export interface LiveListenOptions {
  /** Delivered, and its channels kept, even while the Live updates setting is off (job notifications). */
  always?: boolean
}

/** Sends one subscription change (POST /realtime/subscriptions, `updateRealtimeSubscriptions`). */
export type SubscriptionSender = (connectionId: string, add: string[], remove: string[]) => Promise<unknown>

interface Listener {
  channels: string[]
  onEvent: LiveHandler
  always: boolean
}

/** How a grid follows a burst of changes: refresh this long after the first one, and never more often than every `gap` (ms). */
export const liveTiming = { debounce: 1000, gap: 2000 }

/** What a grid does with a realtime event: whether it is about this table (or a resync of everything). */
export function staleForTable(event: string, data: LiveData, table: string): boolean {
  if (event === 'resync') return true
  return (event === 'table.changed' || event === 'record.changed' || event === 'record.deleted') && data.table === table
}

export const recordChannel = (table: string, pk: string | number): string => `record:${table}:${pk}`
export const tableChannel = (table: string): string => `table:${table}`

/** Whether an event is about this table (and this record, when a key is given). */
export function aboutRecord(data: LiveData | undefined, table: string, pk?: string | number): boolean {
  if (!data || data.table !== table) return false
  return pk === undefined || (data.pk !== undefined && data.pk !== null && String(data.pk) === String(pk))
}

export class LiveHub {
  /** The Live updates setting: while off, screens get nothing and their channels are not subscribed. */
  private on = true
  /** Replaced by the store with the real call; tests record it. */
  sender?: SubscriptionSender
  private listeners = new Set<Listener>()
  private counts = new Map<string, { live: number; always: number }>()
  /** What the server has been told, for the current connection. */
  private sent = new Set<string>()
  private connectionId?: string
  private scheduled = false
  private running = false
  private again = false

  get enabled(): boolean {
    return this.on
  }

  setEnabled(on: boolean): void {
    if (on === this.on) return
    this.on = on
    this.schedule()
  }

  /**
   * Wants these channels and every event. Returns the function that stops listening; a channel
   * is unsubscribed when its last listener stops.
   */
  listen(channels: string[], onEvent: LiveHandler, options: LiveListenOptions = {}): () => void {
    const listener: Listener = { channels: [...new Set(channels)], onEvent, always: Boolean(options.always) }
    this.listeners.add(listener)
    for (const c of listener.channels) {
      const n = this.counts.get(c) ?? { live: 0, always: 0 }
      if (listener.always) n.always++
      else n.live++
      this.counts.set(c, n)
    }
    this.schedule()
    let released = false
    return () => {
      if (released) return
      released = true
      this.listeners.delete(listener)
      for (const c of listener.channels) {
        const n = this.counts.get(c)
        if (!n) continue
        if (listener.always) n.always--
        else n.live--
        if (n.live <= 0 && n.always <= 0) this.counts.delete(c)
      }
      this.schedule()
    }
  }

  /** How many listeners want a channel (tests). */
  refCount(channel: string): number {
    const n = this.counts.get(channel)
    return n ? n.live + n.always : 0
  }

  /** The channels the server is currently subscribed to for this connection. */
  subscribed(): string[] {
    return [...this.sent].sort()
  }

  /** The channels that should be subscribed now. */
  wanted(): string[] {
    return [...this.counts].filter(([, n]) => n.always > 0 || (this.on && n.live > 0)).map(([c]) => c).sort()
  }

  /** A `hello`: a new connection, so nothing is subscribed yet; everything wanted is sent again. */
  setConnection(connectionId: string | undefined): void {
    this.connectionId = connectionId
    this.sent.clear()
    this.schedule()
  }

  /** Hands an event to the listeners (those of a switched-off setting only get `always` ones). */
  dispatch(event: string, data: unknown): void {
    const d = (data && typeof data === 'object' ? data : {}) as LiveData
    for (const l of [...this.listeners]) {
      if (!l.always && !this.on) continue
      try {
        l.onEvent(event, d)
      } catch {
        // one screen's failure must not stop the others
      }
    }
  }

  /** Resolves once the subscriptions sent so far are done (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 20 && (this.scheduled || this.running); i++) await new Promise((r) => setTimeout(r, 1))
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      void this.flush()
    })
  }

  private async flush(): Promise<void> {
    if (this.running) {
      this.again = true
      return
    }
    this.running = true
    try {
      do {
        this.again = false
        await this.syncOnce()
      } while (this.again)
    } finally {
      this.running = false
    }
  }

  private async syncOnce(): Promise<void> {
    const connection = this.connectionId
    if (!connection || !this.sender) return
    const wanted = new Set(this.wanted())
    const add = [...wanted].filter((c) => !this.sent.has(c))
    const remove = [...this.sent].filter((c) => !wanted.has(c))
    if (!add.length && !remove.length) return
    try {
      await this.sender(connection, add, remove)
    } catch {
      // the next change or hello tries again
      return
    }
    // a hello while the call was out made this answer about a connection that is gone
    if (connection !== this.connectionId) {
      this.again = true
      return
    }
    for (const c of add) this.sent.add(c)
    for (const c of remove) this.sent.delete(c)
  }
}

// ---- the Live updates setting (config ui.liveUpdates; on unless switched off) ----

export function readLiveUpdates(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return (readConfig(env).ui as { liveUpdates?: boolean } | undefined)?.liveUpdates !== false
  } catch {
    return true
  }
}

export function writeLiveUpdates(on: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const config = readConfig(env)
  config.ui = { ...config.ui, liveUpdates: on } as typeof config.ui
  writeConfig(config, env)
}

/** Settings > Live updates and `:live on|off`: applies now and saves it. */
export function setLiveSetting(store: AppStore, on: boolean): void {
  store.settings.liveUpdates = on
  store.live.setEnabled(on)
  store.bump()
  try {
    writeLiveUpdates(on)
  } catch (e) {
    return store.error(e)
  }
  store.flash(on ? 'live updates on (saved): open grids and records follow changes made elsewhere' : 'live updates off (saved): screens change only when you refresh them')
}
