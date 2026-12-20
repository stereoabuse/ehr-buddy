import { readdirSync, rmSync } from 'fs'
import { join } from 'path'

// runFullArchive snapshots the database to archive-snapshot-<uuid>.db in
// userData and removes it when done. A crash mid-archive leaves that PHI copy
// behind, so sweep any leftovers at startup.
const SNAPSHOT_NAME = /^archive-snapshot-[0-9a-f-]{36}\.db(-wal|-shm|-journal)?$/

export function removeStaleArchiveSnapshots(dir: string): string[] {
  const removed: string[] = []
  try {
    for (const name of readdirSync(dir)) {
      if (!SNAPSHOT_NAME.test(name)) continue
      rmSync(join(dir, name), { force: true })
      removed.push(name)
    }
  } catch (err) {
    console.error('[archive] stale snapshot cleanup failed:', err)
  }
  return removed
}
