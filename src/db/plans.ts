import { db } from './database'
import { recordDeletion, recordDeletions } from './deletions'
import { slotForMeal, slotsForDate } from '@/models'
import type { MealPlan, MealSlotConfig, MealType, PlannedMeal, PlannedMealKind } from '@/models'
import { newId, nowISO } from '@/utils/id'
import { addDays, daysBetween } from '@/utils/date'

export async function getPlanByWeek(weekStart: string): Promise<MealPlan | undefined> {
  return db.mealPlans.where('weekStart').equals(weekStart).first()
}

/** Creates the week's row when the first meal is saved. */
export async function getOrCreatePlan(weekStart: string): Promise<MealPlan> {
  return db.transaction('rw', db.mealPlans, async () => {
    const existing = await getPlanByWeek(weekStart)
    if (existing) return existing
    const now = nowISO()
    const plan: MealPlan = { id: newId('plan'), weekStart, createdAt: now, updatedAt: now }
    await db.mealPlans.put(plan)
    return plan
  })
}

export async function listPlans(): Promise<MealPlan[]> {
  const plans = await db.mealPlans.toArray()
  return plans.sort((a, b) => b.weekStart.localeCompare(a.weekStart))
}

export async function listPlannedMeals(planId: string): Promise<PlannedMeal[]> {
  const meals = await db.plannedMeals.where('planId').equals(planId).toArray()
  return meals.sort(
    (a, b) => a.date.localeCompare(b.date) || (a.order ?? 0) - (b.order ?? 0),
  )
}

export async function listPlannedMealsForDates(
  dates: string[],
): Promise<PlannedMeal[]> {
  if (!dates.length) return []
  return db.plannedMeals.where('date').anyOf(dates).toArray()
}

export interface PlannedMealInput {
  planId: string
  date: string
  mealType: MealType
  slotId?: string
  kind: PlannedMealKind
  recipeId?: string
  customName?: string
  servings?: number
  notes?: string
  sourceCookEventId?: string
  sourcePlannedMealId?: string
  isLeftover?: boolean
  locked?: boolean
  reasons?: string[]
}

export async function addPlannedMeal(input: PlannedMealInput): Promise<PlannedMeal> {
  return db.transaction('rw', db.plannedMeals, db.mealPlans, async () => {
    const now = nowISO()
    const meal: PlannedMeal = {
      id: newId('pm'),
      ...input,
      isLeftover: input.isLeftover ?? input.kind === 'leftover',
      createdAt: now,
      updatedAt: now,
    }
    await db.plannedMeals.put(meal)
    await touchPlan(input.planId)
    return meal
  })
}

export async function updatePlannedMeal(
  id: string,
  patch: Partial<PlannedMeal>,
): Promise<void> {
  await db.transaction('rw', db.plannedMeals, db.mealPlans, async () => {
    const existing = await db.plannedMeals.get(id)
    if (!existing) return
    await db.plannedMeals.put({ ...existing, ...patch, id, updatedAt: nowISO() })
    await touchPlan(existing.planId)
  })
}

export async function deletePlannedMeal(id: string): Promise<void> {
  await db.transaction('rw', db.plannedMeals, db.mealPlans, db.deletions, async () => {
    const existing = await db.plannedMeals.get(id)
    if (!existing) return
    await db.plannedMeals.delete(id)
    await recordDeletion('plannedMeals', id)
    const dependents = await db.plannedMeals.where('planId').equals(existing.planId)
      .filter((meal) => meal.sourcePlannedMealId === id).toArray()
    const updatedAt = nowISO()
    await db.plannedMeals.bulkPut(dependents.map((meal) => ({
      ...meal, sourcePlannedMealId: undefined, updatedAt,
    })))
    await touchPlan(existing.planId)
  })
}

export async function movePlannedMeal(
  id: string,
  date: string,
  mealType?: MealType,
  slotId?: string,
): Promise<void> {
  // Dropping a meal on a day drops it into that day's slot, so dragging
  // Tuesday's dinner onto Saturday's lunch makes it a lunch.
  await updatePlannedMeal(id, {
    date,
    ...(mealType ? { mealType } : {}),
    ...(slotId ? { slotId } : {}),
  })
}

export async function duplicatePlannedMeal(id: string): Promise<void> {
  await db.transaction('rw', db.plannedMeals, db.mealPlans, async () => {
    const existing = await db.plannedMeals.get(id)
    if (!existing) return
    const now = nowISO()
    await db.plannedMeals.put({
      ...existing,
      id: newId('pm'),
      locked: false,
      createdAt: now,
      updatedAt: now,
    })
    await touchPlan(existing.planId)
  })
}

function sameSlot(left: PlannedMealInput, right: PlannedMealInput, slots?: MealSlotConfig[]): boolean {
  if (left.date !== right.date) return false
  const today = slots ? slotsForDate(slots, left.date) : []
  const leftId = left.slotId ?? slotForMeal(today, left)?.id
  const rightId = right.slotId ?? slotForMeal(today, right)?.id
  return leftId && rightId ? leftId === rightId : left.mealType === right.mealType
}

/** A pinned leftover also protects the meal it draws from. */
export function protectedPlanMeals(meals: PlannedMeal[]): PlannedMeal[] {
  const sources = new Set(meals.filter((meal) => meal.locked).map((meal) => meal.sourcePlannedMealId))
  return meals.filter((meal) => meal.locked || sources.has(meal.id))
}

/** Commits the chosen days and slots while keeping pinned meals and their sources. */
export async function replacePlanMeals(
  planId: string,
  meals: PlannedMealInput[],
  options: { mealType?: MealType; slotIds?: string[]; dates?: string[]; slots?: MealSlotConfig[]; legacyMealTypes?: MealType[] } = {},
): Promise<void> {
  await db.transaction('rw', db.plannedMeals, db.mealPlans, db.deletions, async () => {
    const existing = await listPlannedMeals(planId)
    const protectedMeals = protectedPlanMeals(existing)
    const doomed = existing.filter((meal) => {
      if (protectedMeals.includes(meal)) return false
      if (options.mealType && meal.mealType !== options.mealType) return false
      const slotId = meal.slotId ?? (options.slots && slotForMeal(slotsForDate(options.slots, meal.date), meal)?.id)
      if (options.slotIds && slotId && !options.slotIds.includes(slotId)) return false
      if (!slotId && options.legacyMealTypes && !options.legacyMealTypes.includes(meal.mealType)) return false
      return !options.dates || options.dates.includes(meal.date)
    })
    const doomedIds = new Set(doomed.map((meal) => meal.id))
    const additions = meals.filter((meal) => !protectedMeals.some((locked) => sameSlot(meal, locked, options.slots)))
    const now = nowISO()

    await db.plannedMeals.bulkDelete([...doomedIds])
    await recordDeletions('plannedMeals', [...doomedIds])
    await db.plannedMeals.bulkPut(existing.filter((meal) =>
      !doomedIds.has(meal.id) && meal.sourcePlannedMealId && doomedIds.has(meal.sourcePlannedMealId),
    ).map((meal) => ({ ...meal, sourcePlannedMealId: undefined, updatedAt: now })))
    await db.plannedMeals.bulkPut(additions.map((meal) => ({
      id: newId('pm'),
      ...meal,
      isLeftover: meal.isLeftover ?? meal.kind === 'leftover',
      createdAt: now,
      updatedAt: now,
    })))
    const plan = await db.mealPlans.get(planId)
    if (plan) await db.mealPlans.put({ ...plan, acceptedAt: now, updatedAt: now })
  })
}

/** Copies into empty slots, keeping one-time fridge leftovers out of future weeks. */
export async function copyWeek(fromWeekStart: string, toWeekStart: string, slots?: MealSlotConfig[]): Promise<number> {
  if (fromWeekStart === toWeekStart) return 0
  return db.transaction('rw', db.mealPlans, db.plannedMeals, async () => {
    const source = await getPlanByWeek(fromWeekStart)
    if (!source) return 0
    const meals = await listPlannedMeals(source.id)
    if (!meals.length) return 0

    const target = await getOrCreatePlan(toWeekStart)
    const existing = await listPlannedMeals(target.id)
    const offset = daysBetween(fromWeekStart, toWeekStart)
    const now = nowISO()
    const links = new Map<string, string>()
    const candidates: PlannedMeal[] = []

    for (const meal of meals) {
      if (meal.kind === 'leftover' && meal.sourceCookEventId) continue
      const copy: PlannedMeal = {
        ...meal,
        id: newId('pm'),
        planId: target.id,
        date: addDays(meal.date, offset),
        locked: false,
        sourceCookEventId: undefined,
        createdAt: now,
        updatedAt: now,
      }
      const match = existing.find((entry) => sameSlot(copy, entry, slots))
      if (!match) candidates.push(copy)
      if (meal.kind === 'recipe' && (!match || (match.kind === 'recipe' &&
        match.recipeId === meal.recipeId && (match.servings ?? 0) >= (meal.servings ?? 0)))) {
        links.set(meal.id, match?.id ?? copy.id)
      }
    }

    const copies = candidates.flatMap((meal) => {
      if (meal.kind !== 'leftover') return [meal]
      if (!meal.sourcePlannedMealId) {
        const hasCook = [...existing, ...candidates].some((entry) =>
          entry.kind === 'recipe' && entry.recipeId === meal.recipeId && entry.date < meal.date)
        return hasCook ? [meal] : []
      }
      const sourceId = links.get(meal.sourcePlannedMealId)
      return sourceId ? [{ ...meal, sourcePlannedMealId: sourceId }] : []
    })

    if (copies.length) {
      await db.plannedMeals.bulkPut(copies)
      await touchPlan(target.id)
    }
    return copies.length
  })
}

async function touchPlan(planId: string): Promise<void> {
  const plan = await db.mealPlans.get(planId)
  if (plan) await db.mealPlans.put({ ...plan, updatedAt: nowISO() })
}
