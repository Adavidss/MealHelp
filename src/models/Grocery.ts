import type { GroceryCategory } from './common'

/**
 * A quantity that survived parsing. Amounts only ever combine with amounts in a
 * compatible unit — "1 bunch" and "20 g" stay as two entries rather than
 * becoming one invented number.
 */
export interface GroceryQuantity {
  amount?: number
  unit?: string
  /** Set when the source line had no parseable number at all ("a pinch"). */
  freeform?: string
}

export interface GrocerySource {
  recipeId?: string
  recipeTitle: string
  originalText: string
  /** Date the meal is planned for, so the list can explain "for Wednesday". */
  date?: string
}

export interface GroceryQuantityReview {
  /** The amounts covered when the item was last checked. */
  covered: GroceryQuantity[]
  fromPantry?: boolean
  wasArchived?: boolean
}

export interface GroceryItem {
  id: string
  /** Normalized identity used for merging: "yellow onion". */
  key: string
  /** What the list shows: "Yellow onions". */
  name: string

  quantities: GroceryQuantity[]
  /** Shopping amount chosen on the list. Null follows the calculated amount. */
  quantityOverride?: GroceryQuantity[] | null

  category: GroceryCategory
  aisleOverride?: GroceryCategory
  aisleUpdatedAt?: string
  quantityUpdatedAt?: string
  /** Shared detail timestamp retained for clients that predate field-level edits. */
  detailsUpdatedAt?: string

  checked: boolean
  /** A completed purchase hidden with Clear checked items. */
  archived?: boolean
  /** Earlier coverage retained when a plan change reopens this item. */
  quantityReview?: GroceryQuantityReview

  /** Added by hand rather than derived from a recipe. */
  manual?: boolean
  /** When this hand-added purchase joined the list. */
  purchaseAddedAt?: string
  /** The hand-added purchase behind a line that also appears in the plan. */
  manualPurchase?: Pick<GroceryItem, 'name' | 'quantities' | 'category' | 'sources'>

  /**
   * Matches a pantry staple. These are moved to a "Check pantry" section
   * instead of being silently dropped from the list.
   */
  pantryStaple?: boolean
  /** User confirmed they already have it. */
  haveIt?: boolean

  optional?: boolean

  sources: GrocerySource[]

  note?: string

  /**
   * When this line was last touched — ticked, unticked, said to be in the
   * cupboard already. Two people shopping from one list are editing different
   * lines of the same record at the same time, and without a stamp per line
   * the whole list is one edit and one of them loses their ticks.
   *
   * Optional because lists written before this existed have none; those fall
   * back to the list's own `updatedAt`, which is what they effectively meant.
   */
  updatedAt?: string
}

/**
 * A recipe shopped for on its own, outside the week's plan — "I want to make
 * this too". Kept on the list rather than flattened into items so that
 * rebuilding the list from the plan keeps it, and so its quantities merge
 * with the plan's ("1 onion + 2 onions") instead of sitting beside them.
 */
export interface GroceryExtra {
  recipeId: string
  /** The title as it was when added, in case the recipe is later deleted. */
  recipeTitle: string
  /** Servings to shop for; scales the recipe when it differs from its own. */
  servings?: number
  /** Ingredients left off on purpose — already in the cupboard. */
  excludedIngredientIds?: string[]
  addedAt: string
}

export interface GroceryList {
  id: string
  planId?: string
  weekStart: string
  items: GroceryItem[]
  /** Latest explicit removal by ingredient key, used to reconcile offline purchases. */
  removedPurchases?: Record<string, string>
  /** Recipes added to this week's shopping by hand, beyond the plan. */
  extras?: GroceryExtra[]
  /** Custom store order; falls back to the default category order. */
  categoryOrder?: string[]
  generatedAt?: string
  createdAt: string
  updatedAt: string
}

export interface PantryItem {
  id: string
  name: string
  /** Same normalization the grocery aggregator uses, so matching is exact. */
  key: string
  category: GroceryCategory
  /** "I always have this" — the reason it gets pulled out of the main list. */
  alwaysHave: boolean
  note?: string
  createdAt: string
  updatedAt: string
}

export interface Collection {
  id: string
  name: string
  description?: string
  emoji?: string
  recipeIds: string[]
  createdAt: string
  updatedAt: string
}

/**
 * A price the shopper corrected, kept by ingredient so it applies to every
 * list from then on. Typical prices are a starting point; this is what things
 * cost where they actually shop.
 */
export interface PriceBookEntry {
  /** Normalised ingredient key, as used by the grocery aggregator. */
  key: string
  price: number
  /** The unit that price buys — "lb", "each", "fl oz". */
  unit: string
  updatedAt: string
}
