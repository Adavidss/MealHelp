import { db, loadSettings } from './database'
import { GROCERY_CATEGORIES } from '@/models'
import type {
  GroceryCategory,
  GroceryExtra,
  GroceryItem,
  GroceryList,
  GroceryQuantity,
  PlannedMeal,
  Recipe,
} from '@/models'
import {
  aggregateGroceries,
  mergeGroceryLists,
  sortGroceryItems,
  type GroceryEntry,
} from '@/services/groceryAggregator'
import {
  categorizeIngredient,
  normalizeIngredientKey,
  parseIngredient,
} from '@/services/ingredientParser'
import { isArchivedGroceryItem, parseShoppingQuantity, shoppingQuantityLabel } from '@/services/groceryAggregator/shoppingQuantity'
import { formatQuantityRange } from '@/services/unitConversion'
import { newId, nowISO } from '@/utils/id'

export async function getGroceryList(
  weekStart: string,
): Promise<GroceryList | undefined> {
  return db.groceryLists.where('weekStart').equals(weekStart).first()
}

export async function getOrCreateGroceryList(weekStart: string): Promise<GroceryList> {
  const existing = await getGroceryList(weekStart)
  if (existing) return existing
  const now = nowISO()
  const list: GroceryList = {
    id: newId('gl'),
    weekStart,
    items: [],
    createdAt: now,
    updatedAt: now,
  }
  await db.groceryLists.put(list)
  return list
}

/**
 * The cooking sessions on the plan, as aggregator entries.
 *
 * Leftover slots are filtered out here rather than in the aggregator, so the
 * rule that leftovers are never shopped for twice lives next to the planner
 * data it depends on.
 */
async function entriesFromMeals(meals: PlannedMeal[]): Promise<GroceryEntry[]> {
  const cookingMeals = meals.filter(
    (meal) => meal.kind === 'recipe' && Boolean(meal.recipeId),
  )
  const recipes = await db.recipes.bulkGet(
    cookingMeals.map((meal) => meal.recipeId as string),
  )
  const entries: GroceryEntry[] = []
  cookingMeals.forEach((meal, index) => {
    const recipe = recipes[index]
    if (!recipe) return
    entries.push({ recipe, servings: meal.servings, date: meal.date })
  })
  return entries
}

/**
 * What the week's standing meals need from the shop.
 *
 * A breakfast you always have is planned every day, but you do not buy seven
 * boxes of cereal for seven breakfasts — so a routine's shopping lines are
 * added once for the week, however many days it appears on. They are ordinary
 * hand-added items from then on, and can be ticked or removed like any other.
 */
async function routineItems(meals: PlannedMeal[]): Promise<GroceryItem[]> {
  const settings = await loadSettings()
  const usedSlotIds = new Set(meals.map((meal) => meal.slotId).filter(Boolean))
  const items: GroceryItem[] = []

  for (const slot of settings.mealSlots) {
    if (slot.fill !== 'routine' || !usedSlotIds.has(slot.id)) continue
    for (const line of slot.routine?.groceryLines ?? []) {
      const parsed = parseIngredient(line)
      const name = parsed.ingredientName || line
      items.push({
        id: newId('gi'),
        key: normalizeIngredientKey(name),
        name: capitalize(name),
        quantities: parsed.quantity != null ? [{ amount: parsed.quantity, unit: parsed.unit }] : [],
        category: categorizeIngredient(name) as GroceryCategory,
        checked: false,
        manual: true,
        sources: [{ recipeTitle: slot.routine?.name || slot.label, originalText: line }],
      })
    }
  }
  return items
}

/** The recipes added by hand, as aggregator entries. A deleted recipe simply drops out. */
async function entriesFromExtras(extras: GroceryExtra[] = []): Promise<GroceryEntry[]> {
  if (!extras.length) return []
  const recipes = await db.recipes.bulkGet(extras.map((extra) => extra.recipeId))
  const entries: GroceryEntry[] = []
  extras.forEach((extra, index) => {
    const recipe = recipes[index]
    if (!recipe) return
    entries.push({
      recipe,
      servings: extra.servings,
      excludeIngredientIds: extra.excludedIngredientIds?.length
        ? new Set(extra.excludedIngredientIds)
        : undefined,
    })
  })
  return entries
}

// Rebuilds and taps share the grocery-list write lock. A rebuild must merge
// against the latest checked state and keep items added while shopping.
function groceryBuild<T>(build: () => Promise<T>): Promise<T> {
  return db.transaction('rw', [
    db.groceryLists, db.recipes, db.pantryItems, db.settings, db.mealPlans, db.plannedMeals,
  ], build)
}

/**
 * Builds the week's list from the meals that actually involve cooking, plus
 * any recipes added to the week's shopping by hand.
 */
export async function generateGroceryList(
  weekStart: string,
  meals: PlannedMeal[],
  options: { planId?: string; keepChecked?: boolean; extras?: GroceryExtra[] } = {},
): Promise<GroceryList> {
  return groceryBuild(async () => {
    const existing = await getGroceryList(weekStart)
    const extras = options.extras ?? existing?.extras ?? []

    const entries = [...(await entriesFromMeals(meals)), ...(await entriesFromExtras(extras))]
    const pantry = await db.pantryItems.toArray()

    const generated = aggregateGroceries({
      entries,
      pantry,
      routineItems: await routineItems(meals),
    })
    const now = nextStamp(existing?.updatedAt)
    const items =
      existing && options.keepChecked !== false
        ? mergeGroceryLists(existing.items, generated, now)
        : generated

    const list: GroceryList = {
      id: existing?.id ?? newId('gl'),
      planId: options.planId ?? existing?.planId,
      weekStart,
      items,
      removedPurchases: existing?.removedPurchases,
      extras: extras.length ? extras : undefined,
      categoryOrder: existing?.categoryOrder,
      generatedAt: now,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    await db.groceryLists.put(list)
    return list
  })
}

/** The week's planned meals, for rebuilding the list without the caller having them to hand. */
async function mealsForWeek(weekStart: string): Promise<{ planId?: string; meals: PlannedMeal[] }> {
  const plan = await db.mealPlans.where('weekStart').equals(weekStart).first()
  if (!plan) return { meals: [] }
  const meals = await db.plannedMeals.where('planId').equals(plan.id).toArray()
  return { planId: plan.id, meals }
}

export async function rebuildGroceryList(weekStart: string): Promise<GroceryList | undefined> {
  return groceryBuild(async () => {
    const { planId, meals } = await mealsForWeek(weekStart)
    const list = await getGroceryList(weekStart)
    if (!planId && !list?.planId && !list?.extras?.length) return undefined
    return generateGroceryList(weekStart, meals, { planId })
  })
}

export interface AddRecipeOptions {
  servings?: number
  excludedIngredientIds?: string[]
}

/**
 * Puts a recipe's ingredients on the week's list — the "I want to make this
 * too" case, with nothing planned. Adding the same recipe again replaces its
 * earlier entry rather than doubling it, and the whole list is rebuilt so its
 * quantities merge with what the plan already needs. Ticks survive, as always.
 */
export async function addRecipeToGroceryList(
  weekStart: string,
  recipe: Recipe,
  options: AddRecipeOptions = {},
): Promise<GroceryList> {
  return groceryBuild(async () => {
    const existing = await getGroceryList(weekStart)
    const extra: GroceryExtra = {
      recipeId: recipe.id,
      recipeTitle: recipe.title,
      servings: options.servings,
      excludedIngredientIds: options.excludedIngredientIds?.length
        ? options.excludedIngredientIds
        : undefined,
      addedAt: nowISO(),
    }
    const extras = [
      ...(existing?.extras ?? []).filter((entry) => entry.recipeId !== recipe.id),
      extra,
    ]
    const { planId, meals } = await mealsForWeek(weekStart)
    return generateGroceryList(weekStart, meals, { planId, extras })
  })
}

/** Takes a hand-added recipe off the week's shopping and rebuilds the list without it. */
export async function removeRecipeFromGroceryList(
  weekStart: string,
  recipeId: string,
): Promise<GroceryList | undefined> {
  return groceryBuild(async () => {
    const existing = await getGroceryList(weekStart)
    if (!existing?.extras?.some((entry) => entry.recipeId === recipeId)) return existing
    const extras = existing.extras.filter((entry) => entry.recipeId !== recipeId)
    const { planId, meals } = await mealsForWeek(weekStart)
    return generateGroceryList(weekStart, meals, { planId, extras })
  })
}

function nextStamp(previous?: string): string {
  return new Date(Math.max(Date.now(), Date.parse(previous ?? '') + 1 || 0)).toISOString()
}

/** A line the shopper just changed, stamped so a sync can tell whose is newer. */
function touched(item: GroceryItem): GroceryItem {
  return { ...item, updatedAt: nextStamp(item.updatedAt) }
}

async function mutate(
  weekStart: string,
  change: (items: GroceryItem[]) => GroceryItem[],
  listId?: string,
): Promise<void> {
  await db.transaction('rw', db.groceryLists, async () => {
    const list = listId ? await getGroceryList(weekStart) : await getOrCreateGroceryList(weekStart)
    if (!list || (listId && list.id !== listId)) return
    const items = change(list.items)
    if (items === list.items) return
    const stamp = nextStamp(list.updatedAt)
    const before = new Set(list.items.map((item) => item.id))
    const remaining = new Set(items.map((item) => item.id))
    const removed = new Map(Object.entries(list.removedPurchases ?? {}))
    for (const item of list.items) {
      if (!remaining.has(item.id)) removed.set(item.key, stamp)
    }
    const next: GroceryList = {
      ...list,
      items: items.map((item) => {
        if (before.has(item.id)) return item
        if (item.manual || item.manualPurchase) return { ...item, purchaseAddedAt: stamp }
        return removed.has(item.key) ? { ...item, updatedAt: stamp } : item
      }),
      removedPurchases: removed.size ? Object.fromEntries(removed) : undefined,
      updatedAt: stamp,
    }
    await db.groceryLists.put(next)
  })
}

type GroceryStatus = Pick<GroceryItem, 'checked' | 'haveIt' | 'quantityReview' | 'archived'>

export interface GroceryStatusChange {
  previous: GroceryStatus
  applied: Pick<GroceryItem, 'id' | 'updatedAt' | 'checked' | 'haveIt' | 'archived'>
}

function groceryStatusChange(previous: GroceryItem, applied: GroceryItem): GroceryStatusChange {
  return {
    previous: {
      checked: previous.checked,
      haveIt: previous.haveIt,
      archived: previous.archived,
      quantityReview: previous.quantityReview,
    },
    applied: {
      id: applied.id,
      updatedAt: applied.updatedAt,
      checked: applied.checked,
      haveIt: applied.haveIt,
      archived: applied.archived,
    },
  }
}

export function matchesGroceryStatus(item: GroceryItem, change: GroceryStatusChange): boolean {
  return item.id === change.applied.id && item.updatedAt === change.applied.updatedAt &&
    item.checked === change.applied.checked && item.haveIt === change.applied.haveIt &&
    item.archived === change.applied.archived
}

async function changeGroceryStatus(
  weekStart: string,
  itemId: string,
  update: (item: GroceryItem) => GroceryStatus,
): Promise<GroceryStatusChange | undefined> {
  let change: GroceryStatusChange | undefined
  await mutate(weekStart, (items) => {
    const current = items.find((item) => item.id === itemId)
    if (!current) return items
    const status = update(current)
    if (status.checked === current.checked && status.haveIt === current.haveIt &&
      status.archived === current.archived && status.quantityReview === current.quantityReview) return items
    const applied = applyGroceryStatus(current, status)
    change = groceryStatusChange(current, applied)
    return items.map((item) => item.id === itemId ? applied : item)
  })
  return change
}

export function toggleGroceryItem(
  weekStart: string,
  itemId: string,
  checked?: boolean,
): Promise<GroceryStatusChange | undefined> {
  return changeGroceryStatus(weekStart, itemId, (item) => {
    const wasDone = Boolean(item.checked || item.haveIt)
    const next = checked ?? !wasDone
    if (next === wasDone) return item
    return { checked: next, haveIt: item.haveIt ? false : item.haveIt }
  })
}

function applyGroceryStatus(item: GroceryItem, status: GroceryStatus): GroceryItem {
  return touched({
    ...item,
    checked: status.checked,
    haveIt: status.haveIt,
    archived: status.archived,
    quantityReview: status.quantityReview,
  })
}

export async function restoreGroceryStatuses(
  weekStart: string,
  changes: GroceryStatusChange[],
  listId?: string,
): Promise<number> {
  let restored = 0
  const byId = new Map(changes.map((change) => [change.applied.id, change]))
  await mutate(weekStart, (items) => {
    const next = items.map((item) => {
      const change = byId.get(item.id)
      if (!change || !matchesGroceryStatus(item, change)) return item
      restored++
      return applyGroceryStatus(item, change.previous)
    })
    return restored ? next : items
  }, listId)
  return restored
}

export async function restoreGroceryStatus(
  weekStart: string,
  change: GroceryStatusChange,
  listId?: string,
): Promise<boolean> {
  return Boolean(await restoreGroceryStatuses(weekStart, [change], listId))
}

export function setPantryDecision(
  weekStart: string,
  itemId: string,
  haveIt: boolean,
): Promise<GroceryStatusChange | undefined> {
  return changeGroceryStatus(weekStart, itemId, (item) => ({ haveIt, checked: haveIt || item.checked }))
}

type AddPurchaseResult = 'added' | 'restored' | 'already-listed'

function manualItem(
  name: string,
  quantities: GroceryQuantity[],
  category: GroceryCategory,
  originalText: string,
): GroceryItem {
  return {
    id: newId('gi'),
    key: normalizeIngredientKey(name),
    name: capitalize(name),
    quantities,
    category,
    checked: false,
    manual: true,
    updatedAt: nowISO(),
    sources: [{ recipeTitle: 'Added by you', originalText }],
  }
}

/** Add to a working copy so multiple purchases can be committed together. */
function includePurchase(items: GroceryItem[], purchase: GroceryItem): AddPurchaseResult {
  const index = items.findIndex((item) => item.key === purchase.key)
  const existing = items[index]
  if (!existing) {
    items.push(purchase)
    return 'added'
  }

  const needsPantryCheck = existing.pantryStaple && existing.haveIt === undefined
  if (!existing.checked && !existing.haveIt && !needsPantryCheck) return 'already-listed'
  items[index] = applyGroceryStatus(existing, { checked: false, haveIt: false })
  return 'restored'
}

/** Adds anything at all — the list is the user's actual shopping list. */
export async function addManualGroceryItem(
  weekStart: string,
  text: string,
  category?: GroceryCategory,
): Promise<AddPurchaseResult | undefined> {
  const trimmed = text.trim()
  if (!trimmed) return

  const parsed = parseIngredient(trimmed, undefined, { keepShoppingName: true })
  const name = parsed.ingredientName || trimmed
  let quantities: GroceryQuantity[] = []
  if (parsed.quantity != null) {
    quantities = parsed.quantityMax == null
      ? [{ amount: parsed.quantity, unit: parsed.unit }]
      : [{ freeform: formatQuantityRange(parsed.quantity, parsed.quantityMax, parsed.unit) }]
  }
  const purchase = manualItem(name, quantities, category ?? categorizeIngredient(name), trimmed)
  let result: AddPurchaseResult = 'already-listed'
  await mutate(weekStart, (items) => {
    const next = [...items]
    result = includePurchase(next, purchase)
    return result === 'already-listed' ? items : sortGroceryItems(next)
  })
  return result
}

/** Shared quantities and aisle labels are already separate from the item name. */
export async function copyGroceryItems(
  weekStart: string,
  purchases: { name: string; quantity: string; category: string }[],
): Promise<void> {
  if (!purchases.length) return
  await mutate(weekStart, (items) => {
    const next = [...items]
    let changed = false
    for (const purchase of purchases) {
      const name = purchase.name.trim()
      if (!name) continue
      const aisle = GROCERY_CATEGORIES.find((category) => category === purchase.category)
      const quantity = purchase.quantity.split(' + ').flatMap(parseShoppingQuantity)
      const item = manualItem(name, quantity, aisle ?? categorizeIngredient(name), `${purchase.quantity} ${name}`.trim())
      if (includePurchase(next, item) !== 'already-listed') changed = true
    }
    return changed ? sortGroceryItems(next) : items
  })
}

export async function removeGroceryItem(
  weekStart: string,
  itemId: string,
): Promise<GroceryItem | undefined> {
  let removed: GroceryItem | undefined
  await mutate(weekStart, (items) => {
    removed = items.find((item) => item.id === itemId)
    return removed ? items.filter((item) => item.id !== itemId) : items
  })
  return removed
}

export async function restoreGroceryItems(weekStart: string, previous: GroceryItem[]): Promise<void> {
  await mutate(weekStart, (items) => {
    const existingIds = new Set(items.map((item) => item.id))
    const existingKeys = new Set(items.map((item) => item.key))
    const missing = previous.filter((item) => !existingIds.has(item.id) && !existingKeys.has(item.key))
    return missing.length ? sortGroceryItems([...items, ...missing.map(touched)]) : items
  })
}

export interface GroceryItemDetailsPatch {
  category?: GroceryCategory
  quantityOverride?: GroceryQuantity[] | null
}

export async function setGroceryItemDetails(
  weekStart: string,
  itemId: string,
  patch: GroceryItemDetailsPatch,
): Promise<void> {
  await mutate(weekStart, (items) =>
    sortGroceryItems(items.map((item) => {
      if (item.id !== itemId) return item
      const stamp = nowISO()
      const changedAmount = patch.quantityOverride !== undefined
      return {
        ...item,
        category: patch.category ?? item.category,
        aisleOverride: patch.category ?? item.aisleOverride,
        aisleUpdatedAt: patch.category
          ? stamp
          : item.aisleUpdatedAt ?? item.detailsUpdatedAt ?? item.updatedAt ?? '',
        quantityOverride: changedAmount ? patch.quantityOverride : item.quantityOverride,
        quantityUpdatedAt: changedAmount
          ? stamp
          : item.quantityUpdatedAt ?? item.detailsUpdatedAt ?? '',
        detailsUpdatedAt: stamp,
      }
    })),
  )
}

export async function clearCheckedItems(weekStart: string): Promise<GroceryStatusChange[]> {
  const cleared: GroceryStatusChange[] = []
  await mutate(weekStart, (items) => {
    const next = items.map((item) => {
      if ((!item.checked && !item.haveIt) || isArchivedGroceryItem(item)) return item
      const applied = touched({ ...item, archived: true })
      cleared.push(groceryStatusChange(item, applied))
      return applied
    })
    return cleared.length ? next : items
  })
  return cleared
}

export async function uncheckAll(weekStart: string): Promise<void> {
  await mutate(weekStart, (items) =>
    items.map((item) => applyGroceryStatus(item, { checked: false })),
  )
}

export async function setGroceryCategoryOrder(
  weekStart: string,
  order: string[],
): Promise<void> {
  await db.transaction('rw', db.groceryLists, async () => {
    const list = await getOrCreateGroceryList(weekStart)
    await db.groceryLists.put({
      ...list,
      categoryOrder: order,
      items: sortGroceryItems(list.items, order),
      updatedAt: nextStamp(list.updatedAt),
    })
  })
}

/** Plain-text list, for sharing into a message or a notes app. */
export function groceryListToText(list: GroceryList): string {
  const byCategory = new Map<string, GroceryItem[]>()
  for (const item of sortGroceryItems(list.items, list.categoryOrder)) {
    if (item.checked || item.haveIt) continue
    const bucket = byCategory.get(item.category) ?? []
    bucket.push(item)
    byCategory.set(item.category, bucket)
  }

  const lines: string[] = []
  for (const [category, items] of byCategory) {
    lines.push(category)
    for (const item of items) {
      const quantity = shoppingQuantityLabel(item)
      lines.push(`  - ${quantity ? `${quantity} ` : ''}${item.name}`)
    }
    lines.push('')
  }
  return lines.join('\n').trim()
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
