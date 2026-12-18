import type { GroceryItem, SyncSnapshot, Tombstone } from '@/models'
import { DEVICE_ONLY_SETTINGS, SYNCED_TABLES, SYNC_VERSION } from '@/models'
import { mergeGroceryLists, reconcileShoppingCoverage } from '@/services/groceryAggregator'

/**
 * Merging two phones' worth of a kitchen.
 *
 * Deliberately the dullest rule that works: the newest edit of a record wins,
 * a deletion beats anything older than it, and nothing is ever merged
 * field-by-field. Two people editing the same recipe in the same minute is
 * rare; a clever merge producing a recipe neither of them wrote is worse than
 * one of them having to redo an edit.
 *
 * Pure, so the whole thing can be tested without a network or a database.
 */

export interface Record_ {
  id?: string
  key?: string
  updatedAt?: string
  [field: string]: unknown
}

/** The id a record is stored under: most use `id`, the price book uses `key`. */
export function recordId(record: Record_): string | undefined {
  return (record.id as string) ?? (record.key as string)
}

function newer(a: Record_ | undefined, b: Record_ | undefined): Record_ | undefined {
  if (!a) return b
  if (!b) return a
  const left = (a.updatedAt as string) ?? ''
  const right = (b.updatedAt as string) ?? ''
  return right > left ? b : a
}

/**
 * Settings are one row, so "newest wins" would drag the other phone's theme
 * across with the household's meal slots. The shared half wins by date; the
 * personal half never leaves the device.
 */
export function mergeSettings(local: Record_ | undefined, remote: Record_ | undefined): Record_ | undefined {
  const winner = newer(local, remote)
  if (!winner) return undefined
  if (!local) {
    // Nothing local to protect, but do not import somebody else's theme.
    const fresh = { ...winner }
    for (const field of DEVICE_ONLY_SETTINGS) delete fresh[field]
    return fresh
  }
  // Unchanged is worth saying out loud: returning the same object is how the
  // merge reports "nothing to write", so an unchanged settings row does not
  // count as a change on every sync.
  if (winner === local) return local
  const merged = { ...winner }
  for (const field of DEVICE_ONLY_SETTINGS) {
    if (field in local) merged[field] = local[field]
    else delete merged[field]
  }
  return merged
}

/**
 * A line's own stamp — empty when nobody has ever touched it.
 *
 * Falling back to the list's stamp was the obvious thing and the wrong one: it
 * made every untouched line on the newer list look freshly ticked, so a list
 * that happened to be saved a second later beat a real tick made on the other
 * phone. A line nobody has touched holds no opinion, and loses to one somebody
 * has.
 */
function itemStamp(item: GroceryItem): string {
  return item.updatedAt ?? ''
}

function aisleStamp(item: GroceryItem): string {
  return item.aisleOverride ? item.aisleUpdatedAt ?? item.detailsUpdatedAt ?? itemStamp(item) : ''
}

function quantityStamp(item: GroceryItem): string {
  return item.quantityOverride === undefined ? '' : item.quantityUpdatedAt ?? item.detailsUpdatedAt ?? ''
}

/**
 * Merge item states independently. The last rebuild supplies recipe-derived
 * rows, while item edits and explicit purchases carry their own timestamps.
 */
export function mergeGroceryRecords(
  local: Record_ | undefined,
  remote: Record_ | undefined,
  recoverLegacyPurchases = false,
): Record_ | undefined {
  const latest = newer(local, remote)
  if (!latest) return undefined
  const earlier = latest === local ? remote : local
  if (!earlier) return latest

  const earlierRebuiltLater = typeof earlier.generatedAt === 'string' &&
    typeof latest.generatedAt === 'string' && earlier.generatedAt > latest.generatedAt
  const base = earlierRebuiltLater ? earlier : latest
  const other = earlierRebuiltLater ? latest : earlier
  const builtAt = typeof base.generatedAt === 'string' ? base.generatedAt : ''
  const otherBuiltAt = typeof other.generatedAt === 'string' ? other.generatedAt : ''

  const baseItems = (base.items as GroceryItem[] | undefined) ?? []
  const otherItems = (other.items as GroceryItem[] | undefined) ?? []
  const removed = new Map(Object.entries((base.removedPurchases as Record<string, string> | undefined) ?? {}))
  let changed = earlierRebuiltLater
  const otherRemovals = (other.removedPurchases as Record<string, string> | undefined) ?? {}
  for (const [key, stamp] of Object.entries(otherRemovals)) {
    if (stamp <= (removed.get(key) ?? '')) continue
    removed.set(key, stamp)
    changed = true
  }

  // Keyed by ingredient, not by id: two phones that each built the week's list
  // before syncing gave the same onion two different ids.
  const theirs = new Map<string, GroceryItem>()
  for (const item of otherItems) if (item.key) theirs.set(item.key, item)

  const isRemoved = (item: GroceryItem) => {
    const stamp = removed.get(item.key)
    if (!stamp) return false
    if (item.purchaseAddedAt) return stamp >= item.purchaseAddedAt
    if (item.manual) return Boolean(item.sources?.some((source) => source.recipeTitle === 'Added by you'))
    return Boolean(builtAt && stamp >= builtAt && stamp >= itemStamp(item))
  }
  const items: GroceryItem[] = []
  const seen = new Set<string>()
  for (const item of baseItems) {
    seen.add(item.key)
    if (isRemoved(item)) {
      changed = true
      const replacement = theirs.get(item.key)
      if (replacement?.purchaseAddedAt && !isRemoved(replacement)) items.push(replacement)
      continue
    }
    const match = theirs.get(item.key)
    if (!match || isRemoved(match)) {
      items.push(item)
      continue
    }
    const attachPurchase = !item.purchaseAddedAt && !item.manual &&
      !item.manualPurchase && Boolean(match.purchaseAddedAt && match.manual)
    const itemStatusAt = itemStamp(item)
    const matchStatusAt = itemStamp(match)
    // An unchecked supplemental purchase does not uncheck the planned portion.
    const hasMatchingStatus = !attachPurchase || Boolean(match.checked || match.haveIt || match.quantityReview)
    const newerStatus = hasMatchingStatus && matchStatusAt > itemStatusAt
    const newerAisle = aisleStamp(match) > aisleStamp(item)
    const newerQuantity = quantityStamp(match) > quantityStamp(item)
    const combined = attachPurchase ? mergeGroceryLists([match], [item])[0] : undefined
    if (!newerStatus && !newerAisle && !newerQuantity && !attachPurchase) {
      items.push(item)
      continue
    }
    changed = true
    const mergedItem: GroceryItem = {
      ...item,
      ...(combined ? {
        manualPurchase: combined.manualPurchase,
        purchaseAddedAt: combined.purchaseAddedAt,
        quantities: combined.quantities,
        sources: combined.sources,
        optional: combined.optional,
        pantryStaple: combined.pantryStaple,
      } : {}),
      ...(newerStatus ? {
        checked: match.checked,
        haveIt: match.haveIt,
        archived: match.archived,
        quantityReview: match.quantityReview,
        note: match.note,
        updatedAt: match.updatedAt,
      } : {}),
      ...(newerAisle || newerQuantity ? {
        aisleOverride: newerAisle ? match.aisleOverride : item.aisleOverride,
        category: newerAisle ? match.aisleOverride ?? item.category : item.category,
        aisleUpdatedAt: aisleStamp(newerAisle ? match : item),
        quantityOverride: newerQuantity ? match.quantityOverride : item.quantityOverride,
        quantityUpdatedAt: quantityStamp(newerQuantity ? match : item),
        detailsUpdatedAt: [item.detailsUpdatedAt ?? '', match.detailsUpdatedAt ?? ''].sort()[1],
      } : {}),
    }
    // An offline check covers the amount on that device. Recompute the
    // remainder if the other device rebuilt the plan or added a purchase.
    const priorStatus = newerStatus ? match : item
    const needsCoverage = attachPurchase || (newerStatus && builtAt > otherBuiltAt)
    const coverageStamp = [builtAt, itemStatusAt, matchStatusAt].sort()[2]
    items.push(needsCoverage && Array.isArray(mergedItem.quantities) && Array.isArray(priorStatus.quantities)
      ? reconcileShoppingCoverage(mergedItem, priorStatus, coverageStamp)
      : mergedItem)
  }
  for (const item of otherItems) {
    if (seen.has(item.key) || isRemoved(item)) continue
    const recorded = item.purchaseAddedAt || (recoverLegacyPurchases && item.manual && !removed.has(item.key))
    if (!recorded) continue
    seen.add(item.key)
    items.push(item)
    changed = true
  }

  return changed ? {
    ...latest,
    generatedAt: base.generatedAt,
    extras: base.extras,
    items,
    removedPurchases: Object.fromEntries(removed),
  } : latest
}

export interface MergeResult {
  /** What each table should contain after merging. */
  tables: Record<string, Record_[]>
  /** Every tombstone either side knows about, deduplicated. */
  tombstones: Tombstone[]
  /** Ids to delete locally, by table, because the other phone deleted them. */
  deletions: Record<string, string[]>
  /** Records to write locally, by table. */
  writes: Record<string, Record_[]>
}

/**
 * One table's worth of merging.
 *
 * A tombstone removes a record unless the record has been edited *since* it
 * was deleted — which is how "I deleted it" and "no, I changed it, keep it"
 * are told apart without asking anybody.
 */
function mergeTable(
  local: Record_[],
  remote: Record_[],
  tombstones: Map<string, Tombstone>,
  table: string,
): { merged: Record_[]; writes: Record_[]; deletions: string[] } {
  const byId = new Map<string, Record_>()
  for (const record of local) {
    const id = recordId(record)
    if (id) byId.set(id, record)
  }

  const writes: Record_[] = []
  for (const record of remote) {
    const id = recordId(record)
    if (!id) continue
    const mine = byId.get(id)
    const winner =
      table === 'settings'
        ? mergeSettings(mine, record)
        : table === 'groceryLists'
          ? mergeGroceryRecords(mine, record)
          : newer(mine, record)
    if (!winner) continue
    byId.set(id, winner)
    // Only worth writing if the remote copy is the one that won.
    if (winner !== mine) writes.push(winner)
  }

  const deletions: string[] = []
  for (const [id, record] of [...byId.entries()]) {
    const tombstone = tombstones.get(`${table}:${id}`)
    if (!tombstone) continue
    const updatedAt = (record.updatedAt as string) ?? ''
    // Edited after it was deleted: the edit is the later word.
    if (updatedAt > tombstone.deletedAt) continue
    byId.delete(id)
    deletions.push(id)
  }

  if (table === 'groceryLists') {
    const weeks = new Map<string, Record_>()
    const idsOnDevice = new Map(local.map((row) => [recordId(row), row]))
    for (const [id, row] of [...byId.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      if (typeof row.weekStart !== 'string') continue
      const earlier = weeks.get(row.weekStart)
      if (!earlier?.id) {
        weeks.set(row.weekStart, row)
        continue
      }
      const merged = { ...mergeGroceryRecords(earlier, row, true), id: earlier.id }
      weeks.set(row.weekStart, merged)
      byId.set(earlier.id, merged)
      byId.delete(id)
      if (idsOnDevice.has(id)) deletions.push(id)
    }
    return {
      merged: [...byId.values()],
      writes: [...byId.values()].filter((row) => row !== idsOnDevice.get(recordId(row))),
      deletions,
    }
  }

  return { merged: [...byId.values()], writes, deletions }
}

export interface MergeInput {
  local: Record<string, Record_[]>
  localTombstones: Tombstone[]
  remote?: SyncSnapshot
}

export function mergeSnapshots({ local, localTombstones, remote }: MergeInput): MergeResult {
  const tombstones = new Map<string, Tombstone>()
  for (const stone of [...(remote?.tombstones ?? []), ...localTombstones]) {
    const existing = tombstones.get(stone.id)
    // The later deletion wins, so a record deleted, restored and deleted again
    // does not come back.
    if (!existing || stone.deletedAt > existing.deletedAt) tombstones.set(stone.id, stone)
  }

  const tables: Record<string, Record_[]> = {}
  const writes: Record<string, Record_[]> = {}
  const deletions: Record<string, string[]> = {}

  for (const table of SYNCED_TABLES) {
    const result = mergeTable(
      local[table] ?? [],
      remote?.tables?.[table] ?? [],
      tombstones,
      table,
    )
    tables[table] = result.merged
    if (result.writes.length) writes[table] = result.writes
    if (result.deletions.length) deletions[table] = result.deletions
  }

  return { tables, tombstones: [...tombstones.values()], deletions, writes }
}

/** What this device will upload, once it has merged what the other one sent. */
export function toSnapshot(result: MergeResult, writtenAt: string): SyncSnapshot {
  const tables: Record<string, Array<Record<string, unknown>>> = {}
  for (const [table, records] of Object.entries(result.tables)) {
    // The personal half of settings never leaves the phone it was set on.
    tables[table] =
      table === 'settings'
        ? records.map((record) => {
            const shared = { ...record }
            for (const field of DEVICE_ONLY_SETTINGS) delete shared[field]
            return shared
          })
        : records
  }
  return { version: SYNC_VERSION, tables, tombstones: result.tombstones, writtenAt }
}
