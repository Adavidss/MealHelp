export const RECIPE_COVERS = [
  { id: 'soup', label: 'Soup bowl' },
  { id: 'pasta', label: 'Pasta plate' },
  { id: 'tray', label: 'Roasting tray' },
  { id: 'greens', label: 'Salad bowl' },
  { id: 'breakfast', label: 'Breakfast bowl' },
] as const

export function recipeCoverUrl(id: (typeof RECIPE_COVERS)[number]['id']): string {
  return `${import.meta.env.BASE_URL}recipe-covers/${id}.webp`
}

export function isRecipeCover(image: string | undefined): boolean {
  return RECIPE_COVERS.some(({ id }) => recipeCoverUrl(id) === image)
}

export function recipeImagePrompt(title: string, ingredients: string[]): string {
  const dish = title.trim() || 'a home-cooked dish'
  const names = ingredients.map((name) => name.trim()).filter(Boolean).slice(0, 8)
  const subject = names.length ? ` The recipe includes ${names.join(', ')}.` : ''
  return `Create a cookbook cover illustration for "${dish}".${subject} Use hand-painted gouache on warm ivory paper, a single centered dish, an overhead view, and generous space around it for a landscape crop. Keep the dish clear at thumbnail size. No text, logos, hands, or watermark.`
}
