import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { removeStaleArchiveSnapshots } from './archive-snapshots'

const UUID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'

describe('removeStaleArchiveSnapshots', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ehrbuddy-snap-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('removes leftover snapshots and their sidecars', () => {
    writeFileSync(join(dir, `archive-snapshot-${UUID}.db`), 'x')
    writeFileSync(join(dir, `archive-snapshot-${UUID}.db-journal`), 'x')

    const removed = removeStaleArchiveSnapshots(dir)

    expect(removed.sort()).toEqual([
      `archive-snapshot-${UUID}.db`,
      `archive-snapshot-${UUID}.db-journal`
    ])
    expect(readdirSync(dir)).toEqual([])
  })

  it('leaves the real database, documents, and lookalike names alone', () => {
    const keep = [
      'ehrbuddy.db',
      'ehrbuddy.db-wal',
      'archive-snapshot-notes.db',
      `my-archive-snapshot-${UUID}.db`,
      `archive-snapshot-${UUID}.db.bak`
    ]
    for (const name of keep) writeFileSync(join(dir, name), 'x')
    mkdirSync(join(dir, 'documents'))

    expect(removeStaleArchiveSnapshots(dir)).toEqual([])
    for (const name of keep) expect(existsSync(join(dir, name))).toBe(true)
    expect(existsSync(join(dir, 'documents'))).toBe(true)
  })

  it('returns an empty list when the directory does not exist', () => {
    expect(removeStaleArchiveSnapshots(join(dir, 'missing'))).toEqual([])
  })
})
