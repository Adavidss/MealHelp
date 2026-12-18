import { afterEach, expect, it } from 'vitest'
import { makeRecipe } from '@/test/factories'
import { db } from './database'
import { finishCookSession } from './cookEvents'
import { addPlannedMeal, getOrCreatePlan } from './plans'

afterEach(async () => {
  await Promise.all([
    db.recipes.clear(),
    db.plannedMeals.clear(),
    db.mealPlans.clear(),
    db.cookEvents.clear(),
    db.feedback.clear(),
  ])
})

it('logs a retried cooking session once while allowing an intentional second cook', async () => {
  const date = '2026-12-21'
  const recipe = makeRecipe({ timesCooked: 0, servings: 4 })
  await db.recipes.put(recipe)
  const plan = await getOrCreatePlan(date)
  const meal = await addPlannedMeal({
    planId: plan.id, date, mealType: 'dinner', kind: 'recipe', recipeId: recipe.id, servings: 4,
  })
  const cook = {
    recipe, date, eventId: 'cook_disposable_session_one', plannedMealId: meal.id, servingsMade: 4, servingsConsumed: 2,
  }

  const [first, replay] = await Promise.all([
    finishCookSession(cook, { verdict: 'loved' }),
    finishCookSession(cook, { rating: 1 }),
  ])
  expect(replay).toEqual(first)
  expect(await db.cookEvents.toArray()).toEqual([first])
  expect(await db.feedback.count()).toBe(1)
  expect(await db.plannedMeals.get(meal.id)).toMatchObject({ sourceCookEventId: first.id })
  expect(await db.recipes.get(recipe.id)).toMatchObject({ timesCooked: 1, rating: 5 })
  expect(first.remainingServings).toBe(2)

  const next = await finishCookSession({ ...cook, eventId: 'cook_disposable_session_two' })
  expect(next.id).not.toBe(first.id)
  expect(await db.cookEvents.count()).toBe(2)
  expect(await db.recipes.get(recipe.id)).toMatchObject({ timesCooked: 2 })
})
