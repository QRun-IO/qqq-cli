/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * A table whose records can be changed, for the inline grid editor, the conflict check and undo:
 * `gadget` rows live in memory, a PATCH merges what it is sent (and answers the whole record), a
 * name of `boom` is refused with a field error, and `serverEdit` plays another person changing a
 * row (or `serverDelete` deleting it) behind the TUI's back. `resetGadgets` starts a test over.
 */

type J = Record<string, unknown>
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

const ACCESS = { readPermission: true, insertPermission: true, editPermission: true, deletePermission: true, capabilities: ['TABLE_QUERY', 'TABLE_GET', 'TABLE_COUNT', 'TABLE_INSERT', 'TABLE_UPDATE', 'TABLE_DELETE'] }

export const editTables = { gadget: { name: 'gadget', label: 'Gadget', ...ACCESS } }

export const gadgetMeta = {
  name: 'gadget', label: 'Gadget', primaryKeyField: 'id', ...ACCESS,
  fields: {
    id: { name: 'id', label: 'Id', type: 'INTEGER', isEditable: false },
    name: { name: 'name', label: 'Name', type: 'STRING', isRequired: true },
    status: { name: 'status', label: 'Status', type: 'STRING' },
    qty: { name: 'qty', label: 'Qty', type: 'INTEGER' },
    active: { name: 'active', label: 'Active', type: 'BOOLEAN' },
    serial: { name: 'serial', label: 'Serial', type: 'STRING', isEditable: false },
  },
  sections: [{ name: 'main', label: 'Gadget', tier: 'T1', fieldNames: ['id', 'name', 'status', 'qty', 'active', 'serial'] }],
}

const fresh = (): J[] => [
  { id: 1, name: 'Widget', status: 'Draft', qty: 5, active: false, serial: 'SN-1' },
  { id: 2, name: 'Gizmo', status: 'Open', qty: 7, active: true, serial: 'SN-2' },
  { id: 3, name: 'Doohickey', status: 'Open', qty: 9, active: true, serial: 'SN-3' },
]

/** The rows the fake serves (tests read them to see what was written). */
export let gadgets: J[] = fresh()

export function resetGadgets(): void {
  gadgets = fresh()
}

/** Another user changes a row on the server. */
export function serverEdit(id: number, patch: J): void {
  Object.assign(gadgets.find((g) => g.id === id)!, patch)
}

/** Another user deletes a row. */
export function serverDelete(id: number): void {
  gadgets = gadgets.filter((g) => g.id !== id)
}

const record = (g: J) => ({ values: { ...g }, displayValues: {}, recordLabel: String(g.name) })

/** Handles the gadget routes; undefined when the request is not one of them. */
export async function editRoute(path: string, method: string, body: unknown): Promise<Response | undefined> {
  if (path === '/metaData/table/gadget') return json(gadgetMeta)
  if (path === '/table/gadget/count') return json({ count: gadgets.length })
  if (path === '/table/gadget/query') {
    const f = ((body as J | undefined)?.filter ?? {}) as { skip?: number; limit?: number }
    return json({ records: gadgets.slice(f.skip ?? 0, (f.skip ?? 0) + (f.limit ?? 50)).map(record) })
  }
  const m = /^\/table\/gadget\/(\d+)$/.exec(path)
  if (!m) return undefined
  const g = gadgets.find((x) => x.id === Number(m[1]))
  if (!g) return json({ code: 'NOT_FOUND', message: 'no such gadget', error: 'no such gadget' }, 404)
  if (method === 'GET') return json({ record: record(g) })
  if (method === 'PATCH') {
    const sent = (body ?? {}) as J
    if (sent.name === 'boom') return json({ error: 'Error updating Gadget: Name may not be boom.', code: 'BAD_REQUEST', message: 'Error updating Gadget: Name may not be boom.', fieldErrors: [{ field: 'name', message: 'Name may not be boom.' }] }, 400)
    Object.assign(g, sent)
    return json({ record: record(g) })
  }
  return undefined
}
