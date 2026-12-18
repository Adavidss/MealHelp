import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from './database'
import {
  addManualGroceryItem,
  addRecipeToGroceryList,
  clearCheckedItems,
  copyGroceryItems,
  generateGroceryList,
  getGroceryList,
  rebuildGroceryList,
  removeGroceryItem,
  removeRecipeFromGroceryList,
  restoreGroceryItems,
  restoreGroceryStatus,
  setGroceryItemDetails,
  setPantryDecision,
  toggleGroceryItem,
} from './grocery'
import { addPlannedMeal, getOrCreatePlan, deletePlannedMeal, updatePlannedMeal } from './plans'
import { ingredientsFrom, makeRecipe } from '@/test/factories'
import { parseShoppingQuantity, remainingGroceryQuantities, shoppingQuantityLabel } from '@/services/groceryAggregator/shoppingQuantity'
import { priceOfItem } from '@/services/pricing'

const WEEK = '2026-08-17'

afterEach(async () => {
  await db.recipes.clear()
  await db.mealPlans.clear()
  await db.plannedMeals.clear()
  await db.groceryLists.clear()
  await db.pantryItems.clear()
})

function names(items: { name: string }[]): string[] {
  return items.map((item) => item.name).sort()
}

describe('adding a recipe to the grocery list', () => {
  it('puts its ingredients on the week with the recipe as the reason, with no plan at all', async () => {
    const soup = makeRecipe({
      title: 'Lentil soup',
      servings: 4,
      ingredients: ingredientsFrom(['1 cup red lentils', '1 yellow onion', '4 cups stock']),
    })
    await db.recipes.put(soup)

    const list = await addRecipeToGroceryList(WEEK, soup)

    expect(names(list.items)).toEqual(['Red lentils', 'Stock', 'Yellow onion'])
    expect(list.items.every((item) => item.sources[0].recipeTitle === 'Lentil soup')).toBe(true)
    expect(list.extras).toEqual([
      expect.objectContaining({ recipeId: soup.id, recipeTitle: 'Lentil soup' }),
    ])
  })

  it('scales to the servings asked for and leaves out what the cook already has', async () => {
    const soup = makeRecipe({
      servings: 4,
      ingredients: ingredientsFrom(['1 cup red lentils', '1 yellow onion', '4 cups stock']),
    })
    await db.recipes.put(soup)
    const stock = soup.ingredients[2]

    const list = await addRecipeToGroceryList(WEEK, soup, {
      servings: 8,
      excludedIngredientIds: [stock.id],
    })

    expect(names(list.items)).toEqual(['Red lentils', 'Yellow onions'])
    const lentils = list.items.find((item) => item.key === 'red lentils')
    expect(lentils?.quantities).toEqual([{ amount: 2, unit: 'cup' }])
  })

  it('merges with what the plan already needs instead of listing it twice', async () => {
    const stew = makeRecipe({
      title: 'Stew',
      servings: 4,
      ingredients: ingredientsFrom(['2 yellow onions']),
    })
    const soup = makeRecipe({
      title: 'Soup',
      servings: 4,
      ingredients: ingredientsFrom(['1 yellow onion']),
    })
    await db.recipes.bulkPut([stew, soup])
    const plan = await getOrCreatePlan(WEEK)
    const meal = await addPlannedMeal({
      planId: plan.id,
      date: '2026-08-19',
      mealType: 'dinner',
      kind: 'recipe',
      recipeId: stew.id,
      servings: 4,
    })
    await generateGroceryList(WEEK, [meal], { planId: plan.id })

    const list = await addRecipeToGroceryList(WEEK, soup)

    const onions = list.items.filter((item) => item.key === 'yellow onion')
    expect(onions).toHaveLength(1)
    expect(onions[0].quantities).toEqual([{ amount: 3 }])
    expect(onions[0].sources.map((source) => source.recipeTitle).sort()).toEqual(['Soup', 'Stew'])
  })

  it('survives the list being rebuilt from the plan, and keeps ticks and hand-added items too', async () => {
    const soup = makeRecipe({ title: 'Soup', ingredients: ingredientsFrom(['1 cup red lentils']) })
    await db.recipes.put(soup)
    await addRecipeToGroceryList(WEEK, soup)
    await addManualGroceryItem(WEEK, 'paper towels')
    const before = await getGroceryList(WEEK)
    const lentils = before?.items.find((item) => item.key === 'red lentils')
    await toggleGroceryItem(WEEK, lentils!.id)

    // What "Rebuild from this week's plan" does, with nothing planned.
    const rebuilt = await generateGroceryList(WEEK, [])

    expect(names(rebuilt.items)).toEqual(['Paper towels', 'Red lentils'])
    expect(rebuilt.items.find((item) => item.key === 'red lentils')?.checked).toBe(true)
    expect(rebuilt.extras).toHaveLength(1)
  })

  it('adding the same recipe again replaces its earlier entry rather than doubling it', async () => {
    const soup = makeRecipe({ servings: 4, ingredients: ingredientsFrom(['1 yellow onion']) })
    await db.recipes.put(soup)
    await addRecipeToGroceryList(WEEK, soup, { servings: 4 })

    const list = await addRecipeToGroceryList(WEEK, soup, { servings: 8 })

    expect(list.extras).toHaveLength(1)
    expect(list.items.find((item) => item.key === 'yellow onion')?.quantities).toEqual([{ amount: 2 }])
  })

  it('can be taken off again, which removes its ingredients and nothing else', async () => {
    const soup = makeRecipe({ title: 'Soup', ingredients: ingredientsFrom(['1 cup red lentils']) })
    await db.recipes.put(soup)
    await addRecipeToGroceryList(WEEK, soup)
    await addManualGroceryItem(WEEK, 'paper towels')

    const list = await removeRecipeFromGroceryList(WEEK, soup.id)

    expect(names(list?.items ?? [])).toEqual(['Paper towels'])
    expect(list?.extras).toBeUndefined()
  })

  it('quietly drops a recipe that has since been deleted', async () => {
    const soup = makeRecipe({ title: 'Soup', ingredients: ingredientsFrom(['1 cup red lentils']) })
    await db.recipes.put(soup)
    await addRecipeToGroceryList(WEEK, soup)
    await db.recipes.delete(soup.id)

    const rebuilt = await generateGroceryList(WEEK, [])

    expect(rebuilt.items).toEqual([])
  })
})

describe('shopping from an existing list', () => {
  it('keeps a saved recipe, aisle override and quick add when the list is rebuilt during a check-off', async () => {
    const soup = makeRecipe({ ingredients: ingredientsFrom(['1 yellow onion']) })
    await db.recipes.put(soup)
    const { items: [onion] } = await addRecipeToGroceryList(WEEK, soup)

    await Promise.all([
      setGroceryItemDetails(WEEK, onion.id, { category: 'Other' }),
      generateGroceryList(WEEK, []),
      addManualGroceryItem(WEEK, 'paper towels'),
      toggleGroceryItem(WEEK, onion.id),
    ])

    const list = await getGroceryList(WEEK)
    expect(names(list?.items ?? [])).toEqual(['Paper towels', 'Yellow onion'])
    expect(list?.items.find((item) => item.id === onion.id)).toMatchObject({
      category: 'Other',
      checked: true,
    })
    expect(await db.recipes.get(soup.id)).toEqual(soup)
  })

  it('keeps an edited quantity through recipe rebuilds and resets to the latest calculation', async () => {
    const recipe = makeRecipe({ servings: 2, ingredients: ingredientsFrom(['1 lb chicken breast']) })
    await db.recipes.put(recipe)
    const initial = await addRecipeToGroceryList(WEEK, recipe)
    const id = initial.items[0].id

    await setGroceryItemDetails(WEEK, id, { quantityOverride: parseShoppingQuantity('2 1/2 lb') })
    const rebuilt = await addRecipeToGroceryList(WEEK, recipe, { servings: 8 })
    const item = rebuilt.items[0]
    expect(item.quantities).toEqual([{ amount: 4, unit: 'lb' }])
    expect(shoppingQuantityLabel(item)).toBe('2 1/2 lbs')
    expect(priceOfItem(item, { own: { price: 2, unit: 'lb' } }).amount).toBe(5)

    await setGroceryItemDetails(WEEK, id, { quantityOverride: null })
    expect(shoppingQuantityLabel((await getGroceryList(WEEK))!.items[0])).toBe('4 lbs')
    expect(await db.recipes.get(recipe.id)).toEqual(recipe)
  })

  it('keeps a hand-added purchase when overlapping recipe ingredients are added and removed', async () => {
    await addManualGroceryItem(WEEK, '4 limes')
    const initial = (await getGroceryList(WEEK))!.items[0]
    const recipe = makeRecipe({ ingredients: ingredientsFrom(['2 limes']) })
    await db.recipes.put(recipe)

    const combined = await addRecipeToGroceryList(WEEK, recipe)
    expect(combined.items).toHaveLength(1)
    expect(combined.items[0]).toMatchObject({ id: initial.id, quantities: [{ amount: 6 }] })
    expect(combined.items[0].sources.map((source) => source.recipeTitle)).toEqual([recipe.title, 'Added by you'])

    await generateGroceryList(WEEK, [])
    const after = await removeRecipeFromGroceryList(WEEK, recipe.id)
    expect(after?.items).toMatchObject([{ ...initial }])
    expect(await db.recipes.get(recipe.id)).toEqual(recipe)
  })

  it('keeps shopping qualifiers and a quantity range from quick add', async () => {
    await addManualGroceryItem(WEEK, '2-3 apples, Honeycrisp')
    await addManualGroceryItem(WEEK, '2 apples, Granny Smith')
    const items = (await getGroceryList(WEEK))!.items
    expect(names(items)).toEqual(['Apples, Granny Smith', 'Apples, Honeycrisp'])
    expect(shoppingQuantityLabel(items[1])).toBe('2–3')
  })

  it('copies a shared purchase without dropping a package label or the sender’s aisle', async () => {
    const purchase = { name: 'Chicken drumsticks', quantity: 'family pack', category: 'Frozen' }
    await copyGroceryItems(WEEK, [purchase, purchase])
    expect((await getGroceryList(WEEK))?.items).toMatchObject([{
      name: purchase.name,
      quantities: [{ freeform: purchase.quantity }],
      category: 'Frozen',
    }])
  })

  it('refreshes a cleared plan and keeps items added by hand', async () => {
    const stew = makeRecipe({ ingredients: ingredientsFrom(['1 carrot']) })
    await db.recipes.put(stew)
    const plan = await getOrCreatePlan(WEEK)
    await addPlannedMeal({
      planId: plan.id, date: WEEK, mealType: 'dinner', kind: 'recipe', recipeId: stew.id,
    })
    await rebuildGroceryList(WEEK)
    await addManualGroceryItem(WEEK, 'milk')
    expect(names((await getGroceryList(WEEK))?.items ?? [])).toEqual(['Carrot', 'Milk'])
    await db.plannedMeals.where('planId').equals(plan.id).delete()
    expect(names((await rebuildGroceryList(WEEK))?.items ?? [])).toEqual(['Milk'])
  })

  it('puts a pantry item back when unchecked or re-added without duplicating it', async () => {
    await addManualGroceryItem(WEEK, '2 apples')
    const list = await getGroceryList(WEEK)
    const apple = list!.items[0]
    await db.groceryLists.put({ ...list!, items: [{ ...apple, pantryStaple: true }] })

    await setPantryDecision(WEEK, apple.id, true)
    await toggleGroceryItem(WEEK, apple.id)
    expect((await getGroceryList(WEEK))?.items[0]).toMatchObject({ checked: false, haveIt: false })
    expect(await addManualGroceryItem(WEEK, 'apples')).toBe('already-listed')

    await setPantryDecision(WEEK, apple.id, true)
    expect(await addManualGroceryItem(WEEK, 'apples')).toBe('restored')
    expect((await getGroceryList(WEEK))?.items).toMatchObject([
      { id: apple.id, checked: false, haveIt: false, quantities: [{ amount: 2 }] },
    ])
  })
})

describe('rebuilding after shopping', () => {
  it('keeps known weight coverage when a mid-trip plan change removes a separate unit', async () => {
    const roast = makeRecipe({ title: 'Roast vegetables', servings: 4, ingredients: ingredientsFrom(['1 kg carrots']) })
    const soup = makeRecipe({ title: 'Carrot soup', servings: 4, ingredients: ingredientsFrom(['500 g carrots']) })
    const salad = makeRecipe({ title: 'Carrot salad', servings: 4, ingredients: ingredientsFrom(['1 bunch carrots']) })
    const extra = makeRecipe({ ingredients: ingredientsFrom(['1 cup olive oil', '1 lemon']) })
    await db.recipes.bulkPut([roast, soup, salad, extra])
    const priorWeek = '2026-08-10'
    const priorPlan = await getOrCreatePlan(priorWeek)
    const priorCook = await addPlannedMeal({
      planId: priorPlan.id, date: '2026-08-16', mealType: 'dinner', kind: 'recipe', recipeId: roast.id, servings: 8,
    })
    const priorList = (await rebuildGroceryList(priorWeek))!
    await toggleGroceryItem(priorWeek, priorList.items[0].id, true)
    const priorSnapshot = await getGroceryList(priorWeek)
    const plan = await getOrCreatePlan(WEEK)
    const cook = await addPlannedMeal({
      planId: plan.id, date: WEEK, mealType: 'dinner', kind: 'recipe', recipeId: roast.id, servings: 4,
    })
    await addPlannedMeal({
      planId: plan.id, date: '2026-08-18', mealType: 'dinner', kind: 'leftover',
      recipeId: roast.id, sourcePlannedMealId: priorCook.id, servings: 4,
    })
    await addPlannedMeal({
      planId: plan.id, date: '2026-08-19', mealType: 'dinner', kind: 'recipe', recipeId: soup.id, servings: 4,
    })
    const removedDinner = await addPlannedMeal({
      planId: plan.id, date: '2026-08-20', mealType: 'dinner', kind: 'recipe', recipeId: salad.id, servings: 4,
    })
    await addRecipeToGroceryList(WEEK, extra, { excludedIngredientIds: [extra.ingredients[0].id] })
    await addManualGroceryItem(WEEK, '2 paper towels')
    const initial = (await rebuildGroceryList(WEEK))!
    const carrots = initial.items.find((item) => item.key === 'carrot')!
    const towels = initial.items.find((item) => item.category === 'Household')!
    expect(carrots.quantities).toHaveLength(2)
    expect(carrots.quantities).toEqual(expect.arrayContaining([{ amount: 1.5, unit: 'kg' }, { amount: 1, unit: 'bunch' }]))
    expect(carrots.sources).toHaveLength(3)
    expect(names(initial.items)).toEqual(['Carrots', 'Lemon', 'Paper towels'])
    await toggleGroceryItem(WEEK, carrots.id, true)
    await toggleGroceryItem(WEEK, towels.id, true)

    await updatePlannedMeal(cook.id, { servings: 8 })
    await deletePlannedMeal(removedDinner.id)
    const changed = (await rebuildGroceryList(WEEK))!
    const updatedCarrots = changed.items.find((item) => item.id === carrots.id)!
    expect(updatedCarrots.checked).toBe(false)
    expect(updatedCarrots.quantities).toEqual([{ amount: 2.5, unit: 'kg' }])
    expect(shoppingQuantityLabel(updatedCarrots)).toBe('1 kg')
    expect(changed.items.find((item) => item.id === towels.id)).toMatchObject({ checked: true, manual: true })
    expect(changed.items.find((item) => item.key === 'lemon')?.checked).toBe(false)
    expect(await getGroceryList(priorWeek)).toEqual(priorSnapshot)
  })

  it('reopens a measured purchase even when both totals share a rounded label', async () => {
    const recipe = makeRecipe({ ingredients: ingredientsFrom(['1 kg carrots']), servings: 100 })
    await db.recipes.put(recipe)
    const initial = await addRecipeToGroceryList(WEEK, recipe, { servings: 149 })
    expect(shoppingQuantityLabel(initial.items[0])).toBe('1 1/2 kg')
    await toggleGroceryItem(WEEK, initial.items[0].id, true)
    const updated = await addRecipeToGroceryList(WEEK, recipe, { servings: 150 })
    expect(updated.items[0].checked).toBe(false)
    expect(shoppingQuantityLabel(updated.items[0])).toBe('0.01 kg')
  })

  it('reopens a completed ingredient for just the additional amount after a serving change', async () => {
    const recipe = makeRecipe({ ingredients: ingredientsFrom(['2 lemons']), servings: 4 })
    await db.recipes.put(recipe)
    const initial = await addRecipeToGroceryList(WEEK, recipe)
    await toggleGroceryItem(WEEK, initial.items[0].id, true)
    const larger = await addRecipeToGroceryList(WEEK, recipe, { servings: 8 })
    expect(larger.items[0].checked).toBe(false)
    expect(shoppingQuantityLabel(larger.items[0])).toBe('2')
  })

  it('keeps covered quantities after clearing the list and restores the archive if demand drops back', async () => {
    const recipe = makeRecipe({ ingredients: ingredientsFrom(['1 cup stock']), servings: 4 })
    await db.recipes.put(recipe)
    const initial = await addRecipeToGroceryList(WEEK, recipe)
    const id = initial.items[0].id
    await toggleGroceryItem(WEEK, id, true)
    await clearCheckedItems(WEEK)
    expect((await rebuildGroceryList(WEEK))?.items[0]).toMatchObject({ id, archived: true, checked: true })
    const larger = await addRecipeToGroceryList(WEEK, recipe, { servings: 6 })
    expect(larger.items[0]).toMatchObject({ id, checked: false })
    expect(shoppingQuantityLabel(larger.items[0])).toBe('1/2 cup')
    const checkedAgain = (await toggleGroceryItem(WEEK, id, true))!
    const savedUndo = JSON.parse(JSON.stringify(checkedAgain)) as typeof checkedAgain
    expect(await restoreGroceryStatus(WEEK, savedUndo, larger.id)).toBe(true)
    expect(shoppingQuantityLabel((await getGroceryList(WEEK))!.items[0])).toBe('1/2 cup')
    const smaller = await addRecipeToGroceryList(WEEK, recipe)
    expect(smaller.items[0]).toMatchObject({ id, archived: true, checked: true })
  })

  it('retains original purchase coverage across a smaller and then larger plan', async () => {
    const recipe = makeRecipe({ ingredients: ingredientsFrom(['1 kg carrots']), servings: 4 })
    await db.recipes.put(recipe)
    const initial = await addRecipeToGroceryList(WEEK, recipe)
    const id = initial.items[0].id
    await toggleGroceryItem(WEEK, id, true)
    const bought = (await getGroceryList(WEEK))!.items[0]
    const smaller = await addRecipeToGroceryList(WEEK, recipe, { servings: 2 })
    expect(smaller.items[0]).toMatchObject({ id, checked: true, updatedAt: bought.updatedAt })
    expect(shoppingQuantityLabel(smaller.items[0])).toBe('1/2 kg')
    const larger = await addRecipeToGroceryList(WEEK, recipe, { servings: 6 })
    expect(larger.items[0]).toMatchObject({ id, checked: false })
    expect(shoppingQuantityLabel(larger.items[0])).toBe('1/2 kg')
  })

  it('keeps an explicit shopping amount through a plan edit', async () => {
    const recipe = makeRecipe({ ingredients: ingredientsFrom(['2 lemons']), servings: 4 })
    await db.recipes.put(recipe)
    const initial = await addRecipeToGroceryList(WEEK, recipe)
    const id = initial.items[0].id
    await setGroceryItemDetails(WEEK, id, { quantityOverride: [{ amount: 5 }] })
    await toggleGroceryItem(WEEK, id, true)
    const larger = await addRecipeToGroceryList(WEEK, recipe, { servings: 8 })
    expect(larger.items[0].checked).toBe(true)
    expect(shoppingQuantityLabel(larger.items[0])).toBe('5')
  })

  it('subtracts known weight alongside unmeasured package descriptions', () => {
    const box = { freeform: 'one market box' }
    const loose = { freeform: 'loose carrots for garnish' }
    const covered = [{ amount: 500, unit: 'g' }, box]
    const needed = [{ amount: 1.25, unit: 'kg' }, box, loose]

    expect(remainingGroceryQuantities(needed, covered)).toEqual([
      { amount: 0.75, unit: 'kg' }, loose,
    ])
    expect(remainingGroceryQuantities([{ amount: 500, unit: 'g' }, box], covered)).toEqual([])
    expect(remainingGroceryQuantities([box], [loose])).toBeNull()
  })

  it('subtracts compatible units, preserves rounded purchases, and flags quantities it cannot compare', () => {
    expect(remainingGroceryQuantities([{ amount: 6, unit: 'tsp' }], [{ amount: 1, unit: 'tbsp' }]))
      .toEqual([{ amount: 3, unit: 'tsp' }])
    expect(remainingGroceryQuantities([{ amount: 2 }], [{ amount: 1.5 }])).toEqual([])
    expect(remainingGroceryQuantities(
      [{ amount: 400, unit: 'g' }, { amount: 1, unit: 'package' }],
      [{ amount: 200, unit: 'g' }, { amount: 1, unit: 'bunch' }],
    )).toEqual([{ amount: 200, unit: 'g' }, { amount: 1, unit: 'package' }])
    expect(remainingGroceryQuantities([{ amount: 400, unit: 'g' }], [{ amount: 2 }])).toBeNull()
    expect(remainingGroceryQuantities([{ freeform: 'family pack' }], [{ amount: 2 }])).toBeNull()
  })
})

describe('grocery undo', () => {
  it('records undo of a removal after the removal even in the same millisecond', async () => {
    vi.setSystemTime(new Date('2026-08-17T10:00:00.000Z'))
    try {
      const recipe = makeRecipe({ ingredients: ingredientsFrom(['2 lemons']) })
      await db.recipes.put(recipe)
      const initial = await addRecipeToGroceryList(WEEK, recipe)
      const removed = await removeGroceryItem(WEEK, initial.items[0].id)
      await restoreGroceryItems(WEEK, [removed!])
      const restored = (await getGroceryList(WEEK))!
      expect(restored.items[0].updatedAt! > restored.removedPurchases![removed!.key]).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves quantity and aisle edits when applying a saved check-off undo', async () => {
    await addManualGroceryItem(WEEK, 'milk')
    const list = (await getGroceryList(WEEK))!
    const item = list.items[0]
    const action = (await toggleGroceryItem(WEEK, item.id, true))!
    const savedUndo = JSON.parse(JSON.stringify(action)) as typeof action
    await setGroceryItemDetails(WEEK, item.id, { category: 'Frozen', quantityOverride: [{ amount: 5 }] })
    expect(await restoreGroceryStatus(WEEK, savedUndo, list.id)).toBe(true)
    expect((await getGroceryList(WEEK))?.items[0]).toMatchObject({
      checked: false, category: 'Frozen', quantityOverride: [{ amount: 5 }],
    })
    expect(await restoreGroceryStatus(WEEK, savedUndo, list.id)).toBe(false)
  })

  it('rejects a saved undo if the weekly list was replaced', async () => {
    await addManualGroceryItem(WEEK, 'milk')
    const list = (await getGroceryList(WEEK))!
    const action = (await toggleGroceryItem(WEEK, list.items[0].id, true))!
    const checkedList = (await getGroceryList(WEEK))!
    await db.groceryLists.delete(list.id)
    expect(await restoreGroceryStatus(WEEK, action, list.id)).toBe(false)
    expect(await getGroceryList(WEEK)).toBeUndefined()
    await db.groceryLists.put({ ...checkedList, id: 'replacement-list' })
    expect(await restoreGroceryStatus(WEEK, action, list.id)).toBe(false)
    expect((await getGroceryList(WEEK))?.items[0].checked).toBe(true)
  })

  it('keeps a newer pantry decision when an older check-off is undone', async () => {
    await addManualGroceryItem(WEEK, 'milk')
    const item = (await getGroceryList(WEEK))!.items[0]
    const action = (await toggleGroceryItem(WEEK, item.id, true))!
    await setPantryDecision(WEEK, item.id, true)
    expect(await restoreGroceryStatus(WEEK, action)).toBe(false)
    expect((await getGroceryList(WEEK))?.items[0]).toMatchObject({ checked: true, haveIt: true })
  })
})
