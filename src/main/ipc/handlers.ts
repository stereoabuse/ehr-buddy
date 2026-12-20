import { ipcMain, app, dialog, shell } from 'electron'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  openSync,
  readSync,
  statSync,
  unlinkSync
} from 'fs'
import { extname, join } from 'path'
import { randomUUID } from 'crypto'
import { z } from 'zod'
import { IPC } from '../../shared/ipc-channels'
import { practiceDateString } from '../../shared/date'
import {
  idSchema,
  dateSchema,
  timeSchema,
  cptCodeSchema,
  icd10CodesSchema,
  signatureImageSchema,
  superbillSchema,
  reportArgsSchema,
  auditFilterSchema
} from '../../shared/validation'
import { headMatchesExtension } from '../../shared/file-magic'
import { noteHasContent } from '../../shared/structured-note'
import { ensureOwnerOnlyDir } from '../db/connection'
import * as clientsRepo from '../db/repos/clients'
import * as clinicianRepo from '../db/repos/clinician'
import * as sessionsRepo from '../db/repos/sessions'
import * as documentsRepo from '../db/repos/documents'
import { generateSuperbill } from '../pdf/superbill'
import { generateNotePdf } from '../pdf/note'
import { generateTaxReport } from '../pdf/tax-report'
import { generateCsvExport } from '../reports/csv-export'
import { generateClientsCsv } from '../reports/clients-csv'
import { runBackup, runFullArchive } from '../backup'
import { audit, exportAuditCsv, lastBackupTimestamp, listAudit } from '../audit'
import { isSessionOutputPath } from '../session-outputs'

const clientUpsertSchema = z.object({
  id: z.string().optional(),
  first_name: z.string().trim().min(1, 'First name is required'),
  last_name: z.string().trim().min(1, 'Last name is required'),
  dob: dateSchema.nullable().optional(),
  address_line1: z.string().nullable().optional(),
  address_line2: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  postal_code: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  email: z.string().email().nullable().optional(),
  emergency_name: z.string().nullable().optional(),
  emergency_phone: z.string().nullable().optional(),
  emergency_relationship: z.string().nullable().optional(),
  insurance_carrier: z.string().nullable().optional(),
  insurance_member_id: z.string().nullable().optional(),
  insurance_group_id: z.string().nullable().optional(),
  insurance_plan_holder_name: z.string().nullable().optional(),
  insurance_plan_holder_dob: dateSchema.nullable().optional(),
  active: z.number().int().min(0).max(1).optional()
})

const clinicianUpsertSchema = z.object({
  full_name: z.string().trim().min(1, 'Full name is required'),
  credentials: z.string().nullable().optional(),
  npi: z.string().nullable().optional(),
  license_number: z.string().nullable().optional(),
  tax_id: z.string().nullable().optional(),
  practice_name: z.string().nullable().optional(),
  address_line1: z.string().nullable().optional(),
  address_line2: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  postal_code: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  email: z.string().email().nullable().optional(),
  default_fees: z.record(z.string(), z.number().int().min(0)).nullable().optional(),
  signature_image_base64: signatureImageSchema.nullable().optional()
})

const sessionUpsertSchema = z.object({
  id: z.string().optional(),
  client_id: z.string().min(1),
  session_date: dateSchema,
  start_time: timeSchema,
  end_time: timeSchema,
  cpt_code: cptCodeSchema,
  // Allowlist-checked in the handler only when the value changes, so a code
  // retired by a later ICD-10 refresh doesn't block saving an existing session.
  icd10_codes: z.string().nullable().optional(),
  fee_cents: z.number().int().min(0),
  paid: z.number().int().min(0).max(1).optional(),
  note_format: z.enum(['DAP', 'FREE', 'STRUCTURED']).optional(),
  note_body: z.string().nullable().optional()
})

const setPaidSchema = z.object({
  id: z.string().min(1),
  paid: z.number().int().min(0).max(1)
})

const permanentDeleteClientSchema = z.object({
  id: z.string().min(1),
  confirmation: z.string().min(1)
})

const signSchema = z
  .object({
    id: z.string().min(1),
    body: z.string().trim().min(1, 'Cannot sign an empty note'),
    note_format: z.enum(['DAP', 'FREE', 'STRUCTURED'])
  })
  .refine((v) => noteHasContent(v.note_format, v.body), {
    message: 'Cannot sign an empty note',
    path: ['body']
  })

const addAmendmentSchema = z.object({
  session_id: z.string().min(1),
  body: z.string().trim().min(1, 'Amendment cannot be empty')
})

const dateRangeSchema = z.object({
  fromDate: dateSchema,
  toDate: dateSchema
})

const noteExportSchema = z.object({
  sessionId: z.string().min(1)
})

const showItemInFolderSchema = z.string().min(1)

const documentUploadSchema = z.object({
  clientId: z.string().min(1),
  doc_type: z.enum(['consent', 'roi', 'intake', 'other']),
  label: z.string().trim().min(1, 'Label is required').max(200),
  notes: z.string().nullable().optional()
})

// Allowed upload extensions / mime types. Mirrors the dialog filter; we still
// re-check on the server side so a malicious renderer can't slip past.
const ALLOWED_EXTS = ['.pdf', '.png', '.jpg', '.jpeg', '.heic', '.heif']
const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.heic': 'image/heic',
  '.heif': 'image/heif'
}

// M5: reject oversized uploads and content that doesn't match its extension.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024 // 25 MB

function assertMagicBytesMatch(filePath: string, ext: string): void {
  const fd = openSync(filePath, 'r')
  try {
    const head = Buffer.alloc(12)
    const bytesRead = readSync(fd, head, 0, head.length, 0)
    if (!headMatchesExtension(head.subarray(0, bytesRead), ext)) {
      throw new Error(`File contents do not match a ${ext} file.`)
    }
  } finally {
    closeSync(fd)
  }
}

function documentsDir(): string {
  return join(app.getPath('userData'), 'documents')
}

function documentPath(storedFilename: string): string {
  return join(documentsDir(), storedFilename)
}

function clinicianSigner(): { name: string; credentials: string | null } {
  const c = clinicianRepo.get()
  if (!c) throw new Error('Set up your clinician profile before signing notes.')
  return { name: c.full_name, credentials: c.credentials }
}

function clientFullName(client: { first_name: string; last_name: string }): string {
  return `${client.first_name} ${client.last_name}`.replace(/\s+/g, ' ').trim()
}

// Fields whose change is rejected once a session is signed. paid + fee_cents
// are intentionally NOT in this list — billing corrections post-sign are
// routine and don't falsify the clinical record.
const LOCKED_FIELDS: (keyof ReturnType<typeof sessionUpsertSchema.parse>)[] = [
  'note_body',
  'note_format',
  'cpt_code',
  'icd10_codes',
  'session_date',
  'start_time',
  'end_time'
]

export function registerIpcHandlers(): void {
  ipcMain.handle(IPC.PING, () => {
    return { ok: true, message: 'pong from main', ts: new Date().toISOString() }
  })

  ipcMain.handle(IPC.APP_VERSION, () => app.getVersion())
  ipcMain.handle(IPC.APP_DATA_DIR, () => app.getPath('userData'))

  // ── clients ─────────────────────────────────────────────────
  ipcMain.handle(IPC.CLIENTS_ROSTER, () => {
    const rows = clientsRepo.roster(practiceDateString())
    audit('roster_view', 'client', null, { count: rows.length })
    return rows
  })

  ipcMain.handle(IPC.CLIENTS_GET, (_e, arg: unknown) => {
    const id = idSchema.parse(arg)
    const row = clientsRepo.get(id) ?? null
    if (row) audit('client_view', 'client', id)
    return row
  })

  ipcMain.handle(IPC.CLIENTS_UPSERT, (_e, input: unknown) => {
    const parsed = clientUpsertSchema.parse(input)
    const isUpdate = !!parsed.id && !!clientsRepo.get(parsed.id)
    const client = clientsRepo.upsert(parsed)
    audit(isUpdate ? 'client_update' : 'client_create', 'client', client.id)
    return client
  })

  ipcMain.handle(IPC.CLIENTS_DELETE, (_e, arg: unknown) => {
    const id = idSchema.parse(arg)
    clientsRepo.softDelete(id)
    audit('client_delete', 'client', id)
    return { ok: true }
  })

  ipcMain.handle(IPC.CLIENTS_EXPORT_CSV, async () => {
    const result = await generateClientsCsv()
    if (!result) return null
    audit('report_csv', 'report', null, { kind: 'clients', count: result.count, path: result.path })
    return { path: result.path }
  })

  ipcMain.handle(IPC.CLIENTS_PERMANENT_DELETE, (_e, input: unknown) => {
    const args = permanentDeleteClientSchema.parse(input)
    const client = clientsRepo.get(args.id)
    if (!client) return { ok: true }

    const fullName = clientFullName(client)
    if (args.confirmation !== fullName) {
      throw new Error(`Confirmation must exactly match "${fullName}".`)
    }

    // Delete the rows first (atomically), then the files. A file that can't be
    // removed is reported back rather than leaving rows that point at
    // already-deleted files.
    const docs = documentsRepo.list(args.id)
    const summary = clientsRepo.permanentDelete(args.id)

    const filesNotRemoved: string[] = []
    for (const doc of docs) {
      try {
        unlinkSync(documentPath(doc.stored_filename))
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error(`[documents] unlink failed for ${doc.stored_filename}:`, err)
          filesNotRemoved.push(doc.stored_filename)
        }
      }
    }

    audit('client_permanent_delete', 'client', args.id, {
      name: fullName,
      sessions: summary.sessions,
      amendments: summary.amendments,
      documents: summary.documents,
      treatment_plans: summary.treatmentPlans,
      ...(filesNotRemoved.length > 0 ? { files_not_removed: filesNotRemoved } : {})
    })
    return { ok: true, files_not_removed: filesNotRemoved, documents_dir: documentsDir() }
  })

  // ── clinician ───────────────────────────────────────────────
  ipcMain.handle(IPC.CLINICIAN_GET, () => clinicianRepo.get() ?? null)

  ipcMain.handle(IPC.CLINICIAN_UPSERT, (_e, input: unknown) => {
    const c = clinicianRepo.upsert(clinicianUpsertSchema.parse(input))
    audit('clinician_update', 'clinician', null)
    return c
  })

  // ── sessions ────────────────────────────────────────────────
  ipcMain.handle(IPC.SESSIONS_TODAY, () => {
    const rows = sessionsRepo.today()
    audit('session_list_view', 'session', null, { scope: 'today', count: rows.length })
    return rows
  })
  ipcMain.handle(IPC.SESSIONS_UNPAID, () => {
    const rows = sessionsRepo.allUnpaid()
    audit('session_list_view', 'session', null, { scope: 'unpaid', count: rows.length })
    return rows
  })
  ipcMain.handle(IPC.SESSIONS_IN_RANGE, (_e, input: unknown) => {
    const { fromDate, toDate } = dateRangeSchema.parse(input)
    const rows = sessionsRepo.summaryInRange(fromDate, toDate)
    audit('session_list_view', 'session', null, { scope: 'range', fromDate, toDate, count: rows.length })
    return rows
  })
  ipcMain.handle(IPC.SESSIONS_LIST_BY_CLIENT, (_e, arg: unknown) => {
    const clientId = idSchema.parse(arg)
    const rows = sessionsRepo.listByClient(clientId)
    audit('session_list_view', 'session', null, { client_id: clientId, count: rows.length })
    return rows
  })

  ipcMain.handle(IPC.SESSIONS_GET, (_e, arg: unknown) => {
    const id = idSchema.parse(arg)
    const row = sessionsRepo.get(id) ?? null
    if (row) audit('session_view', 'session', id, { client_id: row.client_id })
    return row
  })

  ipcMain.handle(IPC.SESSIONS_UPSERT, (_e, input: unknown) => {
    const parsed = sessionUpsertSchema.parse(input)
    const existing = parsed.id ? sessionsRepo.get(parsed.id) : undefined

    if (existing && existing.signed_at) {
      // Locked fields cannot change after signing.
      const conflicts = LOCKED_FIELDS.filter((f) => {
        const incoming = (parsed as Record<string, unknown>)[f]
        const current = (existing as unknown as Record<string, unknown>)[f]
        return incoming !== undefined && incoming !== current
      })
      if (conflicts.length > 0) {
        throw new Error(
          `This note is signed. To change ${conflicts.join(', ')}, add an amendment instead.`
        )
      }
      // Only billing fields (paid, fee_cents) may flow through.
      const session = sessionsRepo.updateBilling(
        existing.id,
        (parsed.paid ?? existing.paid) as 0 | 1,
        parsed.fee_cents
      )
      audit('session_update', 'session', session.id, {
        client_id: session.client_id,
        billing_only: true,
        fee_cents: session.fee_cents,
        paid: session.paid
      })
      return session
    }

    if (!existing || (parsed.icd10_codes ?? null) !== existing.icd10_codes) {
      icd10CodesSchema.parse(parsed.icd10_codes)
    }

    const isUpdate = !!parsed.id && sessionsRepo.exists(parsed.id)
    const session = sessionsRepo.upsert(parsed)
    audit(isUpdate ? 'session_update' : 'session_create', 'session', session.id, {
      client_id: session.client_id,
      session_date: session.session_date,
      cpt_code: session.cpt_code,
      fee_cents: session.fee_cents,
      paid: session.paid
    })
    return session
  })

  ipcMain.handle(IPC.SESSIONS_DELETE, (_e, arg: unknown) => {
    const id = idSchema.parse(arg)
    const session = sessionsRepo.get(id)
    if (session?.signed_at) {
      throw new Error(
        'This note is signed and cannot be deleted. Add a corrective amendment instead.'
      )
    }
    sessionsRepo.del(id)
    audit('session_delete', 'session', id, session ? { client_id: session.client_id } : undefined)
    return { ok: true }
  })

  ipcMain.handle(IPC.SESSIONS_SET_PAID, (_e, input: unknown) => {
    const args = setPaidSchema.parse(input)
    const before = sessionsRepo.get(args.id)
    if (!before) throw new Error('Session not found')
    const session = sessionsRepo.setPaid(args.id, args.paid as 0 | 1)
    audit('session_set_paid', 'session', session.id, {
      client_id: session.client_id,
      paid: session.paid,
      previous_paid: before.paid
    })
    return session
  })

  ipcMain.handle(IPC.SESSIONS_SIGN, (_e, input: unknown) => {
    const args = signSchema.parse(input)
    const existing = sessionsRepo.get(args.id)
    if (!existing) throw new Error('Session not found')
    if (existing.signed_at) throw new Error('This note is already signed.')
    const signer = clinicianSigner()
    const signedAt = new Date().toISOString()
    const session = sessionsRepo.sign(
      args.id,
      args.body,
      args.note_format,
      signedAt,
      signer.name,
      signer.credentials
    )
    audit('session_sign', 'session', session.id, {
      client_id: session.client_id,
      signed_by_name: signer.name,
      signed_at: signedAt
    })
    return session
  })

  ipcMain.handle(IPC.SESSIONS_ADD_AMENDMENT, (_e, input: unknown) => {
    const args = addAmendmentSchema.parse(input)
    const session = sessionsRepo.get(args.session_id)
    if (!session) throw new Error('Session not found')
    if (!session.signed_at) {
      throw new Error('Sign the original note before adding an amendment.')
    }
    const signer = clinicianSigner()
    const signedAt = new Date().toISOString()
    const amendment = sessionsRepo.addAmendment({
      session_id: args.session_id,
      body: args.body,
      signedAt,
      signerName: signer.name,
      signerCredentials: signer.credentials
    })
    audit('session_amend', 'session', session.id, {
      amendment_id: amendment.id,
      client_id: session.client_id,
      signed_by_name: signer.name
    })
    return amendment
  })

  ipcMain.handle(IPC.SESSIONS_LIST_AMENDMENTS, (_e, arg: unknown) => {
    const sessionId = idSchema.parse(arg)
    const rows = sessionsRepo.listAmendments(sessionId)
    if (rows.length > 0) {
      audit('session_view', 'session', sessionId, { scope: 'amendments', count: rows.length })
    }
    return rows
  })

  // ── superbill ───────────────────────────────────────────────
  ipcMain.handle(IPC.SUPERBILL_GENERATE, async (_e, input: unknown) => {
    const args = superbillSchema.parse(input)
    const path = await generateSuperbill(args)
    if (path) {
      audit('superbill_generate', 'superbill', args.clientId, {
        fromDate: args.fromDate,
        toDate: args.toDate,
        path
      })
    }
    return path ? { path } : null
  })

  // ── note PDF export ─────────────────────────────────────────
  ipcMain.handle(IPC.NOTE_EXPORT_PDF, async (_e, input: unknown) => {
    const args = noteExportSchema.parse(input)
    const path = await generateNotePdf(args)
    if (path) {
      const session = sessionsRepo.get(args.sessionId)
      audit('note_export_pdf', 'session', args.sessionId, {
        client_id: session?.client_id,
        session_date: session?.session_date,
        path
      })
    }
    return path ? { path } : null
  })

  // ── reports ─────────────────────────────────────────────────
  ipcMain.handle(IPC.REPORT_INCOME_PDF, async (_e, input: unknown) => {
    const args = reportArgsSchema.parse(input)
    const path = await generateTaxReport(args)
    if (path) audit('report_pdf', 'report', null, { ...args, path })
    return path ? { path } : null
  })

  ipcMain.handle(IPC.REPORT_CSV, async (_e, input: unknown) => {
    const args = reportArgsSchema.parse(input)
    const path = await generateCsvExport(args)
    if (path) audit('report_csv', 'report', null, { ...args, path })
    return path ? { path } : null
  })

  // ── backup ──────────────────────────────────────────────────
  ipcMain.handle(IPC.BACKUP_RUN, async () => {
    const path = await runBackup()
    if (path) audit('backup_run', 'backup', null, { path })
    return path ? { path } : null
  })

  ipcMain.handle(IPC.BACKUP_FULL_ARCHIVE, async () => {
    const path = await runFullArchive()
    if (path) audit('archive_export', 'backup', null, { path })
    return path ? { path } : null
  })

  ipcMain.handle(IPC.BACKUP_LAST_RUN, () => lastBackupTimestamp())

  // ── audit log ───────────────────────────────────────────────
  // Reads of the audit log itself are intentionally not audited (would be
  // either noise or an infinite loop). Exporting it to a file is.
  ipcMain.handle(IPC.AUDIT_LIST, (_e, input: unknown) => {
    return listAudit(auditFilterSchema.parse(input ?? {}))
  })

  ipcMain.handle(IPC.AUDIT_CSV, async (_e, input: unknown) => {
    const path = await exportAuditCsv(auditFilterSchema.parse(input ?? {}))
    if (path) audit('report_csv', 'report', null, { kind: 'audit', path })
    return path ? { path } : null
  })

  // ── documents ───────────────────────────────────────────────
  ipcMain.handle(IPC.DOCUMENTS_LIST_ALL, () => {
    const docs = documentsRepo.listAll()
    audit('document_view', 'document', null, {
      scope: 'all',
      metadata_only: true,
      count: docs.length
    })
    return docs
  })

  ipcMain.handle(IPC.DOCUMENTS_LIST, (_e, arg: unknown) => {
    const clientId = idSchema.parse(arg)
    const docs = documentsRepo.list(clientId)
    audit('document_view', 'document', null, {
      client_id: clientId,
      metadata_only: true,
      count: docs.length
    })
    return docs
  })

  ipcMain.handle(IPC.DOCUMENTS_UPLOAD, async (_e, input: unknown) => {
    const args = documentUploadSchema.parse(input)
    if (!clientsRepo.get(args.clientId)) throw new Error('Client not found')

    const result = await dialog.showOpenDialog({
      title: 'Choose a document to upload',
      properties: ['openFile'],
      filters: [
        { name: 'Documents', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'heic', 'heif'] }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) return null

    const sourcePath = result.filePaths[0]
    const ext = extname(sourcePath).toLowerCase()
    if (!ALLOWED_EXTS.includes(ext)) {
      throw new Error(`Unsupported file type: ${ext || '(none)'}`)
    }

    const sourceSize = statSync(sourcePath).size
    if (sourceSize > MAX_UPLOAD_BYTES) {
      throw new Error(
        `File is too large (max ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB).`
      )
    }
    assertMagicBytesMatch(sourcePath, ext)

    const id = randomUUID()
    const stored = `${id}${ext}`
    // H4: restrict the PHI documents dir and stored file to the owner (POSIX only).
    ensureOwnerOnlyDir(documentsDir())
    copyFileSync(sourcePath, documentPath(stored))
    if (process.platform !== 'win32') {
      try {
        chmodSync(documentPath(stored), 0o600)
      } catch (err) {
        console.error(`[documents] chmod failed for ${stored}:`, err)
      }
    }
    const stat = statSync(documentPath(stored))

    const doc = documentsRepo.insert({
      id,
      client_id: args.clientId,
      doc_type: args.doc_type,
      label: args.label,
      stored_filename: stored,
      original_filename: sourcePath.split(/[\\/]/).pop() ?? null,
      mime_type: MIME_BY_EXT[ext] ?? null,
      size_bytes: stat.size,
      notes: args.notes ?? null
    })

    audit('document_upload', 'document', doc.id, {
      client_id: doc.client_id,
      doc_type: doc.doc_type,
      label: doc.label,
      original_filename: doc.original_filename,
      size_bytes: doc.size_bytes
    })
    return doc
  })

  ipcMain.handle(IPC.DOCUMENTS_OPEN, async (_e, arg: unknown) => {
    const id = idSchema.parse(arg)
    const doc = documentsRepo.get(id)
    if (!doc) return { ok: false, error: 'Document not found' }
    const err = await shell.openPath(documentPath(doc.stored_filename))
    if (err) return { ok: false, error: err }
    audit('document_view', 'document', doc.id, { client_id: doc.client_id })
    return { ok: true }
  })

  ipcMain.handle(IPC.DOCUMENTS_DOWNLOAD, async (_e, arg: unknown) => {
    const id = idSchema.parse(arg)
    const doc = documentsRepo.get(id)
    if (!doc) return null

    const result = await dialog.showSaveDialog({
      title: 'Save Document',
      defaultPath: join(app.getPath('documents'), doc.original_filename ?? doc.stored_filename)
    })
    if (result.canceled || !result.filePath) return null

    copyFileSync(documentPath(doc.stored_filename), result.filePath)
    audit('document_download', 'document', doc.id, {
      client_id: doc.client_id,
      path: result.filePath
    })
    return { path: result.filePath }
  })

  ipcMain.handle(IPC.DOCUMENTS_DELETE, (_e, arg: unknown) => {
    const id = idSchema.parse(arg)
    const doc = documentsRepo.get(id)
    if (!doc) return { ok: true }

    try {
      unlinkSync(documentPath(doc.stored_filename))
    } catch (err: unknown) {
      // ENOENT is fine — file already gone. Anything else, log and continue
      // so the row still gets removed (avoids a stranded DB row pointing at
      // a missing file).
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[documents] unlink failed:', err)
      }
    }

    documentsRepo.del(id)
    audit('document_delete', 'document', id, {
      client_id: doc.client_id,
      label: doc.label
    })
    return { ok: true }
  })

  // ── shell ───────────────────────────────────────────────────
  // Only reveal paths this main process itself wrote this session (see
  // session-outputs.ts) — export paths are user-chosen via save dialogs, so
  // this Set is the guard against revealing an arbitrary filesystem path.
  ipcMain.handle(IPC.SHELL_SHOW_ITEM_IN_FOLDER, (_e, input: unknown) => {
    const path = showItemInFolderSchema.parse(input)
    if (!isSessionOutputPath(path)) {
      throw new Error('This file was not written during this session and cannot be revealed.')
    }
    shell.showItemInFolder(path)
    return { ok: true }
  })
}
