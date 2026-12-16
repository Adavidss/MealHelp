import { afterEach, describe, expect, it } from 'vitest'
import { BACKUP_FORMAT, BACKUP_VERSION, createBackup, restoreBackup, validateBackup } from './backup'
import { db } from '@/db/database'
import { addManualGroceryItem, getGroceryList } from '@/db/grocery'

function backup(overrides: Record<string, unknown> = {}) {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: '2026-08-10T12:00:00.000Z',
    data: {
      recipes: [{ id: 'rec_1', title: 'Chili' }],
      settings: [{ id: 'settings' }],
    },
    ...overrides,
  }
}

describe('validateBackup', () => {
  it('accepts a backup and counts what is in it', () => {
    const result = validateBackup(backup())
    expect(result.ok).toBe(true)
    expect(result.summary?.total).toBe(2)
    expect(result.summary?.counts.recipes).toBe(1)
  })

  it('rejects a file that is not a backup at all', () => {
    expect(validateBackup({ hello: 'world' }).ok).toBe(false)
    expect(validateBackup(null).ok).toBe(false)
    expect(validateBackup('nope').ok).toBe(false)
  })

  it('refuses a backup from a newer version rather than importing it badly', () => {
    const result = validateBackup(backup({ version: BACKUP_VERSION + 1 }))
    expect(result.ok).toBe(false)
    expect(result.errors[0]).toMatch(/newer version/i)
  })

  it('reports a damaged section instead of importing half of it', () => {
    const result = validateBackup(backup({ data: { recipes: 'not an array' } }))
    expect(result.ok).toBe(false)
    expect(result.errors[0]).toMatch(/damaged/i)
  })

  it('tolerates a backup that predates a table', () => {
    const result = validateBackup(backup({ data: { recipes: [] } }))
    expect(result.ok).toBe(true)
    expect(result.summary?.counts.collections).toBeUndefined()
  })
})

describe('backup merge', () => {
  afterEach(async () => {
    await db.recipes.clear()
    await db.priceBook.clear()
    await db.groceryLists.clear()
  })

  it('rejects rows with missing primary keys before restoring', () => {
    expect(validateBackup(backup({ data: { recipes: [{}] } })).ok).toBe(false)
    expect(validateBackup(backup({ data: { priceBook: [{ id: 'milk' }] } })).ok).toBe(false)
  })

  it('merges independently created lists for one week into the current list id', async () => {
    const week = '2026-12-07'
    await addManualGroceryItem(week, 'milk')
    const current = (await getGroceryList(week))!
    const incoming = {
      ...current, id: 'older-phone-list', updatedAt: '2026-12-07T12:00:00.000Z',
      items: [{
        ...current.items[0], id: 'old-eggs', key: 'egg', name: 'Eggs', purchaseAddedAt: undefined,
      }],
    }
    const file = validateBackup(backup({ data: { groceryLists: [incoming] } })).backup!
    await restoreBackup(file, 'merge')
    expect(await db.groceryLists.count()).toBe(1)
    const merged = (await getGroceryList(week))!
    expect(merged.id).toBe(current.id)
    expect(merged.items.map((item) => item.name).sort()).toEqual(['Eggs', 'Milk'])
  })

  it('preserves a newer saved recipe and round-trips key-based grocery prices', async () => {
    const current = { id: 'rec_1', title: 'My latest chili', updatedAt: '2026-12-15T12:00:00.000Z' }
    await db.table('recipes').put(current)
    const price = { key: 'milk', unit: 'each', price: 3.49, updatedAt: '2026-12-07T12:00:00.000Z' }
    const older = validateBackup(backup({ data: {
      recipes: [{ id: current.id, title: 'Old chili', updatedAt: '2026-12-07T12:00:00.000Z' }],
      priceBook: [price],
    } }))
    expect(await restoreBackup(older.backup!, 'merge')).toMatchObject({ added: 1, updated: 0 })

    const exported = await createBackup()
    expect(exported.data.recipes).toEqual([current])
    expect(exported.data.priceBook).toEqual([price])
    expect(await restoreBackup(exported, 'merge')).toMatchObject({ added: 0, updated: 0 })
  })
})
