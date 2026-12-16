import { liveQuery } from 'dexie'
import { afterEach, describe, expect, it } from 'vitest'
import { makeRecipe } from '@/test/factories'
import type { MealSlotConfig } from '@/models'
import { db } from './database'
import { recordPlanned } from './cookEvents'
import { addPlannedMeal, copyWeek, getOrCreatePlan, getPlanByWeek, listPlannedMeals, replacePlanMeals } from './plans'

afterEach(async () => {
  await db.mealPlans.clear()
  await db.plannedMeals.clear()
  await db.recipes.clear()
})

/** Resolves with the first value the live query emits, or its error. */
function firstValue<T>(querier: () => T | Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const subscription = liveQuery(querier).subscribe({
      next: (value) => {
        subscription.unsubscribe()
        resolve(value as T)
      },
      error: (error) => {
        subscription.unsubscribe()
        reject(error)
      },
    })
  })
}

describe('reading a week', () => {
  /**
   * The planner reads the week through a live query. Dexie forbids writes in
   * that context, so a read that quietly created the missing plan row threw a
   * ReadOnlyError and took the whole app down with it — a blank screen with no
   * navigation, every time someone opened a week they had not planned yet.
   */
  it('can be observed live for a week that has never been planned', async () => {
    await expect(firstValue(() => getPlanByWeek('2026-12-07'))).resolves.toBeUndefined()
  })

  it('does not create anything just by being looked at', async () => {
    await firstValue(() => getPlanByWeek('2026-12-07'))
    expect(await db.mealPlans.count()).toBe(0)
  })

  /**
   * The rule this pins down: anything a screen observes has to be read-only.
   * If a future change makes the planner observe `getOrCreatePlan` again, this
   * is the failure that explains why it cannot.
   */
  it('rejects a querier that writes, which is why the read path must not', async () => {
    await expect(firstValue(() => getOrCreatePlan('2026-12-21'))).rejects.toThrow(
      /Readwrite transaction in liveQuery/i,
    )
  })

  it('still observes a week that does exist', async () => {
    const plan = await getOrCreatePlan('2026-12-14')
    const observed = await firstValue(() => getPlanByWeek('2026-12-14'))
    expect(observed?.id).toBe(plan.id)
  })
})

describe('getOrCreatePlan', () => {
  it('creates the week the first time and reuses it after', async () => {
    const first = await getOrCreatePlan('2027-01-04')
    const second = await getOrCreatePlan('2027-01-04')
    expect(second.id).toBe(first.id)
    expect(await db.mealPlans.count()).toBe(1)
  })

  it('shares one plan across concurrent attempts to open the same week', async () => {
    const [first, second] = await Promise.all([getOrCreatePlan('2027-01-04'), getOrCreatePlan('2027-01-04')])
    expect(second.id).toBe(first.id)
    expect(await db.mealPlans.count()).toBe(1)
  })

  it('is what actually brings a week into existence, when a meal is added', async () => {
    expect(await getPlanByWeek('2027-01-11')).toBeUndefined()

    const plan = await getOrCreatePlan('2027-01-11')
    await addPlannedMeal({
      planId: plan.id,
      date: '2027-01-11',
      mealType: 'dinner',
      kind: 'custom',
      customName: 'Sandwiches',
    })

    expect(await getPlanByWeek('2027-01-11')).toBeDefined()
    expect(await listPlannedMeals(plan.id)).toHaveLength(1)
  })
})

describe('updating an existing week', () => {
  it('records concurrent planning activity without losing recipe content', async () => {
    const recipe = makeRecipe({ notes: 'Family recipe', timesPlanned: 4 })
    await db.recipes.put(recipe)
    await Promise.all([recordPlanned([recipe.id, recipe.id]), recordPlanned([recipe.id])])
    expect(await db.recipes.get(recipe.id)).toMatchObject({ notes: recipe.notes, timesPlanned: 6 })
  })

  it('keeps a locked cooking session under the same id when accepting a new plan', async () => {
    const plan = await getOrCreatePlan('2026-12-07')
    const locked = await addPlannedMeal({
      planId: plan.id, date: '2026-12-07', mealType: 'dinner', kind: 'recipe',
      recipeId: 'pinned-recipe', locked: true, notes: 'Double this',
    })
    await replacePlanMeals(plan.id, [{
      planId: plan.id, date: locked.date, mealType: 'dinner', kind: 'recipe', recipeId: 'replacement',
    }])
    expect(await listPlannedMeals(plan.id)).toEqual([locked])
  })

  it('matches an older dinner to its first slot while allowing another dinner slot', async () => {
    const plan = await getOrCreatePlan('2026-12-07')
    const legacy = await addPlannedMeal({
      planId: plan.id, date: plan.weekStart, mealType: 'dinner', kind: 'recipe', recipeId: 'older dinner', locked: true,
    })
    const slots: MealSlotConfig[] = [
      { id: 'early', label: 'Early dinner', type: 'dinner', fill: 'cook' },
      { id: 'late', label: 'Late dinner', type: 'dinner', fill: 'cook' },
    ]
    await replacePlanMeals(plan.id, slots.map((slot) => ({
      planId: plan.id, date: plan.weekStart, mealType: slot.type, slotId: slot.id, kind: 'recipe', recipeId: slot.id,
    })), { slots, slotIds: ['early', 'late'] })

    const meals = await listPlannedMeals(plan.id)
    expect(meals).toHaveLength(2)
    expect(meals.find((meal) => meal.id === legacy.id)).toEqual(legacy)
    expect(meals.find((meal) => meal.slotId === 'late')?.recipeId).toBe('late')
  })

  it('keeps the cooking session linked from a pinned leftover', async () => {
    const plan = await getOrCreatePlan('2026-12-07')
    const source = await addPlannedMeal({
      planId: plan.id, date: '2026-12-07', mealType: 'dinner', kind: 'recipe', recipeId: 'stew',
    })
    const leftover = await addPlannedMeal({
      planId: plan.id, date: '2026-12-08', mealType: 'lunch', kind: 'leftover',
      recipeId: 'stew', sourcePlannedMealId: source.id, locked: true,
    })
    await replacePlanMeals(plan.id, [{
      planId: plan.id, date: source.date, mealType: 'dinner', kind: 'recipe', recipeId: 'new recipe',
    }])
    expect(await listPlannedMeals(plan.id)).toEqual([source, leftover])
  })

  it('copies only empty slots, relinks leftovers, and leaves a repeated copy unchanged', async () => {
    const source = await getOrCreatePlan('2026-12-07')
    const target = await getOrCreatePlan('2026-12-14')
    const dinner = await addPlannedMeal({
      planId: source.id, date: '2026-12-07', mealType: 'dinner', kind: 'recipe', recipeId: 'soup',
    })
    await addPlannedMeal({
      planId: source.id, date: '2026-12-08', mealType: 'dinner', kind: 'leftover',
      recipeId: 'soup', sourcePlannedMealId: dinner.id,
    })
    await addPlannedMeal({
      planId: source.id, date: '2026-12-07', mealType: 'lunch', kind: 'custom', customName: 'Old lunch',
    })
    await addPlannedMeal({
      planId: target.id, date: '2026-12-14', mealType: 'lunch', kind: 'custom', customName: 'Already planned',
    })

    expect(await copyWeek(source.weekStart, target.weekStart)).toBe(2)
    expect(await copyWeek(source.weekStart, target.weekStart)).toBe(0)
    const meals = await listPlannedMeals(target.id)
    expect(meals.map((meal) => meal.customName).filter(Boolean)).toEqual(['Already planned'])
    expect(meals.find((meal) => meal.kind === 'leftover')?.sourcePlannedMealId)
      .toBe(meals.find((meal) => meal.kind === 'recipe')?.id)
  })
})
