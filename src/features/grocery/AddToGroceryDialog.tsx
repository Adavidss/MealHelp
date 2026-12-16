import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ShoppingCart } from 'lucide-react'
import { useSettings } from '@/app/SettingsContext'
import { db } from '@/db/database'
import { addRecipeToGroceryList, getGroceryList } from '@/db/grocery'
import type { Recipe } from '@/models'
import { normalizeIngredientKey } from '@/services/ingredientParser'
import { displayIngredientSections } from '@/features/recipes/ingredientDisplay'
import { Modal } from '@/components/common/Modal'
import { useToast } from '@/components/common/Toast'
import { addDays, dayNameShort, formatWeekRange, startOfWeek, todayISO } from '@/utils/date'
import { clearGroceryDraft, readGroceryDraft, saveGroceryDraft } from './groceryDraft'
import styles from './AddToGroceryDialog.module.css'

interface AddToGroceryDialogProps {
  recipe: Recipe
  /** Where to start the servings — usually the recipe's own, at the page's current scale. */
  defaultServings?: number
  onClose: () => void
}

/**
 * Puts a recipe's ingredients on the shopping list without planning it, the
 * way Mela's "add to shopping list" does: pick how many servings, untick what
 * is already in the cupboard, add. The list itself does the merging, so a
 * recipe that shares an onion with the week's plan adds to that onion rather
 * than listing a second one.
 */
export function AddToGroceryDialog({
  recipe,
  defaultServings,
  onClose,
}: AddToGroceryDialogProps) {
  const { settings } = useSettings()
  const { toast } = useToast()
  const navigate = useNavigate()

  const thisWeek = startOfWeek(todayISO(), settings.weekStartsOn)
  const nextWeek = addDays(thisWeek, 7)

  const [savedDraft] = useState(() => readGroceryDraft(recipe.id))
  const [week, setWeek] = useState(savedDraft?.week === nextWeek ? nextWeek : thisWeek)
  const [drafts, setDrafts] = useState(() => {
    if (!savedDraft || (savedDraft.week !== thisWeek && savedDraft.week !== nextWeek)) return {}
    return { [savedDraft.week]: savedDraft }
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const observed = useLiveQuery(() => db.transaction('r', [db.groceryLists, db.mealPlans, db.plannedMeals], async () => {
    const list = await getGroceryList(week)
    const plan = await db.mealPlans.where('weekStart').equals(week).first()
    const meals = plan ? await db.plannedMeals.where('planId').equals(plan.id).toArray() : []
    return {
      week,
      existing: list?.extras?.find((entry) => entry.recipeId === recipe.id),
      plannedDates: [...new Set(meals.filter((meal) =>
        meal.recipeId === recipe.id && meal.kind === 'recipe' && !meal.isLeftover,
      ).map((meal) => meal.date))].sort(),
    }
  }), [week, recipe.id])
  const current = observed?.week === week ? observed : undefined
  const existing = current?.existing
  const draft = drafts[week]
  const servings = draft?.servings ?? existing?.servings ?? defaultServings ?? recipe.servings ?? 0
  const knownIngredients = new Set(recipe.ingredients.map((ingredient) => ingredient.id))
  const excluded = new Set((draft?.excluded ?? existing?.excludedIngredientIds ?? []).filter(
    (id) => knownIngredients.has(id),
  ))
  const resumed = savedDraft?.week === week && draft === savedDraft && Boolean(savedDraft.excluded.length)
  const plannedDates = current?.plannedDates ?? []

  const updateDraft = (amount: number, excludedIds: Set<string>) => {
    const next = { week, servings: amount, excluded: [...excludedIds] }
    setDrafts((previous) => ({ ...previous, [week]: { ...next, at: Date.now() } }))
    saveGroceryDraft(recipe.id, next)
  }

  const scalable = Boolean(recipe.servings && recipe.servings > 0)
  const scale = scalable && servings > 0 ? servings / (recipe.servings as number) : 1
  const sections = useMemo(
    () => displayIngredientSections(recipe.ingredients, scale),
    [recipe.ingredients, scale],
  )

  // Staples you said you always have are marked, not hidden: the list will
  // put them under "check the pantry" either way, and knowing which lines
  // those are makes unticking the rest quicker.
  const pantry = useLiveQuery(() => db.pantryItems.toArray(), [], [])
  const stapleKeys = useMemo(
    () => new Set(pantry.filter((item) => item.alwaysHave).map((item) => item.key)),
    [pantry],
  )
  const isStaple = (name: string) => stapleKeys.has(normalizeIngredientKey(name))

  const total = recipe.ingredients.length
  const included = total - excluded.size

  const toggle = (id: string) => {
    const next = new Set(excluded)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    updateDraft(servings, next)
  }

  const add = async () => {
    if (!current || saving || included === 0) return
    setSaving(true)
    setError('')
    try {
      await addRecipeToGroceryList(week, recipe, {
        servings: scalable ? servings : undefined,
        excludedIngredientIds: [...excluded],
      })
      if (readGroceryDraft(recipe.id)?.week === week) clearGroceryDraft(recipe.id)
      const label = week === thisWeek ? "this week's" : "next week's"
      toast(`${existing ? 'Updated' : 'Added'} ${recipe.title} ${existing ? 'on' : 'to'} ${label} grocery list.`, {
        tone: 'success',
        action: {
          label: 'View list',
          run: () => navigate(`/grocery?week=${week}`),
        },
      })
      onClose()
    } catch {
      setError('Could not save these groceries. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      title="Add to grocery list"
      onClose={() => { if (!saving) onClose() }}
      footer={
        <>
          <button type="button" className="btn btn-ghost" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void add()}
            disabled={!current || saving || included === 0}
          >
            <ShoppingCart size={17} aria-hidden="true" />
            {saving
              ? 'Saving…'
              : `${existing ? 'Update' : 'Add'} ${included} ${included === 1 ? 'ingredient' : 'ingredients'}`}
          </button>
        </>
      }
    >
      <div className={styles.controls}>
        <div className="field">
          <span className="field-label">Which week</span>
          <div className="row-tight">
            <button
              type="button"
              className="chip chip-button"
              aria-pressed={week === thisWeek}
              disabled={saving}
              onClick={() => setWeek(thisWeek)}
            >
              This week
            </button>
            <button
              type="button"
              className="chip chip-button"
              aria-pressed={week === nextWeek}
              disabled={saving}
              onClick={() => setWeek(nextWeek)}
            >
              Next week
            </button>
            <span className={styles.weekRange}>{formatWeekRange(week)}</span>
          </div>
        </div>

        {scalable ? (
          <div className="field">
            <span className="field-label">Shopping for</span>
            <div className={styles.stepper}>
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                onClick={() => updateDraft(Math.max(1, servings - 1), excluded)}
                aria-label="One fewer serving"
                disabled={!current || saving || servings <= 1}
              >
                −
              </button>
              <span className={styles.value}>{servings}</span>
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                onClick={() => updateDraft(Math.min(48, servings + 1), excluded)}
                aria-label="One more serving"
                disabled={!current || saving || servings >= 48}
              >
                +
              </button>
              <span className={styles.stepperNote}>
                servings
                {recipe.servings && servings !== recipe.servings
                  ? ` · recipe makes ${recipe.servings}`
                  : ''}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {plannedDates.length ? (
        <p className={styles.plannedNote}>
          Already planned for{' '}
          {plannedDates.map((date) => dayNameShort(date)).join(', ')} that week. Add ingredients here if you're cooking another batch.
        </p>
      ) : null}

      {error ? <p role="alert" className="text-sm">{error}</p> : null}
      <p className={styles.hint}>
        Untick anything you already have.
        {resumed ? ' Picked up where you left off.' : ''}
      </p>

      {sections.map((section, index) => (
        <div key={section.title ?? index}>
          {section.title ? <h3 className={styles.sectionHeading}>{section.title}</h3> : null}
          <ul className={styles.list}>
            {section.items.map((item) => (
              <li key={item.id}>
                <label className={styles.row}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={!excluded.has(item.id)}
                    disabled={!current || saving}
                    onChange={() => toggle(item.id)}
                  />
                  <span className={excluded.has(item.id) ? styles.left : undefined}>
                    {item.quantityText ? (
                      <strong className={styles.quantity}>{item.quantityText}</strong>
                    ) : null}{' '}
                    {item.name}
                    {item.optional ? <span className={styles.faint}> (optional)</span> : null}
                  </span>
                  {isStaple(item.name) ? <span className={styles.staple}>usually have</span> : null}
                </label>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Modal>
  )
}
