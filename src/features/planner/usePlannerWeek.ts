import { useMemo } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '@/db/database'
import { getPlanByWeek } from '@/db/plans'
import type { CookEvent, MealPlan, PlannedMeal, Recipe } from '@/models'
import { weekDates } from '@/utils/date'

export interface PlannerWeek {
  weekStart: string
  dates: string[]
  /** Undefined until something is actually planned into this week. */
  plan?: MealPlan
  meals: PlannedMeal[]
  mealsByDate: Map<string, PlannedMeal[]>
  recipesById: Map<string, Recipe>
  leftovers: CookEvent[]
  loading: boolean
}

const EMPTY_MEALS: PlannedMeal[] = []

/**
 * Everything the planner screens need for one week, read live from IndexedDB so
 * a change made in a dialog shows up on the grid behind it without any manual
 * refetching.
 *
 * Strictly read-only. Dexie refuses writes inside a live query, and creating
 * the week's plan row here used to throw a ReadOnlyError the moment anyone
 * opened a week that had never been planned — which took the whole app down
 * with it. An empty week is simply a week with no plan yet; the row is created
 * by whichever action first puts a meal in it.
 */
export function usePlannerWeek(weekStart: string): PlannerWeek {
  const dates = useMemo(() => weekDates(weekStart), [weekStart])

  const observed = useLiveQuery(() => db.transaction('r', db.mealPlans, db.plannedMeals, async () => {
    const plan = await getPlanByWeek(weekStart)
    const meals = plan ? await db.plannedMeals.where('planId').equals(plan.id).toArray() : EMPTY_MEALS
    return { weekStart, plan, meals }
  }), [weekStart])
  const current = observed?.weekStart === weekStart ? observed : undefined
  const meals = current?.meals ?? EMPTY_MEALS

  const recipes = useLiveQuery(() => db.recipes.toArray(), [], [] as Recipe[])

  const leftovers = useLiveQuery(
    async () => {
      const events = await db.cookEvents.toArray()
      return events
        .filter((event) => event.remainingServings > 0)
        .sort((a, b) => b.date.localeCompare(a.date))
    },
    [],
    [] as CookEvent[],
  )

  const mealsByDate = useMemo(() => {
    const map = new Map<string, PlannedMeal[]>()
    for (const date of dates) map.set(date, [])
    for (const meal of meals ?? []) {
      const bucket = map.get(meal.date)
      if (bucket) bucket.push(meal)
      else map.set(meal.date, [meal])
    }
    for (const bucket of map.values()) {
      bucket.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    }
    return map
  }, [meals, dates])

  const recipesById = useMemo(
    () => new Map((recipes ?? []).map((recipe) => [recipe.id, recipe])),
    [recipes],
  )

  return {
    weekStart,
    dates,
    plan: current?.plan,
    meals,
    mealsByDate,
    recipesById,
    leftovers: leftovers ?? [],
    loading: !current,
  }
}
