import { useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  Activity,
  BookOpen,
  History as HistoryIcon,
  ChevronLeft,
  ChevronRight,
  CopyPlus,
  Ellipsis,
  Printer,
  ShoppingCart,
  Sparkles,
  Zap,
} from 'lucide-react'
import { useSettings } from '@/app/SettingsContext'
import { useQuickPlan } from '@/app/QuickPlanContext'
import { copyWeek, movePlannedMeal } from '@/db/plans'
import { rebuildGroceryList } from '@/db/grocery'
import type { MealSlotConfig } from '@/models'
import { addDays, formatWeekRange, isISODate, startOfWeek, todayISO } from '@/utils/date'
import { Modal } from '@/components/common/Modal'
import { useToast } from '@/components/common/Toast'
import { useSectionTab } from '@/app/useSectionTab'
import { HistoryView } from '@/features/history/HistoryPage'
import { NutritionView } from '@/features/nutrition/NutritionView'
import { AddMealDialog } from './AddMealDialog'
import { MealActionsDialog } from './MealActionsDialog'
import { PlanRail } from './PlanRail'
import { WeekBoard } from './WeekBoard'
import { usePlannerWeek } from './usePlannerWeek'
import styles from './PlannerPage.module.css'

const PLAN_TABS = ['week', 'nutrition', 'history'] as const
type PlanTab = (typeof PLAN_TABS)[number]

export function PlannerPage() {
  const { weekStart: weekParam } = useParams<{ weekStart: string }>()
  const navigate = useNavigate()
  const { settings } = useSettings()
  const { toast } = useToast()
  const { planMeal } = useQuickPlan()

  const weekStart = isISODate(weekParam) ? weekParam : startOfWeek(todayISO(), settings.weekStartsOn)
  const week = usePlannerWeek(weekStart)
  const [tab, setTab] = useSectionTab<PlanTab>(PLAN_TABS, 'week')

  const [adding, setAdding] = useState<{ date: string; slot: MealSlotConfig } | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = week.meals.find((meal) => meal.id === selectedId) ?? null
  const [openingGroceries, setOpeningGroceries] = useState(false)
  const [planToolsOpen, setPlanToolsOpen] = useState(false)
  const [ideasOpen, setIdeasOpen] = useState(false)

  const mealSlots = settings.mealSlots

  const usedRecipeIds = useMemo(
    () =>
      week.meals
        .filter((meal) => meal.kind === 'recipe' && meal.recipeId)
        .map((meal) => meal.recipeId as string),
    [week.meals],
  )

  const weekRecipes = useMemo(
    () =>
      usedRecipeIds
        .map((id) => week.recipesById.get(id))
        .filter((recipe): recipe is NonNullable<typeof recipe> => Boolean(recipe)),
    [usedRecipeIds, week.recipesById],
  )

  const summary = useMemo(() => {
    const cooking = week.meals.filter((meal) => meal.kind === 'recipe').length
    const leftovers = week.meals.filter((meal) => meal.kind === 'leftover').length
    const out = week.meals.filter((meal) => meal.kind === 'eating-out').length
    return { planned: week.meals.length, cooking, leftovers, out }
  }, [week.meals])

  const today = todayISO()

  const openGroceryList = async () => {
    if (openingGroceries) return
    setOpeningGroceries(true)
    try {
      await rebuildGroceryList(weekStart)
      navigate(`/grocery?week=${weekStart}`)
    } catch {
      toast('Could not open this week’s grocery list. Try again.', { tone: 'error' })
    } finally {
      setOpeningGroceries(false)
    }
  }

  const copyLastWeek = async () => {
    const previous = addDays(weekStart, -7)
    try {
      const copied = await copyWeek(previous, weekStart, mealSlots)
      toast(
        copied
          ? `Copied ${copied} meal${copied === 1 ? '' : 's'} into empty slots.`
          : 'No meals from last week fit the empty slots.',
        { tone: copied ? 'success' : 'default' },
      )
    } catch {
      toast('Could not copy last week. Try again.', { tone: 'error' })
    }
  }

  if (week.loading) {
    return (
      <div className="page">
        <p className="muted">Loading your week…</p>
      </div>
    )
  }

  if (tab !== 'week') {
    return (
      <div className="page">
        <header className="page-header">
          <div>
            <h1 className="page-title">{tab === 'history' ? 'History' : 'Nutrition'}</h1>
            <p className="page-subtitle">
              {tab === 'history'
                ? 'What you cooked, and what worked'
                : 'What the week adds up to, per day'}
            </p>
          </div>
          <button type="button" className="btn btn-secondary" onClick={() => setTab('week')}>← Week</button>
        </header>
        {tab === 'history' ? <HistoryView /> : <NutritionView />}
      </div>
    )
  }

  return (
    <div className="page">
      <header className={`page-header ${styles.weekHeader}`}>
        <div>
          <h1 className="page-title">{formatWeekRange(weekStart)}</h1>
          <p className="page-subtitle">
            {summary.planned === 0
              ? 'Nothing planned yet'
              : `${summary.cooking} cooking · ${summary.leftovers} leftover${
                  summary.leftovers === 1 ? '' : 's'
                }${summary.out ? ` · ${summary.out} out` : ''}`}
          </p>
        </div>
        <div className={styles.weekNav}>
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            onClick={() => navigate(`/plan/${addDays(weekStart, -7)}`)}
            aria-label="Previous week"
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          {/* Only worth a control when it would go somewhere: on this week it
              was a button that did nothing, taking a row of a phone screen. */}
          {weekStart === startOfWeek(today, settings.weekStartsOn) ? null : (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => navigate(`/plan/${startOfWeek(today, settings.weekStartsOn)}`)}
            >
              This week
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            onClick={() => navigate(`/plan/${addDays(weekStart, 7)}`)}
            aria-label="Next week"
          >
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className={styles.actionBar}>
        <button
          type="button"
          className={`btn ${summary.planned ? 'btn-primary' : 'btn-secondary'}`}
          onClick={() => void openGroceryList()}
          disabled={openingGroceries}
        >
          <ShoppingCart size={17} aria-hidden="true" />
          Grocery list
        </button>
        <Link to={`/plan-week?week=${weekStart}&quick=1`} className={`btn ${summary.planned ? 'btn-secondary' : 'btn-primary'}`}>
          <Zap size={17} aria-hidden="true" />
          Auto-plan
        </Link>
        <button
          type="button"
          className="btn btn-secondary btn-icon"
          aria-label="Plan tools"
          aria-haspopup="dialog"
          onClick={() => setPlanToolsOpen(true)}
        >
          <Ellipsis size={20} aria-hidden="true" />
        </button>
      </div>

      {planToolsOpen ? (
        <Modal open title="Plan tools" onClose={() => setPlanToolsOpen(false)}>
          <div className={styles.planTools}>
            <Link to={`/plan-week?week=${weekStart}`} className="btn btn-secondary">
              <Sparkles size={17} aria-hidden="true" /> Customise plan
            </Link>
            <button type="button" className="btn btn-secondary" onClick={() => {
              setPlanToolsOpen(false)
              setIdeasOpen(true)
            }}>
              <BookOpen size={17} aria-hidden="true" /> Recipe ideas
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => {
              setPlanToolsOpen(false)
              void copyLastWeek()
            }}>
              <CopyPlus size={17} aria-hidden="true" />
              Copy last week
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => {
              setPlanToolsOpen(false)
              setTab('nutrition')
            }}>
              <Activity size={17} aria-hidden="true" /> Nutrition
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => {
              setPlanToolsOpen(false)
              setTab('history')
            }}>
              <HistoryIcon size={17} aria-hidden="true" /> History
            </button>
            <Link to={`/print/${weekStart}`} className="btn btn-secondary">
              <Printer size={17} aria-hidden="true" />
              Print plan
            </Link>
          </div>
        </Modal>
      ) : null}

      <div className={styles.boardMain}>
        <WeekBoard
          dates={week.dates}
          mealsByDate={week.mealsByDate}
          recipesById={week.recipesById}
          slots={mealSlots}
          today={today}
          onAdd={(date, slot) => setAdding({ date, slot })}
          onOpenMeal={(meal) => setSelectedId(meal.id)}
          onMove={(mealId, date, slot) => void movePlannedMeal(mealId, date, slot.type, slot.id)}
        />
      </div>

      {ideasOpen ? (
        <Modal open title="Recipe ideas" onClose={() => setIdeasOpen(false)}>
          <PlanRail usedRecipeIds={usedRecipeIds} onPick={(recipe) => {
            setIdeasOpen(false)
            planMeal(recipe)
          }} />
        </Modal>
      ) : null}

      {adding ? (
        <AddMealDialog
          open
          weekStart={weekStart}
          date={adding.date}
          slot={adding.slot}
          leftovers={week.leftovers}
          usedRecipeIds={usedRecipeIds}
          weekRecipes={weekRecipes}
          defaultServings={settings.defaultServings}
          onClose={() => setAdding(null)}
        />
      ) : null}

      <MealActionsDialog
        open={Boolean(selected)}
        meal={selected}
        recipe={selected?.recipeId ? week.recipesById.get(selected.recipeId) : undefined}
        dates={week.dates}
        onClose={() => setSelectedId(null)}
      />
    </div>
  )
}
