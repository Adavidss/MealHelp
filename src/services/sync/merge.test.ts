import { describe, expect, it } from 'vitest'
import { mergeGroceryRecords, mergeSettings, mergeSnapshots, toSnapshot } from './merge'
import type { SyncSnapshot } from '@/models'

const EARLY = '2026-08-01T10:00:00.000Z'
const LATE = '2026-08-02T10:00:00.000Z'

function snapshot(tables: Record<string, unknown[]>, tombstones: unknown[] = []): SyncSnapshot {
  return {
    version: 1,
    tables: tables as SyncSnapshot['tables'],
    tombstones: tombstones as SyncSnapshot['tombstones'],
    writtenAt: LATE,
  }
}

describe('mergeSnapshots', () => {
  it('keeps the newest edit of a record, whichever phone made it', () => {
    const result = mergeSnapshots({
      local: { recipes: [{ id: 'r1', title: 'Chili', updatedAt: EARLY }] },
      localTombstones: [],
      remote: snapshot({ recipes: [{ id: 'r1', title: 'Chili, improved', updatedAt: LATE }] }),
    })

    expect(result.tables.recipes[0].title).toBe('Chili, improved')
    // And the local database is told to write it.
    expect(result.writes.recipes).toHaveLength(1)
  })

  it('leaves a local edit alone when it is the newer one', () => {
    const result = mergeSnapshots({
      local: { recipes: [{ id: 'r1', title: 'Mine', updatedAt: LATE }] },
      localTombstones: [],
      remote: snapshot({ recipes: [{ id: 'r1', title: 'Theirs', updatedAt: EARLY }] }),
    })

    expect(result.tables.recipes[0].title).toBe('Mine')
    // Nothing to write: the local copy already won.
    expect(result.writes.recipes).toBeUndefined()
  })

  it('brings across records the other phone has and this one does not', () => {
    const result = mergeSnapshots({
      local: { recipes: [] },
      localTombstones: [],
      remote: snapshot({ recipes: [{ id: 'new', title: 'Theirs', updatedAt: LATE }] }),
    })
    expect(result.tables.recipes).toHaveLength(1)
    expect(result.writes.recipes).toHaveLength(1)
  })

  /**
   * Without this a recipe one person deletes reappears the next time the other
   * syncs, for ever — the classic sync bug that makes people stop trusting it.
   */
  it('carries a deletion across, rather than letting the record come back', () => {
    const result = mergeSnapshots({
      local: { recipes: [{ id: 'r1', title: 'Chili', updatedAt: EARLY }] },
      localTombstones: [],
      remote: snapshot({ recipes: [] }, [
        { id: 'recipes:r1', table: 'recipes', recordId: 'r1', deletedAt: LATE },
      ]),
    })

    expect(result.tables.recipes).toHaveLength(0)
    expect(result.deletions.recipes).toEqual(['r1'])
  })

  /** "I deleted it" and "no, I changed it" are told apart by the clock. */
  it('keeps a record that was edited after it was deleted elsewhere', () => {
    const result = mergeSnapshots({
      local: { recipes: [{ id: 'r1', title: 'Rescued', updatedAt: LATE }] },
      localTombstones: [],
      remote: snapshot({ recipes: [] }, [
        { id: 'recipes:r1', table: 'recipes', recordId: 'r1', deletedAt: EARLY },
      ]),
    })

    expect(result.tables.recipes).toHaveLength(1)
    expect(result.deletions.recipes).toBeUndefined()
  })

  it("never loses the other phone's tombstones when it uploads", () => {
    const result = mergeSnapshots({
      local: { recipes: [] },
      localTombstones: [{ id: 'recipes:mine', table: 'recipes', recordId: 'mine', deletedAt: EARLY }],
      remote: snapshot({}, [
        { id: 'recipes:theirs', table: 'recipes', recordId: 'theirs', deletedAt: LATE },
      ]),
    })

    const uploaded = toSnapshot(result, LATE)
    expect(uploaded.tombstones.map((stone) => stone.id).sort()).toEqual([
      'recipes:mine',
      'recipes:theirs',
    ])
  })

  it('survives a household that has never been synced to', () => {
    const result = mergeSnapshots({
      local: { recipes: [{ id: 'r1', updatedAt: EARLY }] },
      localTombstones: [],
      remote: undefined,
    })
    expect(result.tables.recipes).toHaveLength(1)
    expect(result.writes).toEqual({})
  })
})

describe('grocery line edits', () => {
  it('keeps earlier purchase coverage from a reduced plan alongside a newer aisle edit', () => {
    const firstBuild = '2026-07-30T10:00:00.000Z'
    const reduced = {
      id: 'list', updatedAt: EARLY, generatedAt: EARLY,
      items: [{
        key: 'carrot', quantities: [{ amount: 0.5, unit: 'kg' }], checked: true, updatedAt: firstBuild,
        quantityReview: { covered: [{ amount: 1, unit: 'kg' }] },
      }],
    }
    const moved = {
      id: 'list', updatedAt: LATE, generatedAt: firstBuild,
      items: [{
        key: 'carrot', quantities: [{ amount: 1, unit: 'kg' }], checked: true, updatedAt: firstBuild,
        aisleOverride: 'Frozen', aisleUpdatedAt: LATE,
      }],
    }
    const merged = mergeGroceryRecords(moved, reduced)
    expect(merged?.items).toMatchObject([{
      checked: true, updatedAt: firstBuild, category: 'Frozen',
      quantities: [{ amount: 0.5, unit: 'kg' }],
      quantityReview: { covered: [{ amount: 1, unit: 'kg' }] },
    }])
    expect(mergeGroceryRecords(reduced, moved)).toEqual(merged)
  })

  it('keeps an earlier check-off when a second phone changes the aisle and quantity', () => {
    const checked = {
      id: 'list', updatedAt: EARLY,
      items: [{ id: 'a', key: 'milk', category: 'Dairy & Eggs', checked: true, updatedAt: EARLY }],
    }
    const edited = {
      id: 'list', updatedAt: LATE,
      items: [{
        id: 'b', key: 'milk', checked: false, category: 'Other',
        aisleOverride: 'Other', quantityOverride: [{ amount: 2 }], detailsUpdatedAt: LATE,
      }],
    }
    expect(mergeGroceryRecords(checked, edited)?.items).toMatchObject([{
      checked: true, category: 'Other', quantityOverride: [{ amount: 2 }],
    }])
  })

  it('merges independent aisle and quantity edits when both phones started with an existing override', () => {
    const initial = '2026-07-31T10:00:00.000Z'
    const aisleEdit = {
      id: 'list', updatedAt: LATE,
      items: [{
        key: 'milk', aisleOverride: 'Other', category: 'Other',
        aisleUpdatedAt: LATE, quantityOverride: [{ amount: 1 }], quantityUpdatedAt: initial,
        detailsUpdatedAt: LATE,
      }],
    }
    const quantityEdit = {
      id: 'list', updatedAt: EARLY,
      items: [{
        key: 'milk', aisleOverride: 'Dairy & Eggs', category: 'Dairy & Eggs',
        aisleUpdatedAt: initial, quantityOverride: [{ amount: 2 }], quantityUpdatedAt: EARLY,
        detailsUpdatedAt: EARLY,
      }],
    }
    const merged = mergeGroceryRecords(aisleEdit, quantityEdit)
    expect(merged?.items).toMatchObject([{ category: 'Other', quantityOverride: [{ amount: 2 }] }])
    expect(mergeGroceryRecords(quantityEdit, aisleEdit)).toEqual(merged)
  })

  it('keeps the unmet portion when an offline check covers the pre-rebuild quantity', () => {
    const olderBuild = '2026-07-31T10:00:00.000Z'
    const checkedAt = '2026-08-03T10:00:00.000Z'
    const rebuilt = {
      id: 'list', updatedAt: LATE, generatedAt: LATE,
      items: [{ id: 'carrot-row', key: 'carrot', quantities: [{ amount: 4 }], checked: false, updatedAt: olderBuild }],
    }
    const offlineCheck = {
      id: 'list', updatedAt: checkedAt, generatedAt: olderBuild,
      items: [{ id: 'carrot-row', key: 'carrot', quantities: [{ amount: 2 }], checked: true, updatedAt: checkedAt }],
    }
    const merged = mergeGroceryRecords(rebuilt, offlineCheck)
    expect(merged).toMatchObject({
      generatedAt: LATE,
      items: [{
        quantities: [{ amount: 4 }], checked: false, updatedAt: checkedAt,
        quantityReview: { covered: [{ amount: 2 }] },
      }],
    })
    expect(mergeGroceryRecords(offlineCheck, rebuilt)).toEqual(merged)
    expect(mergeGroceryRecords(merged, offlineCheck)).toEqual(merged)
  })

  it('reopens just the added purchase when it syncs into a checked planned row', () => {
    const olderBuild = '2026-07-31T10:00:00.000Z'
    const checkedAt = '2026-08-03T10:00:00.000Z'
    const planned = {
      id: 'list', updatedAt: checkedAt, generatedAt: LATE,
      items: [{
        id: 'planned', key: 'carrot', quantities: [{ amount: 4 }], checked: true, updatedAt: checkedAt,
        sources: [{ recipeTitle: 'Roast', originalText: '4 carrots' }],
      }],
    }
    const explicit = {
      id: 'list', updatedAt: EARLY, generatedAt: olderBuild,
      items: [{
        id: 'manual', key: 'carrot', quantities: [{ amount: 2 }], manual: true, checked: false,
        purchaseAddedAt: EARLY, updatedAt: EARLY,
        sources: [{ recipeTitle: 'Added by you', originalText: '2 carrots' }],
      }],
    }

    const merged = mergeGroceryRecords(planned, explicit)
    expect(merged?.items).toMatchObject([{
      id: 'planned', quantities: [{ amount: 6 }], checked: false,
      quantityReview: { covered: [{ amount: 4 }] },
      manualPurchase: { quantities: [{ amount: 2 }] },
    }])
    expect(mergeGroceryRecords(explicit, planned)).toEqual(merged)
    expect(mergeGroceryRecords(merged, explicit)).toEqual(merged)

    const addedAt = '2026-08-04T10:00:00.000Z'
    const laterPurchase = {
      ...explicit,
      updatedAt: addedAt,
      items: explicit.items.map((item) => ({ ...item, updatedAt: addedAt, purchaseAddedAt: addedAt })),
    }
    const laterMerged = mergeGroceryRecords(planned, laterPurchase)
    expect(laterMerged?.items).toMatchObject([{
      checked: false, updatedAt: addedAt, quantityReview: { covered: [{ amount: 4 }] },
    }])
    expect(mergeGroceryRecords(laterMerged, laterPurchase)).toEqual(laterMerged)
  })

  it('keeps a newer plan rebuild when an older copy of the list has a later aisle edit', () => {
    const original = '2026-07-31T10:00:00.000Z'
    const review = { covered: [{ amount: 2 }], wasArchived: true }
    const rebuilt = {
      id: 'list', updatedAt: EARLY, generatedAt: EARLY,
      items: [{ key: 'lemons', quantities: [{ amount: 4 }], checked: false, quantityReview: review, updatedAt: EARLY }],
    }
    const edited = {
      id: 'list', updatedAt: LATE, generatedAt: original,
      items: [{
        key: 'lemons', quantities: [{ amount: 2 }], checked: true, archived: true, updatedAt: original,
        aisleOverride: 'Frozen', category: 'Frozen', aisleUpdatedAt: LATE,
      }],
    }
    const merged = mergeGroceryRecords(rebuilt, edited)
    expect(merged).toMatchObject({
      updatedAt: LATE, generatedAt: EARLY,
      items: [{ key: 'lemons', quantities: [{ amount: 4 }], checked: false, quantityReview: review, category: 'Frozen' }],
    })
    expect(mergeGroceryRecords(edited, rebuilt)).toEqual(merged)
    expect(mergeGroceryRecords(merged, edited)).toEqual(merged)
  })

  it('honors a later explicit removal of a generated row, even when the older copy made it', () => {
    const rebuilt = {
      id: 'list', updatedAt: EARLY, generatedAt: EARLY,
      items: [{ key: 'lemons', quantities: [{ amount: 4 }] }, { key: 'bananas', quantities: [{ amount: 2 }] }],
    }
    const edited = {
      id: 'list', updatedAt: LATE, generatedAt: '2026-07-31T10:00:00.000Z',
      items: [],
      removedPurchases: { lemons: LATE },
    }
    expect(mergeGroceryRecords(rebuilt, edited)?.items).toEqual([rebuilt.items[1]])
  })

  it('keeps a deliberate quantity reset when the newer list was only checked off', () => {
    const reset = {
      id: 'list', updatedAt: EARLY,
      items: [{ key: 'milk', quantityOverride: null, detailsUpdatedAt: EARLY }],
    }
    const checked = {
      id: 'list', updatedAt: LATE,
      items: [{ key: 'milk', checked: true, updatedAt: LATE, quantityOverride: [{ amount: 2 }] }],
    }
    expect(mergeGroceryRecords(reset, checked)?.items).toMatchObject([{
      checked: true, quantityOverride: null,
    }])
  })
})

describe('settings', () => {
  /** A shared kitchen is not a shared screen. */
  it('shares the kitchen but leaves the theme on the phone it was set on', () => {
    const merged = mergeSettings(
      { id: 'settings', theme: 'midnight', defaultServings: 2, updatedAt: EARLY },
      { id: 'settings', theme: 'citrus', defaultServings: 6, updatedAt: LATE },
    )

    expect(merged?.defaultServings).toBe(6)
    expect(merged?.theme).toBe('midnight')
  })

  it('does not import a theme onto a phone that had none', () => {
    const merged = mergeSettings(undefined, {
      id: 'settings',
      theme: 'citrus',
      defaultServings: 6,
      updatedAt: LATE,
    })
    expect(merged?.defaultServings).toBe(6)
    expect(merged?.theme).toBeUndefined()
  })

  it('never uploads the personal half', () => {
    const result = mergeSnapshots({
      local: { settings: [{ id: 'settings', theme: 'midnight', weekStartsOn: 0, updatedAt: LATE }] },
      localTombstones: [],
    })
    const uploaded = toSnapshot(result, LATE)
    expect(uploaded.tables.settings[0]).not.toHaveProperty('theme')
    expect(uploaded.tables.settings[0]).toHaveProperty('weekStartsOn', 0)
  })
})

describe('quiet syncs', () => {
  /**
   * Two phones that agree should stay quiet. Reporting "1 change" every time
   * the app opens would make the count meaningless on the day it matters.
   */
  it('reports nothing to write when both sides already match', () => {
    const settings = { id: 'settings', theme: 'midnight', defaultServings: 4, updatedAt: LATE }
    const result = mergeSnapshots({
      local: { settings: [settings] },
      localTombstones: [],
      remote: snapshot({ settings: [{ id: 'settings', defaultServings: 4, updatedAt: LATE }] }),
    })
    expect(result.writes).toEqual({})
  })
})

describe('two people shopping from one list', () => {
  const list = (updatedAt: string, ticked: Record<string, string>) => ({
    id: 'gl1',
    weekStart: '2026-08-24',
    updatedAt,
    items: ['milk', 'eggs', 'bread'].map((key) => ({
      id: `${key}-id`,
      key,
      name: key,
      checked: key in ticked,
      updatedAt: ticked[key] as string | undefined,
      quantities: [],
      category: 'Other',
      sources: [],
    })),
  })

  function merge(local: ReturnType<typeof list>, remote: ReturnType<typeof list>) {
    const result = mergeSnapshots({
      local: { groceryLists: [local] },
      localTombstones: [],
      remote: snapshot({ groceryLists: [remote] }),
    })
    const merged = result.tables.groceryLists[0] as ReturnType<typeof list>
    return merged.items.filter((item) => item.checked).map((item) => item.key).sort()
  }

  /**
   * The bug this exists for: a whole list replacing a whole list meant one
   * shopper's ticks vanished in front of them, mid-shop.
   */
  it('keeps both shoppers ticks', () => {
    const hers = list('2026-08-24T10:00:05Z', { milk: '2026-08-24T10:00:05Z' })
    const his = list('2026-08-24T10:00:03Z', { bread: '2026-08-24T10:00:03Z' })
    expect(merge(hers, his)).toEqual(['bread', 'milk'])
  })

  it('lets the newer change to one line win, in either direction', () => {
    // He ticked bread, then she unticked it a moment later: it stays unticked.
    const hers = list('2026-08-24T10:00:05Z', {})
    const his = list('2026-08-24T10:00:03Z', { bread: '2026-08-24T10:00:03Z' })
    hers.items = hers.items.map((item) =>
      item.key === 'bread' ? { ...item, updatedAt: '2026-08-24T10:00:04Z' } : item,
    )
    expect(merge(hers, his)).toEqual([])
  })

  it('lets a real tick beat a line nobody has touched', () => {
    const hers = list('2026-08-24T10:00:05Z', {})
    const his = list('2026-08-24T10:00:03Z', { bread: '2026-08-24T10:00:03Z' })
    hers.items = hers.items.map((item) => ({ ...item, updatedAt: undefined }))
    // Her list is newer, but she never touched bread and he ticked it.
    expect(merge(hers, his)).toEqual(['bread'])
  })

  it('converges two independently created lists for the same week', () => {
    const hers = { ...list(LATE, { milk: LATE }), id: 'second-list' }
    const his = { ...list(EARLY, { eggs: EARLY }), id: 'first-list' }
    const result = mergeSnapshots({
      local: { groceryLists: [hers] },
      localTombstones: [],
      remote: snapshot({ groceryLists: [his] }),
    })
    expect(result.tables.groceryLists).toHaveLength(1)
    expect(result.tables.groceryLists[0].id).toBe('first-list')
    expect(result.deletions.groceryLists).toEqual(['second-list'])
    expect(merge(hers, his)).toEqual(['eggs', 'milk'])
  })

  it('keeps an intentional removal when an offline copy still has the old purchase', () => {
    const purchase = { ...list(EARLY, {}).items[0], manual: true, purchaseAddedAt: EARLY }
    const ours = { ...list(LATE, {}), items: [], removedPurchases: { milk: LATE } }
    const theirs = { ...list(EARLY, {}), items: [purchase] }
    expect(mergeGroceryRecords(ours, theirs)?.items).toEqual([])
    const later = '2026-08-03T10:00:00.000Z'
    const staleRebuild = { ...theirs, updatedAt: later }
    expect(mergeGroceryRecords(ours, staleRebuild)?.items).toEqual([])
    const readded = { ...theirs, updatedAt: later, items: [{ ...purchase, purchaseAddedAt: later }] }
    expect(mergeGroceryRecords(ours, readded)?.items).toHaveLength(1)
  })

  /** Which lines exist is still settled by the newer list, so a rebuild works. */
  it('takes the newer lists own set of lines', () => {
    const hers = list('2026-08-24T10:00:05Z', {})
    hers.items = hers.items.filter((item) => item.key !== 'eggs')
    const his = list('2026-08-24T10:00:03Z', { eggs: '2026-08-24T10:00:03Z' })
    const result = mergeSnapshots({
      local: { groceryLists: [hers] },
      localTombstones: [],
      remote: snapshot({ groceryLists: [his] }),
    })
    const merged = result.tables.groceryLists[0] as typeof hers
    expect(merged.items.map((item) => item.key)).toEqual(['milk', 'bread'])
  })
})
