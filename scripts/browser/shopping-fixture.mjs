const ingredientsByAisle = {
  Produce: ['Lemons', 'Jalapeño', 'Yellow onion', 'Tomatoes', 'Avocados', 'Bananas', 'Blueberries',
    'Broccoli', 'Carrots', 'Cucumber', 'Grapes', 'Potatoes', 'Spinach', 'Cilantro', 'Limes'],
  'Meat & Seafood': ['Chicken thighs', 'Ground turkey', 'Salmon', 'Ham', 'Shrimp'],
  'Dairy & Eggs': ['Butter', 'Cheddar', 'Eggs', 'Milk', 'Yogurt'],
  Bakery: ['Bagels', 'Sourdough', 'Pita'],
  Frozen: ['Frozen dumplings', 'Frozen peas', 'Ice cream', 'Frozen pizza'],
  Pantry: ['Brown sugar', 'Flour', 'Maple syrup', 'Oatmeal', 'Olive oil'],
  'Canned Goods': ['Black beans', 'Canned tomatoes', 'Chickpeas', 'Tuna'],
  'Pasta & Grains': ['Brown rice', 'Couscous', 'Penne', 'Barley'],
  Household: ['Dish soap', 'Laundry detergent', 'Paper towels', 'Trash bags', 'Aluminum foil'],
}

export const week = '2026-12-07'
const stamp = `${week}T12:00:00.000Z`
const dates = { createdAt: stamp, updatedAt: stamp }
const ingredients = Object.entries(ingredientsByAisle).flatMap(([groceryCategory, names]) =>
  names.map((ingredientName) => ({
    id: `test-${ingredientName}`,
    ingredientName,
    originalText: `2 ${ingredientName}`,
    quantity: 2,
    groceryCategory,
  })),
)

export const recipe = {
  id: 'test-shopping-recipe',
  title: 'Synthetic shopping trip',
  description: 'Test fixture for the mobile grocery checklist.',
  notes: 'Preserve this private recipe note across an app update.',
  servings: 4,
  ingredients,
  instructions: [{ id: 'test-step', text: 'Prepare the ingredients.', order: 1 }],
  tags: ['test'], categories: [], equipment: [], cookingMethods: [], mealTypes: ['dinner'],
  favorite: true,
  timesCooked: 3,
  ...dates,
}

export const fixture = {
  format: 'mealhelp-backup',
  version: 1,
  exportedAt: stamp,
  data: {
    recipes: [recipe],
    mealPlans: [{ id: 'test-plan', weekStart: week, ...dates }],
    plannedMeals: [{
      id: 'test-dinner',
      planId: 'test-plan',
      date: week,
      mealType: 'dinner',
      kind: 'recipe',
      recipeId: recipe.id,
      servings: recipe.servings,
      ...dates,
    }],
  },
}

const additionalAisles = {
  Produce: ['Asparagus', 'Green apples', 'Beets', 'Celery', 'Dates', 'Fennel', 'Kale', 'Mangoes', 'Parsnips', 'Radishes'],
  'Meat & Seafood': ['Cod', 'Crab', 'Pork chops', 'Turkey breast', 'Sardines'],
  'Dairy & Eggs': ['Cottage cheese', 'Cream cheese', 'Half and half', 'Mozzarella', 'Sour cream'],
  Bakery: ['Baguette', 'Brioche', 'Rye bread', 'Tortilla wraps'],
  Frozen: ['Frozen berries', 'Frozen broccoli', 'Frozen corn', 'Frozen waffles', 'Frozen spinach'],
  Pantry: ['Almond butter', 'Cocoa powder', 'Honey', 'Tahini', 'Vanilla extract', 'White sugar'],
  'Canned Goods': ['Cannellini beans', 'Coconut milk', 'Kidney beans', 'Tomato paste', 'White beans'],
  'Pasta & Grains': ['Basmati rice', 'Bulgur', 'Farro', 'Orzo'],
  Household: ['Batteries', 'Coffee filters', 'Dishwasher tablets', 'Laundry sheets', 'Parchment paper', 'Sponges'],
}

export const longTripWeek = '2027-02-01'
const longTripRecipe = {
  ...recipe,
  id: 'long-trip-recipe',
  title: 'Synthetic long shopping trip',
  ingredients: [
    ...recipe.ingredients,
    ...Object.entries(additionalAisles).flatMap(([groceryCategory, names]) => names.map((ingredientName) => ({
      id: `long-${ingredientName}`, ingredientName, originalText: `2 ${ingredientName}`, quantity: 2, groceryCategory,
    }))),
  ],
}

export const longTripFixture = {
  ...fixture,
  data: {
    recipes: [longTripRecipe],
    pantryItems: [{
      id: 'usually-have-oil', key: 'olive oil', name: 'Olive oil',
      category: 'Pantry', alwaysHave: true, ...dates,
    }],
    mealPlans: [{ ...fixture.data.mealPlans[0], id: 'long-trip-plan', weekStart: longTripWeek }],
    plannedMeals: [{
      ...fixture.data.plannedMeals[0], id: 'long-trip-dinner', planId: 'long-trip-plan',
      date: longTripWeek, recipeId: longTripRecipe.id,
    }],
  },
}
