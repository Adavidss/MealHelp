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
