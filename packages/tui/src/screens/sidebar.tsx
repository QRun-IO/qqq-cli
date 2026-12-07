/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import type { MetaDataDocument } from '@qrun-io/qqq-core'
import type { AppSectionMetaData, AppSectionRole, AppTreeNode } from '../client'
import { isPrintable, type Key } from '../keys'
import { LineEditor } from '../line-editor'
import { EditorLine } from '../overlays/basic'
import { treeHit } from '../mouse/hit'
import { pickRow } from '../mouse/keys'
import type { ZoneHandlers } from '../mouse/registry'
import { Zone } from '../mouse/zone'
import { openNode } from '../nav'
import type { AppStore, SidebarLike } from '../store'
import { glyphs, theme } from '../theme'
import { pad } from '../util/text'
import { Panel } from './list'

export interface FlatNode {
  node: AppTreeNode
  depth: number
  expanded: boolean
  path: string
  hasChildren: boolean
  isSection: boolean
}

const KNOWN_ROLES: readonly AppSectionRole[] = ['PRIMARY', 'HISTORY', 'SETTINGS', 'GROUP']

function metaCollectionKey(type: string): 'tables' | 'processes' | 'reports' | 'apps' | undefined {
  if (type === 'TABLE') return 'tables'
  if (type === 'PROCESS') return 'processes'
  if (type === 'REPORT') return 'reports'
  if (type === 'APP') return 'apps'
  return undefined
}

function metaEntry(meta: MetaDataDocument | undefined, type: string, name: string): Record<string, unknown> | undefined {
  const key = metaCollectionKey(type)
  if (!key || !meta) return undefined
  const map = (meta as Record<string, unknown>)[key] as Record<string, Record<string, unknown>> | undefined
  return map?.[name]
}

/** Whether metadata marks this leaf or app node as hidden from navigation. */
export function isNodeHidden(node: AppTreeNode, meta?: MetaDataDocument): boolean {
  if (node.type === 'SECTION') return false
  return Boolean(metaEntry(meta, node.type, node.name)?.isHidden)
}

/** Sidebar display label: navLabel when provided, else label. */
export function sidebarLabel(node: AppTreeNode, meta?: MetaDataDocument): string {
  if (node.type === 'SECTION') return node.label
  const fromNode = node.navLabel?.trim()
  if (fromNode) return fromNode
  const fromMeta = metaEntry(meta, node.type, node.name)?.navLabel
  if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim()
  return node.label
}

/** Resolve section role matching qqq-frontend-next and QAppSection.getEffectiveRole(). */
export function sectionRole(section: AppSectionMetaData): AppSectionRole {
  // an explicit role wins; one this client does not know (a newer server) is shown as PRIMARY, never inferred
  if (section.role) {
    const raw = String(section.role).toUpperCase() as AppSectionRole
    return KNOWN_ROLES.includes(raw) ? raw : 'PRIMARY'
  }
  if (section.name?.toLowerCase() === 'settings' || section.label?.toLowerCase() === 'settings') return 'SETTINGS'
  if (section.name?.toLowerCase() === 'history') return 'HISTORY'
  const hasLeafObjects = Boolean(section.tables?.length || section.processes?.length || section.reports?.length)
  return !hasLeafObjects && Boolean(section.apps?.length) ? 'GROUP' : 'PRIMARY'
}

/**
 * Organize an app node's visible children using meta.apps[appName].sections:
 * - PRIMARY items render inline (no wrapper folder).
 * - HISTORY, SETTINGS, and GROUP sections render as collapsible virtual SECTION folders
 *   with item counts, never navigable, honoring collapsedByDefault (SETTINGS defaults to true).
 * - Any visible child not referenced by any section joins the leading inline list.
 */
export function organizeAppChildren(appNode: AppTreeNode, meta?: MetaDataDocument): AppTreeNode[] {
  const visible = (appNode.children ?? []).filter((child) => !isNodeHidden(child, meta))
  if (appNode.type !== 'APP' || !visible.length || !meta) return visible

  const appMeta = metaEntry(meta, 'APP', appNode.name)
  const sections = (appMeta?.sections as AppSectionMetaData[] | undefined) ?? []
  if (!sections.length) return visible

  const placed = new Set<string>()
  // folder keys become tree paths (open state, React keys): keep them unique when sections share a name or have none
  const usedKeys = new Set<string>()
  const buckets: Array<{ role: AppSectionRole; key: string; label: string; collapsedByDefault: boolean; items: AppTreeNode[] }> = []

  for (const section of sections) {
    const names = new Set([
      ...(section.tables ?? []),
      ...(section.processes ?? []),
      ...(section.reports ?? []),
      ...(section.apps ?? []),
    ])
    const items = visible.filter((child) => names.has(child.name) && !placed.has(child.name))
    items.forEach((child) => placed.add(child.name))
    if (!items.length) continue
    const role = sectionRole(section)
    const collapsedByDefault = section.collapsedByDefault ?? (role === 'SETTINGS')
    const base = section.name || role.toLowerCase()
    let key = base
    for (let n = 2; usedKeys.has(key); n++) key = `${base}~${n}`
    usedKeys.add(key)
    const defaultLabel = role === 'SETTINGS' ? 'Settings' : role === 'HISTORY' ? 'History' : base
    buckets.push({ role, key, label: section.label || defaultLabel, collapsedByDefault, items })
  }

  const unplaced = visible.filter((child) => !placed.has(child.name))
  if (unplaced.length) {
    const primary = buckets.find((b) => b.role === 'PRIMARY')
    if (primary) {
      primary.items = visible.filter((child) => primary.items.includes(child) || unplaced.includes(child))
    } else {
      buckets.unshift({ role: 'PRIMARY', key: 'primary', label: '', collapsedByDefault: false, items: unplaced })
    }
  }

  const hasStructuredFolders = buckets.some((b) => b.role !== 'PRIMARY')
  if (!hasStructuredFolders) return visible

  const organized: AppTreeNode[] = []
  for (const bucket of buckets) {
    if (bucket.role === 'PRIMARY') {
      organized.push(...bucket.items)
    } else {
      organized.push({
        type: 'SECTION',
        name: `__section__:${bucket.key}`,
        label: `${bucket.label} (${bucket.items.length})`,
        sectionRole: bucket.role,
        collapsedByDefault: bucket.collapsedByDefault,
        children: bucket.items,
      })
    }
  }
  return organized
}

function isNodeExpanded(node: AppTreeNode, path: string, expanded: Set<string>, collapsed?: Set<string>): boolean {
  if (node.type === 'SECTION' && node.collapsedByDefault === false) {
    return !collapsed?.has(path)
  }
  return expanded.has(path)
}

/**
 * The visible nodes of the app tree, descending only into expanded nodes; order as the server gives it.
 * When `meta` is supplied, honors hidden flags and organizes app children by QAppSection roles.
 */
export function flatten(
  nodes: AppTreeNode[],
  expanded: Set<string>,
  depth = 0,
  prefix = '',
  meta?: MetaDataDocument,
  collapsed?: Set<string>,
): FlatNode[] {
  const out: FlatNode[] = []
  for (const n of nodes) {
    if (isNodeHidden(n, meta)) continue
    const path = `${prefix}/${n.name}`
    const isSection = n.type === 'SECTION'
    const resolvedChildren = n.type === 'APP' ? organizeAppChildren(n, meta) : (n.children ?? []).filter((c) => !isNodeHidden(c, meta))
    const hasChildren = resolvedChildren.length > 0
    const open = hasChildren && isNodeExpanded(n, path, expanded, collapsed)
    out.push({ node: n, depth, expanded: open, path, hasChildren, isSection })
    if (open && hasChildren) out.push(...flatten(resolvedChildren, expanded, depth + 1, path, meta, collapsed))
  }
  return out
}

/** The Apps tree pane (left), from metadata appTree. */
export class Sidebar implements SidebarLike {
  expanded = new Set<string>()
  /** Tracks default-open sections (collapsedByDefault === false) that the user explicitly closed. */
  collapsed = new Set<string>()
  cursor = 0
  top = 0

  /** Filter-as-you-type inside the pane: matches come from the kernel metadata index. */
  readonly filter = new LineEditor('')

  constructor(private store: AppStore) {
    // only the top level is open at first: large instances have hundreds of entries per app
  }

  matches() {
    return this.store.index?.search(this.filter.value, { kinds: ['app', 'table', 'process', 'report'], limit: 200 }).entries ?? []
  }

  tree(): AppTreeNode[] {
    return (this.store.meta?.appTree ?? []) as AppTreeNode[]
  }

  flatNodes(): FlatNode[] {
    return flatten(this.tree(), this.expanded, 0, '', this.store.meta, this.collapsed)
  }

  private setOpen(f: FlatNode, open: boolean): void {
    if (f.node.type === 'SECTION' && f.node.collapsedByDefault === false) {
      if (open) this.collapsed.delete(f.path)
      else this.collapsed.add(f.path)
    } else {
      if (open) this.expanded.add(f.path)
      else this.expanded.delete(f.path)
    }
  }

  private toggle(f: FlatNode): void {
    this.setOpen(f, !f.expanded)
  }

  onKey(key: Key): boolean {
    if (this.filter.value) {
      const list = this.matches()
      switch (key.name) {
        case 'escape': this.filter.set(''); this.cursor = 0; return true
        case 'down': this.cursor = Math.min(list.length - 1, this.cursor + 1); return true
        case 'up': this.cursor = Math.max(0, this.cursor - 1); return true
        case 'pagedown': this.cursor = Math.min(list.length - 1, this.cursor + 10); return true
        case 'pageup': this.cursor = Math.max(0, this.cursor - 10); return true
        case 'return': {
          const e = list[this.cursor]
          if (e) openNode(this.store, { type: e.kind.toUpperCase(), name: e.name, label: e.label })
          return true
        }
        default:
          if (this.filter.handle(key)) {
            this.cursor = 0
            return true
          }
          return false
      }
    }
    if (isPrintable(key) && !/^[:?/.]$/.test(key.sequence) && key.name !== 'space') {
      this.filter.insert(key.sequence)
      this.cursor = 0
      return true
    }
    const flat = this.flatNodes()
    const cur = flat[this.cursor]
    switch (key.name) {
      case 'down': this.cursor = Math.min(flat.length - 1, this.cursor + 1); return true
      case 'up': this.cursor = Math.max(0, this.cursor - 1); return true
      case 'pagedown': this.cursor = Math.min(flat.length - 1, this.cursor + 10); return true
      case 'pageup': this.cursor = Math.max(0, this.cursor - 10); return true
      case 'home': this.cursor = 0; return true
      case 'end': this.cursor = Math.max(0, flat.length - 1); return true
      case 'right':
        if (cur?.hasChildren) this.setOpen(cur, true)
        return true
      case 'left':
        if (cur?.expanded) this.setOpen(cur, false)
        else if (cur && cur.depth > 0) this.cursor = Math.max(0, flat.findIndex((f) => f.path === cur.path.slice(0, cur.path.lastIndexOf('/'))))
        return true
      case 'space':
        if (cur?.hasChildren) this.toggle(cur)
        return true
      case 'return':
        if (!cur) return true
        if (cur.isSection) {
          this.toggle(cur)
          return true
        }
        openNode(this.store, cur.node)
        return true
      default:
        return false
    }
  }

  /** Mouse on a tree line: a click selects (on the ▸ glyph it opens or closes the node), a double-click opens or closes a node with children and opens a leaf. */
  nodeMouse(idx: number, f: FlatNode): ZoneHandlers {
    const parent = f.hasChildren
    return {
      ...pickRow(() => { this.cursor = idx }),
      onClick: (e) => {
        this.cursor = idx
        if (treeHit(e.x, f.depth, parent) === 'toggle') this.toggle(f)
        return false
      },
      onDouble: (e) => {
        this.cursor = idx
        if (f.isSection) {
          if (treeHit(e.x, f.depth, parent) !== 'toggle') this.toggle(f)
          return
        }
        if (!parent) return void openNode(this.store, f.node)
        // the first click of the pair already toggled when it landed on the glyph
        if (treeHit(e.x, f.depth, parent) !== 'toggle') this.toggle(f)
      },
    }
  }

  render(width: number, height: number, focused: boolean) {
    const t = theme()
    const g = glyphs()
    if (this.filter.value) {
      const list = this.matches()
      const inner = height - 3
      if (this.cursor < this.top) this.top = this.cursor
      if (this.cursor >= this.top + inner) this.top = this.cursor - inner + 1
      const rows = list.slice(this.top, this.top + inner).map((e, i) => {
        const sel = this.top + i === this.cursor
        const mark = e.kind === 'process' ? g.process + ' ' : e.kind === 'report' ? g.report + ' ' : e.kind === 'app' ? g.app + ' ' : ''
        return <Zone key={`${e.kind}:${e.name}`} {...pickRow(() => { this.cursor = this.top + i }, () => this.onKey({ name: 'return', sequence: '' }))}><text flexShrink={0} wrapMode="none" fg={sel && focused ? t.selFg : t.fg} bg={sel ? (focused ? t.selBg : t.selInactiveBg) : undefined}>{pad(` ${mark}${sidebarLabel({ type: e.kind.toUpperCase(), name: e.name, label: e.label } as AppTreeNode, this.store.meta)}${e.path.length ? `  ${e.path[e.path.length - 1]}` : ''}`, width - 2)}</text></Zone>
      })
      while (rows.length < inner) rows.push(<text flexShrink={0} wrapMode="none" key={`p${rows.length}`} fg={t.dim}>{pad(rows.length === 0 && !list.length ? ' (no match)' : '', width - 2)}</text>)
      return (
        <Panel title={`Apps · ${list.length} match${list.length === 1 ? '' : 'es'}`} width={width} height={height} focused={focused}>
          <EditorLine editor={this.filter} width={width - 2} focused={focused} />
          {rows}
        </Panel>
      )
    }
    const flat = this.flatNodes()
    const inner = height - 2
    if (this.cursor >= flat.length) this.cursor = Math.max(0, flat.length - 1)
    if (this.cursor < this.top) this.top = this.cursor
    if (this.cursor >= this.top + inner) this.top = this.cursor - inner + 1
    const current = (this.store.screen as { tableName?: string; processName?: string; appName?: string } | undefined)
    const here = current?.tableName ?? current?.processName ?? current?.appName
    const lines = flat.slice(this.top, this.top + inner).map((f, i) => {
      const idx = this.top + i
      const glyph = f.hasChildren ? (f.expanded ? g.open : g.closed) + ' ' : '  '
      const marker = f.node.type === 'PROCESS' ? g.process + ' ' : f.node.type === 'REPORT' ? g.report + ' ' : ''
      // a disabled entry (listed, but the user may not open it) is marked
      const kind = metaCollectionKey(f.node.type)
      const denied = kind ? ((this.store.meta as Record<string, unknown> | undefined)?.[kind] as Record<string, { hasPermission?: boolean }> | undefined)?.[f.node.name]?.hasPermission === false : false
      const labelText = sidebarLabel(f.node, this.store.meta)
      const active = !f.isSection && f.node.name === here
      const text = pad(' '.repeat(f.depth) + glyph + marker + labelText + (denied ? ' (no access)' : ''), width - 3) + (active ? '◂' : ' ')
      const sel = idx === this.cursor
      return <Zone key={f.path} {...this.nodeMouse(idx, f)}><text flexShrink={0} wrapMode="none" fg={sel && focused ? t.selFg : f.node.type === 'APP' ? t.fg : t.dim} bg={sel ? (focused ? t.selBg : t.selInactiveBg) : undefined}>{text}</text></Zone>
    })
    while (lines.length < inner) lines.push(<text flexShrink={0} wrapMode="none" key={`p${lines.length}`}>{pad('', width - 2)}</text>)
    return <Panel title={focused ? 'Apps · type to find' : 'Apps (Tab)'} width={width} height={height} focused={focused}>{lines}</Panel>
  }
}
