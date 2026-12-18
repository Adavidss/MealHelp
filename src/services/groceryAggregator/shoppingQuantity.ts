import type { GroceryItem, GroceryQuantity } from '@/models'
import { parseIngredient } from '@/services/ingredientParser'
import { combineQuantities, convert, dimensionOf, formatShoppingQuantity } from '@/services/unitConversion'

type ShopperQuantity = Pick<GroceryItem, 'quantities' | 'quantityOverride' | 'quantityReview'> &
  Partial<Pick<GroceryItem, 'checked' | 'haveIt'>>
type MeasuredQuantity = GroceryQuantity & { amount: number }

function isMeasured(quantity: GroceryQuantity): quantity is MeasuredQuantity {
  return !quantity.freeform && quantity.amount !== undefined &&
    Number.isFinite(quantity.amount) && quantity.amount > 0
}

/**
 * Subtract known coverage in the same units of measure. Null means the
 * amounts need a shopper's judgment, such as a switch from count to weight.
 */
export function remainingGroceryQuantities(
  needed: GroceryQuantity[],
  covered: GroceryQuantity[],
): GroceryQuantity[] | null {
  const wanted = combineQuantities(needed.filter(isMeasured)).filter(isMeasured)
  const owned = combineQuantities(covered.filter(isMeasured)).filter(isMeasured)
  const wantedDimensions = new Set(wanted.map((quantity) => dimensionOf(quantity.unit)))
  // A canceled meal can remove an entire unit from the plan. Keep coverage
  // for dimensions that still match, and leave new dimensions untouched.
  if (!owned.some((quantity) => wantedDimensions.has(dimensionOf(quantity.unit)))) return null

  const measured = wanted.flatMap((quantity) => {
    const old = owned.find((entry) => dimensionOf(entry.unit) === dimensionOf(quantity.unit))
    if (!old) return [quantity]
    const coveredAmount = convert(old.amount, old.unit, quantity.unit) ?? 0
    // Counted purchases round up in the list, so 1.5 onions checked covers two.
    const amount = quantity.unit
      ? Math.round((quantity.amount - coveredAmount) * 1000) / 1000
      : Math.ceil(quantity.amount) - Math.ceil(coveredAmount)
    return amount > 0 ? [{ ...quantity, amount }] : []
  })

  // Retain new descriptions for the shopper to assess alongside the measured
  // remainder. Only an unchanged description can carry over as covered.
  const ownedDescriptions = new Set(covered.filter((quantity) => !isMeasured(quantity)).map(formatShoppingQuantity))
  const descriptions = needed.filter((quantity) => !isMeasured(quantity) &&
    !ownedDescriptions.has(formatShoppingQuantity(quantity)))
  return [...measured, ...descriptions]
}

export function groceryQuantities(item: ShopperQuantity): GroceryQuantity[] {
  if (item.quantityOverride) return item.quantityOverride
  if (!item.quantityReview || item.checked || item.haveIt) return item.quantities
  return remainingGroceryQuantities(item.quantities, item.quantityReview.covered) ?? item.quantities
}

export function shoppingQuantityLabel(item: ShopperQuantity): string {
  return groceryQuantities(item).map(formatShoppingQuantity).filter(Boolean).join(' + ')
}

export function isArchivedGroceryItem(item: Pick<GroceryItem, 'archived' | 'checked' | 'haveIt'>): boolean {
  return Boolean(item.archived && (item.checked || item.haveIt))
}

/** Measured amounts feed the estimate. Package descriptions stay as written. */
export function parseShoppingQuantity(text: string): GroceryQuantity[] {
  const value = text.trim()
  if (!value) return []
  const name = 'ingredient'
  const parsed = parseIngredient(`${value} ${name}`)
  if (
    parsed.ingredientName === name &&
    parsed.quantity != null &&
    Number.isFinite(parsed.quantity) &&
    parsed.quantityMax == null
  ) {
    return [{ amount: parsed.quantity, ...(parsed.unit ? { unit: parsed.unit } : {}) }]
  }
  return [{ freeform: value }]
}
