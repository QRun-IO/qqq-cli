/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import type { Key } from '../keys'
import { charOf } from '../keys'
import { pickRow } from '../mouse/keys'
import { Zone } from '../mouse/zone'
import type { AppStore } from '../store'
import { theme } from '../theme'
import type { Overlay } from '../types'
import { pad } from '../util/text'
import { overlayId, wrap } from './basic'
import { Frame, Line } from './frame'

type Answer = 'mine' | 'reload' | 'cancel'

const OPTIONS: Array<{ value: Answer; label: string; key: string }> = [
  { value: 'mine', label: 'Save mine anyway', key: 's' },
  { value: 'reload', label: 'Reload (discard mine)', key: 'r' },
  { value: 'cancel', label: 'Cancel', key: 'c' },
]

/**
 * The dialog of the conflict check (edit-guard.ts): the fields that changed on the server since the
 * person started, then three answers. Cancel is the default (Esc too), so a stray Enter writes nothing.
 */
export class ConflictOverlay implements Overlay {
  readonly id = overlayId('conflict')
  index = 2

  constructor(private store: AppStore, readonly what: string, readonly lines: string[], private answer: (a: Answer) => void) {}

  private choose(value: Answer): void {
    this.store.closeOverlay(this)
    this.answer(value)
  }

  onKey(key: Key): void {
    const ch = charOf(key).toLowerCase()
    const hit = OPTIONS.find((o) => o.key === ch)
    if (key.name === 'escape') this.choose('cancel')
    else if (hit) this.choose(hit.value)
    else if (key.name === 'down' || key.name === 'tab') this.index = Math.min(OPTIONS.length - 1, this.index + 1)
    else if (key.name === 'up') this.index = Math.max(0, this.index - 1)
    else if (key.name === 'return') this.choose(OPTIONS[this.index]!.value)
  }

  render(sw: number, sh: number) {
    const t = theme()
    const width = Math.min(sw - 4, Math.max(56, Math.min(110, Math.max(...this.lines.map((l) => l.length + 4), this.what.length + 30))))
    const body = this.lines.flatMap((l) => wrap(l, width - 4).map((x, i) => (i ? `    ${x}` : x))).slice(0, Math.max(3, sh - 14))
    return (
      <Frame title="Changed on the server" width={width} height={body.length + OPTIONS.length + 7} screenWidth={sw} screenHeight={sh}>
        <Line text={` ${this.what} changed since you started (start value -> server now):`} width={width - 2} fg={t.warn} />
        {body.map((l, i) => <Line key={i} text={` ${l}`} width={width - 2} fg={t.fg} />)}
        <Line text={body.some((l) => l.startsWith('*')) ? ' * = a field you changed too' : ''} width={width - 2} fg={t.dim} />
        {OPTIONS.map((o, i) => (
          <Zone key={o.value} {...pickRow(() => { this.index = i }, () => this.choose(o.value))}>
            <text flexShrink={0} wrapMode="none" fg={i === this.index ? t.selFg : t.fg} bg={i === this.index ? t.selBg : undefined}>{pad(` ${o.key}  ${o.label}`, width - 2)}</text>
          </Zone>
        ))}
        <Line text=" s / r / c or ↑↓ Enter · Esc cancels" width={width - 2} fg={t.dim} />
      </Frame>
    )
  }
}
