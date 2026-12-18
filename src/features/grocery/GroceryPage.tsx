import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, ChevronDown, Dices, Ellipsis, Plus, RefreshCw, Search, Share2, Trash2, Undo2, X } from 'lucide-react'
import { useSettings } from '@/app/SettingsContext'
import { db } from '@/db/database'
import {
  addManualGroceryItem,
  clearCheckedItems,
  getGroceryList,
  matchesGroceryStatus,
  rebuildGroceryList,
  removeGroceryItem,
  removeRecipeFromGroceryList,
  restoreGroceryItems,
  restoreGroceryStatus,
  restoreGroceryStatuses,
  setGroceryItemDetails,
  setPantryDecision,
  toggleGroceryItem,
} from '@/db/grocery'
import { GROCERY_CATEGORIES, type GroceryItem, type Recipe } from '@/models'
import { categoryRank } from '@/services/groceryAggregator'
import { normalizeIngredientKey, parseIngredient } from '@/services/ingredientParser'
import { matchByIngredients } from '@/services/recommendationEngine'
import { isArchivedGroceryItem, remainingGroceryQuantities, shoppingQuantityLabel } from '@/services/groceryAggregator/shoppingQuantity'
import { formatWeekRange, isISODate, startOfWeek, todayISO } from '@/utils/date'
import { EmptyState } from '@/components/common/EmptyState'
import { uiArtwork } from '@/components/common/uiArtwork'
import { Modal } from '@/components/common/Modal'
import { useToast } from '@/components/common/Toast'
import { useSectionTab } from '@/app/useSectionTab'
import { PantryView } from '@/features/pantry/PantryPage'
import { ShareGroceryDialog } from '@/features/sharing/ShareGroceryDialog'
import { CostPanel } from './CostPanel'
import { GroceryItemDetails } from './GroceryItemDetails'
import { SurpriseSheet } from '@/features/discover/SurpriseSheet'
import { readCheckoffUndo, writeCheckoffUndo, type CheckoffUndo } from './checkoffUndo'
import { useShoppingPosition } from './useShoppingPosition'
import styles from './GroceryPage.module.css'

type ShoppingUndo = CheckoffUndo | {
  kind: 'transient'
  week: string
  message: string
  run: () => Promise<void>
}

export function GroceryPage() {
  const { settings } = useSettings()
  const { toast } = useToast()
  const [searchParams] = useSearchParams()

  const weekParam = searchParams.get('week')
  const weekStart = isISODate(weekParam) ? weekParam : startOfWeek(todayISO(), settings.weekStartsOn)
  const [tab, setTab] = useSectionTab<'list' | 'pantry'>(['list', 'pantry'], 'list')

  const observedList = useLiveQuery(
    async () => (await getGroceryList(weekStart)) ?? null,
    [weekStart],
  )
  const list = observedList?.weekStart === weekStart ? observedList : undefined
  const [newItem, setNewItem] = useState('')
  const [entryFocused, setEntryFocused] = useState(false)
  const [itemFocus, setItemFocus] = useState<{
    id: string
    undo?: { week: string; appliedAt: string | undefined }
  }>()
  const [toolsOpen, setToolsOpen] = useState(false)
  const [undo, setUndo] = useState<ShoppingUndo | undefined>(readCheckoffUndo)
  const [undoing, setUndoing] = useState(false)
  const undoInFlight = useRef(false)
  const undoDescriptionId = useId()
  const aisleId = useId()
  const pageRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const addInput = useRef<HTMLInputElement>(null)
  const matchList = useRef<HTMLUListElement>(null)
  const undoButton = useRef<HTMLButtonElement>(null)
  const pendingFocus = useRef<{ trigger: HTMLInputElement; nextId?: string }>(null)
  const [adding, setAdding] = useState(false)
  const [rebuilding, setRebuilding] = useState(false)
  const [detail, setDetail] = useState<{ week: string; id: string }>()
  const [showCompleted, setShowCompleted] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [mealIdeas, setMealIdeas] = useState<Recipe[]>()

  const activeItems = useMemo(() => list?.items.filter((item) => !isArchivedGroceryItem(item)) ?? [], [list])
  const matches = useMemo(() => {
    const words = normalizeSearch(newItem.trim()).split(/\s+/).filter(Boolean)
    if (!entryFocused || !words.length) return []
    return activeItems.filter((item) => {
      const name = normalizeSearch(item.name)
      return words.every((word) => name.includes(word))
    }).slice(0, 5)
  }, [activeItems, entryFocused, newItem])

  const inputName = newItem.trim()
  const exactName = normalizeSearch(inputName)
  // Use the same key as quick-add so a singular search finds a plural list item.
  const inputKey = inputName
    ? normalizeIngredientKey(parseIngredient(inputName, undefined, { keepShoppingName: true }).ingredientName || inputName)
    : ''
  const exactMatches = inputName ? activeItems.filter((item) =>
    item.key === inputKey || normalizeSearch(item.name) === exactName,
  ) : []
  // Finding an existing purchase must not reopen it or decide its pantry status.
  const findItem = exactMatches.length === 1 ? exactMatches[0] : undefined

  const { pantryChecks, toBuy, done } = useMemo(() => {
    const pantryChecks: GroceryItem[] = []
    const toBuy: GroceryItem[] = []
    const done: GroceryItem[] = []

    for (const item of activeItems) {
      if (item.checked || item.haveIt) done.push(item)
      else if (item.pantryStaple && item.haveIt !== false) pantryChecks.push(item)
      else toBuy.push(item)
    }
    return { pantryChecks, toBuy, done }
  }, [activeItems])

  const grouped = useMemo(() => {
    const order = list?.categoryOrder ?? [...GROCERY_CATEGORIES]
    const map = new Map<string, GroceryItem[]>()
    for (const item of toBuy) {
      const bucket = map.get(item.category) ?? []
      bucket.push(item)
      map.set(item.category, bucket)
    }
    return [...map.entries()].sort(([a], [b]) => categoryRank(a, order) - categoryRank(b, order))
  }, [toBuy, list?.categoryOrder])

  const extras = list?.extras ?? []
  const total = activeItems.length
  const remaining = activeItems.filter((item) => !item.checked && !item.haveIt).length
  const allArchived = Boolean(list?.items.length && !total)
  const undoForWeek = undo?.week === weekStart ? undo : undefined
  const currentUndo = undoForWeek?.kind === 'checkoff' && (list?.id !== undoForWeek.listId ||
    !list.items.some((item) => matchesGroceryStatus(item, undoForWeek.change)))
    ? undefined
    : undoForWeek

  useLayoutEffect(() => {
    writeCheckoffUndo(undo?.kind === 'checkoff' ? undo : undefined)
  }, [undo])

  useShoppingPosition(weekStart, tab === 'list' && Boolean(list), pageRef, toolbarRef)

  const selectedItem = detail?.week === weekStart
    ? list?.items.find((item) => item.id === detail.id)
    : undefined

  useLayoutEffect(() => {
    if (!itemFocus) return
    if (itemFocus.undo) {
      if (itemFocus.undo.week !== weekStart || document.activeElement !== document.body) {
        setItemFocus(undefined)
        return
      }
      const restored = list?.items.find((item) => item.id === itemFocus.id)
      if (restored && restored.updatedAt === itemFocus.undo.appliedAt) return
    }
    const target = document.getElementById(`${aisleId}-item-${itemFocus.id}`)
    if (target) {
      target.scrollIntoView({ block: itemFocus.undo ? 'nearest' : 'center' })
      target.focus({ preventScroll: true })
    } else if (itemFocus.undo) {
      addInput.current?.focus()
    }
    setItemFocus(undefined)
  }, [aisleId, itemFocus, list, showCompleted, weekStart])

  const openMatch = (item: GroceryItem) => {
    if (item.checked || item.haveIt) setShowCompleted(true)
    setNewItem('')
    setEntryFocused(false)
    setItemFocus({ id: item.id })
  }

  useLayoutEffect(() => {
    const next = pendingFocus.current
    if (!next || next.trigger.isConnected) return
    pendingFocus.current = null
    if (document.activeElement !== document.body) return
    const sibling = next.nextId ? document.getElementById(next.nextId) : null
    const target = sibling ?? undoButton.current ?? addInput.current
    target?.focus()
  }, [list, undo])

  useLayoutEffect(() => {
    const page = pageRef.current
    const toolbar = toolbarRef.current
    if (!page || !toolbar) return

    const measure = () => {
      page.style.setProperty('--shopping-toolbar-height', `${toolbar.offsetHeight}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(toolbar)
    return () => observer.disconnect()
  }, [tab])

  const openMealIdea = async () => {
    setToolsOpen(false)
    try {
      const recipes = await db.recipes.toArray()
      const names = (list?.items ?? [])
        .filter((item) => !item.checked && !item.haveIt)
        .map((item) => item.name)
      const matches = names.length < 3
        ? []
        : matchByIngredients(recipes, names, { minCoverage: 0.4, limit: 24 })
      setMealIdeas(matches.length ? matches.map((match) => match.recipe) : recipes)
    } catch {
      toast('Could not load meal ideas. Please try again.', { tone: 'error' })
    }
  }

  const regenerate = async () => {
    if (rebuilding) return
    setRebuilding(true)
    setToolsOpen(false)
    try {
      await changeList(async () => {
        const updated = await rebuildGroceryList(weekStart)
        if (!updated) {
          toast('Add a meal to this week’s plan first.')
          return
        }
        toast('List updated from your plan.', { tone: 'success' })
      })
    } finally {
      setRebuilding(false)
    }
  }

  const addItem = async () => {
    const name = newItem.trim()
    if (!name || adding) return
    setAdding(true)
    try {
      const result = await addManualGroceryItem(weekStart, name)
      setNewItem((current) => current === newItem ? '' : current)
      if (result === 'already-listed') toast('Already on your list.')
      else if (result === 'restored') toast('Moved back to your list.', { tone: 'success' })
    } catch {
      toast('Could not add that item. Please try again.', { tone: 'error' })
    } finally {
      setAdding(false)
    }
  }

  const changeList = async (change: () => Promise<unknown>) => {
    try {
      await change()
      return true
    } catch {
      toast('Could not update the list. Please try again.', { tone: 'error' })
      return false
    }
  }

  const checkboxId = (itemId: string) => `${aisleId}-item-${itemId}`

  const toggleItem = async (item: GroceryItem, trigger: HTMLInputElement) => {
    const wasDone = Boolean(item.checked || item.haveIt)
    if (trigger.matches(':focus-visible')) {
      const rows = wasDone ? done : grouped.flatMap(([, group]) => group)
      const index = rows.findIndex((row) => row.id === item.id)
      const next = rows[index + 1] ?? rows[index - 1]
      pendingFocus.current = { trigger, nextId: next ? checkboxId(next.id) : undefined }
    }
    const updated = await changeStatus(
      () => toggleGroceryItem(weekStart, item.id, !wasDone),
      wasDone ? `Put ${item.name} back` : `Checked off ${item.name}`,
    )
    if (!updated && pendingFocus.current?.trigger === trigger) pendingFocus.current = null
  }

  const changeStatus = async (apply: () => ReturnType<typeof toggleGroceryItem>, message: string) => {
    if (!list) return false
    let changed = false
    await changeList(async () => {
      const change = await apply()
      if (!change) return
      changed = true
      setUndo({ kind: 'checkoff', listId: list.id, week: weekStart, message, change })
    })
    return changed
  }

  const jumpTo = (id: string) => {
    const target = document.getElementById(id)
    target?.scrollIntoView({ block: 'start' })
    target?.focus({ preventScroll: true })
  }

  const openDetails = (item: GroceryItem) => setDetail({ week: weekStart, id: item.id })

  const clearDone = () => changeList(async () => {
    const cleared = await clearCheckedItems(weekStart)
    if (cleared.length) setUndo({
      kind: 'transient',
      week: weekStart,
      message: 'Cleared checked items',
      run: async () => {
        const restored = await restoreGroceryStatuses(weekStart, cleared)
        if (restored < cleared.length) toast('Some items changed since they were cleared.')
      },
    })
  })

  const undoAction = async (trigger: HTMLButtonElement) => {
    if (!currentUndo || undoInFlight.current) return
    const keyboard = trigger.matches(':focus-visible')
    undoInFlight.current = true
    setUndoing(true)
    try {
      if (currentUndo.kind === 'checkoff') {
        const restored = await restoreGroceryStatus(weekStart, currentUndo.change, currentUndo.listId)
        if (!restored) toast('This item changed since your last action.')
        else if (keyboard && (document.activeElement === trigger || document.activeElement === document.body)) {
          const { previous, applied } = currentUndo.change
          if (previous.checked || previous.haveIt) setShowCompleted(true)
          setItemFocus({ id: applied.id, undo: { week: weekStart, appliedAt: applied.updatedAt } })
        }
      } else {
        await currentUndo.run()
      }
      setUndo((latest) => latest === currentUndo ? undefined : latest)
    } catch {
      toast('Could not undo that change. Please try again.', { tone: 'error' })
    } finally {
      undoInFlight.current = false
      setUndoing(false)
    }
  }

  if (tab === 'pantry') {
    return (
      <div className="page">
        <header className="page-header">
          <div>
            <h1 className="page-title">Pantry</h1>
          </div>
          <button type="button" className="btn btn-secondary" onClick={() => setTab('list')}>
            <ArrowLeft size={16} aria-hidden="true" /> Grocery list
          </button>
        </header>
        <PantryView />
      </div>
    )
  }

  return (
    <div className="page" ref={pageRef}>
      <header className="page-header">
        <div>
          <h1 className="page-title">Grocery list</h1>
          <p className="page-subtitle">{formatWeekRange(weekStart)}</p>
        </div>
        <button
          type="button"
          className={`btn btn-secondary btn-icon ${styles.toolsToggle}`}
          aria-label="List tools"
          aria-haspopup="dialog"
          onClick={() => setToolsOpen(true)}
        >
          <Ellipsis size={20} aria-hidden="true" />
        </button>
      </header>

      <div className={styles.shoppingToolbar} ref={toolbarRef}>
        <div
          className={styles.listInputs}
          onFocus={() => setEntryFocused(true)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !newItem) return
            event.preventDefault()
            setNewItem('')
            addInput.current?.focus()
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setEntryFocused(false)
          }}
        >
          <form className={styles.addRow} onSubmit={(event) => {
            event.preventDefault()
            if (findItem) openMatch(findItem)
            else if (matches.length === 1) openMatch(matches[0])
            else if (matches.length > 1) matchList.current?.querySelector('button')?.focus()
            else void addItem()
          }}>
            <input
              ref={addInput}
              className="input"
              aria-label="Add or find a grocery item"
              placeholder="Add or find an item"
              enterKeyHint={findItem || matches.length ? 'search' : 'go'}
              autoComplete="off"
              value={newItem}
              onChange={(event) => setNewItem(event.target.value)}
            />
            {newItem ? (
              <button type="button" className="btn btn-ghost btn-icon" aria-label="Clear item entry" onClick={() => {
                setNewItem('')
                addInput.current?.focus()
              }}>
                <X size={17} aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary btn-icon"
              aria-label={findItem ? `Find ${findItem.name} on the list` : 'Add item'}
              disabled={!newItem.trim() || adding}
              onClick={() => { if (findItem) openMatch(findItem); else void addItem() }}
              onPointerDown={(event) => {
                if (document.activeElement === addInput.current) event.preventDefault()
              }}
            >
              {findItem ? <Search size={20} aria-hidden="true" /> : <Plus size={20} aria-hidden="true" />}
            </button>
          </form>
          {matches.length ? (
            <ul ref={matchList} className={styles.matches} aria-label="On your list">
              {matches.map((item) => (
                <li key={item.id}>
                  <button type="button" onPointerDown={(event) => event.preventDefault()} onClick={() => openMatch(item)}>
                    <span>{item.name}</span>
                    <small>{item.checked || item.haveIt ? 'Done' : item.pantryStaple && item.haveIt !== false ? 'Check pantry' : item.category}</small>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <span className="sr-only" id={undoDescriptionId} role="status">{currentUndo?.message ?? ''}</span>
        {total || currentUndo ? (
          <div className={styles.shoppingBar}>
            {total ? (
              <div className={styles.progress}>
                <strong>
                  {remaining ? `${remaining} left` : (
                    <>
                      <img src={uiArtwork.complete} alt="" width={20} height={20} />
                      List complete!
                    </>
                  )}
                </strong>
                <progress max={total} value={total - remaining} aria-label="Items completed" />
              </div>
            ) : null}
            {grouped.length + Number(Boolean(pantryChecks.length)) > 1 ? (
              <div className={styles.aislePicker}>
                <select
                  className="input"
                  aria-label="Jump to aisle"
                  value=""
                  onChange={(event) => jumpTo(event.target.value)}
                >
                  <option value="" disabled>Aisles</option>
                  {grouped.map(([category], index) => (
                    <option key={category} value={`${aisleId}-${index}`}>{category}</option>
                  ))}
                  {pantryChecks.length ? <option value={`${aisleId}-pantry`}>Check pantry</option> : null}
                </select>
                <ChevronDown size={16} aria-hidden="true" />
              </div>
            ) : null}
            {currentUndo ? (
              <button
                ref={undoButton}
                type="button"
                aria-describedby={undoDescriptionId}
                disabled={undoing}
                className={`btn btn-ghost ${styles.undoButton}`}
                onClick={(event) => void undoAction(event.currentTarget)}
              >
                <Undo2 size={16} aria-hidden="true" /> Undo
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {observedList === null || (list && !total) ? (
        <EmptyState
          title={allArchived ? 'All caught up' : 'No list yet'}
          illustration={allArchived ? uiArtwork.complete : uiArtwork.shop}
          description={allArchived ? 'You’ve cleared the checked items for this week.' : 'Add an item or build the list from your meal plan.'}
        >
          <button type="button" className="btn btn-primary" disabled={rebuilding} onClick={() => void regenerate()}>
            <RefreshCw size={17} aria-hidden="true" />
            {rebuilding ? 'Updating…' : allArchived ? 'Update from plan' : 'Build from plan'}
          </button>
          <Link to={`/plan/${weekStart}`} className="btn btn-secondary">
            Open the planner
          </Link>
        </EmptyState>
      ) : null}

      {grouped.map(([category, categoryItems], index) => (
        <section key={category} className="print-block" data-shopping-aisle={category}>
          <h2 id={`${aisleId}-${index}`} tabIndex={-1} className={styles.categoryTitle}>
            {category}
          </h2>
          <ul className={styles.list}>
            {categoryItems.map((item) => (
              <GroceryRow
                key={item.id}
                item={item}
                checkboxId={checkboxId(item.id)}
                onToggle={(trigger) => void toggleItem(item, trigger)}
                onDetails={() => openDetails(item)}
              />
            ))}
          </ul>
        </section>
      ))}

      {pantryChecks.length ? (
        <section className={styles.pantrySection}>
          <h2 id={`${aisleId}-pantry`} tabIndex={-1} className={styles.pantryTitle}>Check the pantry</h2>
          <ul className={styles.pantryList}>
            {pantryChecks.map((item) => (
              <li key={item.id} id={checkboxId(item.id)} tabIndex={-1} className={styles.pantryRow}>
                <span className={styles.pantryName}>
                  {shoppingQuantityLabel(item)} {item.name}
                </span>
                <span className="row-tight">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void changeStatus(
                      () => setPantryDecision(weekStart, item.id, true),
                      `Already have ${item.name}`,
                    )}
                  >
                    Have it
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void changeStatus(
                      () => setPantryDecision(weekStart, item.id, false),
                      `Moved ${item.name} to your list`,
                    )}
                  >
                    Need it
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {done.length ? (
        <section className={styles.completed}>
          <button
            type="button"
            className={styles.completedToggle}
            onClick={() => setShowCompleted((open) => !open)}
            aria-expanded={showCompleted}
          >
            <ChevronDown size={16} aria-hidden="true" /> Done ({done.length})
          </button>
          {showCompleted ? (
            <>
              <ul className={styles.list}>
                {done.map((item) => (
                  <GroceryRow
                    key={item.id}
                    item={item}
                    checkboxId={checkboxId(item.id)}
                    onToggle={(trigger) => void toggleItem(item, trigger)}
                    onDetails={() => openDetails(item)}
                  />
                ))}
              </ul>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void clearDone()}>
                <Trash2 size={15} aria-hidden="true" /> Clear checked items
              </button>
            </>
          ) : null}
        </section>
      ) : null}

      <Modal open={toolsOpen} title="List tools" onClose={() => setToolsOpen(false)}>
        <div className={styles.toolBody}>
          <div className="row-tight">
            <button type="button" className="btn btn-secondary" disabled={rebuilding} onClick={() => void regenerate()}>
              <RefreshCw size={18} aria-hidden="true" /> Update from plan
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void openMealIdea()}
            >
              <Dices size={17} aria-hidden="true" /> Meal idea
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setToolsOpen(false)
                setShareOpen(true)
              }}
              disabled={!total}
            >
              <Share2 size={18} aria-hidden="true" /> Share list
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setToolsOpen(false)
                setTab('pantry')
              }}
            >
              Pantry
            </button>

          </div>

          {extras.length ? (
            <section className={styles.extras} aria-label="Recipes added to this list">
              <span className={styles.extrasLabel}>Also shopping for</span>
              <ul className={styles.extrasList}>
                {extras.map((extra) => (
                  <li key={extra.recipeId} className={styles.extraChip}>
                    <Link to={`/recipes/${extra.recipeId}`} className={styles.extraName}>
                      {extra.recipeTitle}
                      {extra.servings ? <span className="faint"> · {extra.servings} servings</span> : null}
                    </Link>
                    <button
                      type="button"
                      className={styles.extraRemove}
                      onClick={() => void changeList(() => removeRecipeFromGroceryList(weekStart, extra.recipeId))}
                      aria-label={`Take ${extra.recipeTitle} off the list`}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {toolsOpen && total ? <CostPanel items={activeItems} currency={settings.currency} /> : null}
        </div>
      </Modal>

      {selectedItem ? (
        <GroceryItemDetails
          key={selectedItem.id}
          item={selectedItem}
          onClose={() => setDetail(undefined)}
          onSave={(patch) => setGroceryItemDetails(weekStart, selectedItem.id, patch)}
          onRemove={async () => {
            const removed = await removeGroceryItem(weekStart, selectedItem.id)
            if (!removed) return
            setUndo({
              kind: 'transient',
              week: weekStart,
              message: `Removed ${selectedItem.name}`,
              run: () => restoreGroceryItems(weekStart, [removed]),
            })
          }}
        />
      ) : null}

      <SurpriseSheet
        open={Boolean(mealIdeas)}
        pool={mealIdeas ?? []}
        poolLabel="what you are already buying"
        onClose={() => setMealIdeas(undefined)}
      />

      {list && shareOpen ? (
        <ShareGroceryDialog
          open={shareOpen}
          list={list}
          onClose={() => setShareOpen(false)}
        />
      ) : null}
    </div>
  )
}

function GroceryRow({
  item,
  checkboxId,
  onToggle,
  onDetails,
}: {
  item: GroceryItem
  checkboxId: string
  onToggle: (trigger: HTMLInputElement) => void
  onDetails: () => void
}) {
  const done = Boolean(item.checked || item.haveIt)
  const quantity = shoppingQuantityLabel(item)
  return (
    <li className={styles.row} data-shopping-item={item.id}>
      <label className={styles.check}>
        <input
          id={checkboxId}
          type="checkbox"
          checked={done}
          onChange={(event) => onToggle(event.currentTarget)}
          className={styles.checkbox}
        />
        <span className={done ? styles.struck : undefined}>
          {item.name}
          {item.optional ? <small className="muted"> (optional)</small> : null}
          {item.haveIt ? <small className={styles.owned}>Already have it</small> : null}
          {!done && item.quantityReview && !item.quantityOverride ? (
            <small className={styles.owned}>
              {remainingGroceryQuantities(item.quantities, item.quantityReview.covered) ? 'More needed' : 'Check amount'}
            </small>
          ) : null}
        </span>
        {quantity ? <span className={styles.quantity}>{quantity}</span> : null}
      </label>
      <button
        type="button"
        className={styles.itemDetails}
        aria-label={`Details for ${item.name}`}
        aria-haspopup="dialog"
        onClick={onDetails}
      >
        <Ellipsis size={20} aria-hidden="true" />
      </button>
    </li>
  )
}

function normalizeSearch(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
}
