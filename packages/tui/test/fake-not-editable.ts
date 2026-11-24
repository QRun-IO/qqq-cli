/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Fields that are not editable, as a server with the rule serves and enforces them: a ticket whose
 * key, status, pin and create date the server sets; a note whose link to its ticket is not
 * editable (a new note is given it, an existing one keeps it); a save the server refuses naming
 * fields (400 with fieldErrors); a delete it refuses although the metadata offers it (403).
 */

type J = Record<string, unknown>
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

const ACCESS = { readPermission: true, insertPermission: true, editPermission: true, deletePermission: true, capabilities: ['TABLE_QUERY', 'TABLE_GET', 'TABLE_COUNT', 'TABLE_INSERT', 'TABLE_UPDATE', 'TABLE_DELETE'] }

export const notEditableTables = {
  ticket: { name: 'ticket', label: 'Ticket', ...ACCESS },
  ticketNote: { name: 'ticketNote', label: 'Ticket Note', ...ACCESS },
}

export const ticketMeta = {
  name: 'ticket', label: 'Ticket', primaryKeyField: 'id', ...ACCESS,
  fields: {
    id: { name: 'id', label: 'Id', type: 'INTEGER', isEditable: false },
    subject: { name: 'subject', label: 'Subject', type: 'STRING', isRequired: true },
    status: { name: 'status', label: 'Status', type: 'STRING', isEditable: false, isRequired: true },
    note: { name: 'note', label: 'Note', type: 'STRING' },
    pin: { name: 'pin', label: 'Pin', type: 'STRING', isEditable: false, adornments: [{ type: 'REVEAL' }] },
    createDate: { name: 'createDate', label: 'Create Date', type: 'DATE_TIME', isEditable: false },
    internal: { name: 'internal', label: 'Internal', type: 'STRING', isHidden: true },
  },
  sections: [{ name: 'main', label: 'Ticket', tier: 'T1', fieldNames: ['id', 'subject', 'status', 'note'] }, { name: 'more', label: 'More', tier: 'T2', fieldNames: ['pin', 'createDate'] }],
  associations: [{ name: 'notes', associatedTableName: 'ticketNote', join: { name: 'ticketNotes', type: 'ONE_TO_MANY', joinOns: [{ leftField: 'id', rightField: 'ticketId' }] } }],
}

const ticketNoteMeta = {
  name: 'ticketNote', label: 'Ticket Note', primaryKeyField: 'id', ...ACCESS,
  fields: { id: { name: 'id', label: 'Id', type: 'INTEGER', isEditable: false }, ticketId: { name: 'ticketId', label: 'Ticket', type: 'INTEGER', isEditable: false }, text: { name: 'text', label: 'Text', type: 'STRING' } },
  sections: [{ name: 's', label: 'Note', tier: 'T1', fieldNames: ['id', 'ticketId', 'text'] }],
}

export const TICKET = { id: 1, subject: 'Printer jam', status: 'OPEN', note: 'tray 2', pin: '4711', createDate: '2026-01-02T03:04:05Z', internal: 'x' }

/** Handles the ticket routes; undefined when the request is not one of them. */
export async function notEditableRoute(path: string, method: string, body: unknown): Promise<Response | undefined> {
  if (path === '/metaData/table/ticket') return json(ticketMeta)
  if (path === '/metaData/table/ticketNote') return json(ticketNoteMeta)
  if (path === '/table/ticketNote/query') return json({ records: [] })
  if (path === '/table/ticketNote/count') return json({ count: 0 })
  if ((path === '/table/ticket/1' || path === '/table/ticket/12') && method === 'GET') return json({ record: { values: { ...TICKET, id: Number(path.split('/').pop()) }, displayValues: {}, recordLabel: TICKET.subject, associatedRecords: { notes: [] } } })
  if (path === '/table/ticket/1' && method === 'PATCH') {
    const sent = (body ?? {}) as J
    // the refusal QQQ answers a save with: the message, and each field it is about
    if (sent.subject === 'refuse') return json({ error: 'Error updating Ticket: Subject may not be refuse. and Status cannot be changed.', code: 'BAD_REQUEST', message: 'Error updating Ticket: Subject may not be refuse. and Status cannot be changed.', fieldErrors: [{ field: 'subject', message: 'Subject may not be refuse.' }, { field: 'status', message: 'Status cannot be changed.' }] }, 400)
    if (sent.subject === 'locked') return json({ error: 'Error updating Ticket: Status cannot be changed.', code: 'BAD_REQUEST', message: 'Error updating Ticket: Status cannot be changed.', fieldErrors: [{ field: 'status', message: 'Status cannot be changed.' }] }, 400)
    return json({ record: { values: { ...TICKET, ...sent }, recordLabel: String(sent.subject ?? TICKET.subject) } })
  }
  if (path === '/table/ticketNote' && method === 'POST') return json({ record: { values: { ...(body as J), id: 5 }, recordLabel: 'new note' } })
  if (path === '/table/ticketNote/5' && method === 'GET') return json({ record: { values: { id: 5, ticketId: 1, text: 'old' }, displayValues: {}, recordLabel: 'old' } })
  if (path === '/table/ticketNote/5' && method === 'PATCH') return json({ record: { values: { id: 5, ticketId: 1, ...(body as J) }, recordLabel: 'old' } })
  if (path === '/table/ticket' && method === 'POST') return json({ record: { values: { ...(body as J), id: 12 }, recordLabel: 'new' } })
  if (path === '/table/ticket/1' && method === 'DELETE') return json({ error: 'Records of Ticket cannot be deleted.', code: 'PERMISSION_DENIED', message: 'Records of Ticket cannot be deleted.' }, 403)
  return undefined
}
