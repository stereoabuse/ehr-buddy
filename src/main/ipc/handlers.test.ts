import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../../shared/ipc-channels'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, arg?: unknown) => unknown>(),
  audit: vi.fn(),
  exportAuditCsv: vi.fn(),
  today: vi.fn(),
  allUnpaid: vi.fn(),
  listAmendments: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, arg?: unknown) => unknown) =>
      mocks.handlers.set(channel, fn)
  },
  app: { getPath: () => '/tmp', getVersion: () => '0.0.0' },
  dialog: {},
  shell: {}
}))
vi.mock('../audit', () => ({
  audit: mocks.audit,
  exportAuditCsv: mocks.exportAuditCsv,
  listAudit: vi.fn(),
  lastBackupTimestamp: vi.fn()
}))
vi.mock('../db/repos/sessions', () => ({
  today: mocks.today,
  allUnpaid: mocks.allUnpaid,
  listAmendments: mocks.listAmendments
}))
vi.mock('../db/connection', () => ({ ensureOwnerOnlyDir: vi.fn() }))
vi.mock('../db/repos/clients', () => ({}))
vi.mock('../db/repos/clinician', () => ({}))
vi.mock('../db/repos/documents', () => ({}))
vi.mock('../pdf/superbill', () => ({ generateSuperbill: vi.fn() }))
vi.mock('../pdf/note', () => ({ generateNotePdf: vi.fn() }))
vi.mock('../pdf/tax-report', () => ({ generateTaxReport: vi.fn() }))
vi.mock('../reports/csv-export', () => ({ generateCsvExport: vi.fn() }))
vi.mock('../reports/clients-csv', () => ({ generateClientsCsv: vi.fn() }))
vi.mock('../backup', () => ({ runBackup: vi.fn(), runFullArchive: vi.fn() }))

import { registerIpcHandlers } from './handlers'

function invoke(channel: string, arg?: unknown): unknown {
  return mocks.handlers.get(channel)!({}, arg)
}

describe('IPC handlers: audit coverage of PHI reads', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    registerIpcHandlers()
  })

  it("audits reading today's sessions", () => {
    mocks.today.mockReturnValue([{ id: 's1' }, { id: 's2' }])
    expect(invoke(IPC.SESSIONS_TODAY)).toHaveLength(2)
    expect(mocks.audit).toHaveBeenCalledWith('session_list_view', 'session', null, {
      scope: 'today',
      count: 2
    })
  })

  it('audits reading unpaid sessions', () => {
    mocks.allUnpaid.mockReturnValue([{ id: 's1' }])
    invoke(IPC.SESSIONS_UNPAID)
    expect(mocks.audit).toHaveBeenCalledWith('session_list_view', 'session', null, {
      scope: 'unpaid',
      count: 1
    })
  })

  it('audits reading amendments, but not an empty result', () => {
    mocks.listAmendments.mockReturnValue([])
    invoke(IPC.SESSIONS_LIST_AMENDMENTS, 's1')
    expect(mocks.audit).not.toHaveBeenCalled()

    mocks.listAmendments.mockReturnValue([{ id: 'a1' }])
    invoke(IPC.SESSIONS_LIST_AMENDMENTS, 's1')
    expect(mocks.audit).toHaveBeenCalledWith('session_view', 'session', 's1', {
      scope: 'amendments',
      count: 1
    })
  })

  it('audits an audit-log CSV export, but not a cancelled one', async () => {
    mocks.exportAuditCsv.mockResolvedValue(null)
    expect(await invoke(IPC.AUDIT_CSV, {})).toBeNull()
    expect(mocks.audit).not.toHaveBeenCalled()

    mocks.exportAuditCsv.mockResolvedValue('/out/audit.csv')
    expect(await invoke(IPC.AUDIT_CSV, {})).toEqual({ path: '/out/audit.csv' })
    expect(mocks.audit).toHaveBeenCalledWith('report_csv', 'report', null, {
      kind: 'audit',
      path: '/out/audit.csv'
    })
  })

  it('rejects a malformed report date before generating anything', async () => {
    await expect(
      invoke(IPC.REPORT_CSV, { fromDate: '../../x', toDate: '2026-12-31' })
    ).rejects.toThrow()
  })
})
