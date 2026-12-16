import type { GroceryItem, GroceryQuantity } from '@/models'
import { parseIngredient } from '@/services/ingredientParser'
import { formatShoppingQuantity } from '@/services/unitConversion'

type ShopperQuantity = Pick<GroceryItem, 'quantities' | 'quantityOverride'>

export function groceryQuantities(item: ShopperQuantity): GroceryQuantity[] {
  return item.quantityOverride ?? item.quantities
}

export function shoppingQuantityLabel(item: ShopperQuantity): string {
  return groceryQuantities(item).map(formatShoppingQuantity).filter(Boolean).join(' + ')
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
