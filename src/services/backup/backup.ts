import { ALL_TABLE_NAMES, db, type TableName } from '@/db/database'
import { nowISO } from '@/utils/id'
import type { GroceryList } from '@/models'
import { mergeGroceryRecords, type Record_ } from '@/services/sync/merge'
import { recordBackup } from '@/services/storage/backupRecord'

/**
 * Everything lives on the device, so an export is the only copy that survives a
 * lost phone or a cleared browser. The format is plain JSON on purpose: it can
 * be read, diffed and salvaged by hand if MealHelp itself ever fails.
 */

export const BACKUP_FORMAT = 'mealhelp-backup'
export const BACKUP_VERSION = 1

export interface BackupFile {
  format: typeof BACKUP_FORMAT
  version: number
  exportedAt: string
  data: Partial<Record<TableName, unknown[]>>
}

export async function createBackup(): Promise<BackupFile> {
  const tables = ALL_TABLE_NAMES.map((name) => db.table(name))
  const data = await db.transaction('r', tables, async () => {
    const rows = await Promise.all(tables.map((table) => table.toArray()))
    return Object.fromEntries(ALL_TABLE_NAMES.map((name, index) => [name, rows[index]]))
  })
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: nowISO(),
    data,
  }
}

export function backupFilename(date = new Date()): string {
  const stamp = date.toISOString().slice(0, 10)
  return `mealhelp-backup-${stamp}.json`
}

export async function downloadBackup(): Promise<void> {
  const backup = await createBackup()
  const blob = new Blob([JSON.stringify(backup, null, 2)], {
    type: 'application/json',
  })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = backupFilename()
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
  // So Settings can answer "am I covered?" rather than leaving it to memory.
  recordBackup()
}

interface BackupRow {
  id?: string
  key?: string
  updatedAt?: string
}

function primaryKey(table: TableName, row: unknown): string | undefined {
  if (!row || typeof row !== 'object') return undefined
  const data = row as BackupRow
  const key = table === 'priceBook' ? data.key : data.id
  return typeof key === 'string' && key.trim() ? key : undefined
}

export interface BackupSummary {
  exportedAt?: string
  counts: Partial<Record<TableName, number>>
  total: number
}

export interface ValidationResult {
  ok: boolean
  errors: string[]
  backup?: BackupFile
  summary?: BackupSummary
}

/** Checks a file before anything is written, so a bad import cannot destroy data. */
export function validateBackup(raw: unknown): ValidationResult {
  const errors: string[] = []

  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ["That file isn't a MealHelp backup."] }
  }

  const candidate = raw as Partial<BackupFile>

  if (candidate.format !== BACKUP_FORMAT) {
    errors.push("That file isn't a MealHelp backup.")
  }
  if (!Number.isInteger(candidate.version) || (candidate.version ?? 0) < 1) {
    errors.push('The backup is missing its version number.')
  } else if ((candidate.version ?? 0) > BACKUP_VERSION) {
    errors.push(
      'That backup was made by a newer version of MealHelp. Update the app and try again.',
    )
  }
  if (!candidate.data || typeof candidate.data !== 'object' || Array.isArray(candidate.data)) {
    errors.push('The backup has no data in it.')
  }

  if (errors.length) return { ok: false, errors }

  const data = candidate.data as Record<string, unknown>
  const counts: Partial<Record<TableName, number>> = {}
  let total = 0

  for (const table of ALL_TABLE_NAMES) {
    const rows = data[table]
    if (rows == null) continue
    if (!Array.isArray(rows) || rows.some((row) => !primaryKey(table, row))) {
      errors.push(`The "${table}" section of the backup is damaged.`)
      continue
    }
    counts[table] = rows.length
    total += rows.length
  }

  if (errors.length) return { ok: false, errors }

  return {
    ok: true,
    errors: [],
    backup: candidate as BackupFile,
    summary: { exportedAt: candidate.exportedAt, counts, total },
  }
}

export type RestoreMode = 'merge' | 'replace'

export interface RestoreResult {
  added: number
  updated: number
  mode: RestoreMode
}

/**
 * Restores a validated backup.
 *
 * `merge` adds missing records and keeps a current record if its timestamp
 * is newer than the imported one. `replace` empties every table first, which is why the caller has to
 * confirm it explicitly — it is the one operation in MealHelp that can lose
 * data the user did not choose to delete.
 */
export async function restoreBackup(
  backup: BackupFile,
  mode: RestoreMode,
): Promise<RestoreResult> {
  let added = 0
  let updated = 0

  await db.transaction('rw', ALL_TABLE_NAMES.map((name) => db.table(name)), async () => {
    for (const name of ALL_TABLE_NAMES) {
      const table = db.table(name)
      const rows = (backup.data[name] ?? []) as BackupRow[]

      if (mode === 'replace') {
        await table.clear()
        if (rows.length) await table.bulkPut(rows)
        added += rows.length
        continue
      }

      for (const row of rows) {
        const key = primaryKey(name, row)
        if (!key) throw new Error(`Invalid record in ${name}`)
        if (name === 'groceryLists') {
          const incoming = row as GroceryList
          const existing = typeof incoming.weekStart === 'string'
            ? await db.groceryLists.where('weekStart').equals(incoming.weekStart).first()
            : undefined
          if (existing) {
            const current = existing as unknown as Record_
            const merged = mergeGroceryRecords(current, incoming as unknown as Record_, true)
            if (merged && merged !== current) {
              await table.put({ ...merged, id: existing.id, planId: existing.planId ?? incoming.planId })
              updated++
            }
            continue
          }
        }
        const existing: BackupRow | undefined = await table.get(key)
        const currentStamp = Date.parse(existing?.updatedAt ?? '')
        const incomingStamp = Date.parse(row.updatedAt ?? '')
        if (Number.isFinite(currentStamp) && (!Number.isFinite(incomingStamp) || currentStamp >= incomingStamp)) {
          continue
        }
        await table.put(row)
        if (existing) updated++
        else added++
      }
    }
  })

  return { added, updated, mode }
}

export async function readBackupFile(file: File): Promise<ValidationResult> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await file.text())
  } catch {
    return {
      ok: false,
      errors: ["That file couldn't be read as JSON. Pick a MealHelp backup file."],
    }
  }
  return validateBackup(parsed)
}

/** Wipes everything. Used only behind an explicit, typed confirmation. */
export async function deleteAllData(): Promise<void> {
  await db.transaction('rw', ALL_TABLE_NAMES.map((name) => db.table(name)), async () => {
    for (const name of ALL_TABLE_NAMES) {
      await db.table(name).clear()
    }
  })
}
