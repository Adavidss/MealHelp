import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowRight, BookOpen, ChefHat, Ellipsis, Plus, Refrigerator } from 'lucide-react'
import { useSettings } from '@/app/SettingsContext'
import { uiArtwork } from '@/components/common/uiArtwork'
import { db } from '@/db/database'
import { mealTitle } from '@/features/planner/mealTitle'
import { SyncNotice } from '@/features/sharing/SyncNotice'
import { addDays, formatWeekRange, monthDay, relativeDayLabel, startOfWeek, todayISO } from '@/utils/date'
import styles from './HomePage.module.css'

export function HomePage() {
  const { settings } = useSettings()
  const today = todayISO()
  const weekStart = startOfWeek(today, settings.weekStartsOn)
  const data = useLiveQuery(() => db.transaction('r', [db.plannedMeals, db.recipes, db.cookEvents], async () => {
    const meals = (await db.plannedMeals.where('date').between(today, addDays(today, 6), true, true).toArray())
      .filter((meal) => meal.kind !== 'skip')
      .sort((a, b) => a.date.localeCompare(b.date) || (a.order ?? 0) - (b.order ?? 0))
    const recipeIds = [...new Set(meals.flatMap((meal) => meal.recipeId ? [meal.recipeId] : []))]
    const recipes = await db.recipes.bulkGet(recipeIds)
    const leftovers = await db.cookEvents.orderBy('date').reverse().filter((event) => event.remainingServings > 0).limit(6).toArray()
    return {
      today: meals.filter((meal) => meal.date === today),
      upcoming: meals.filter((meal) => meal.date > today).slice(0, 6),
      recipes,
      leftovers,
      hasRecipes: await db.recipes.count() > 0,
    }
  }), [today])
  const recipes = new Map(data?.recipes.flatMap((recipe) => recipe ? [[recipe.id, recipe] as const] : []))

  return (
    <div className={`page ${styles.home}`}>
      <header className="page-header">
        <div>
          <h1 className="page-title">Today</h1>
          <p className="page-subtitle">{monthDay(today)}</p>
        </div>
        <Link to="/more" className="btn btn-secondary btn-icon" aria-label="More and settings">
          <Ellipsis size={20} aria-hidden="true" />
        </Link>
      </header>

      <SyncNotice />

      <section className={styles.today} aria-label="Meals today">
        {!data ? (
          <p className="muted" role="status">Loading today’s meals…</p>
        ) : data.today.length ? (
          <ul className={styles.meals}>
            {data.today.map((meal) => {
              const recipe = meal.recipeId ? recipes.get(meal.recipeId) : undefined
              return (
                <li key={meal.id} className={styles.meal}>
                  <div>
                    <p className={styles.mealType}>{meal.kind === 'leftover' ? 'Leftovers' : meal.mealType}</p>
                    <h2>{recipe ? <Link to={`/recipes/${recipe.id}`}>{recipe.title}</Link> : mealTitle(meal)}</h2>
                  </div>
                  {recipe && meal.kind === 'recipe' ? (
                    <Link
                      to={`/recipes/${recipe.id}/cook?${new URLSearchParams({
                        servings: String(meal.servings ?? recipe.servings ?? settings.defaultServings),
                        plannedMeal: meal.id,
                      })}`}
                      className="btn btn-primary"
                    >
                      <ChefHat size={17} aria-hidden="true" /> Cook
                    </Link>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : (
          <div className={styles.empty}>
            <h2>{data.hasRecipes ? 'Nothing planned today' : 'Start with a recipe'}</h2>
            <p>{data.hasRecipes ? 'Pick a recipe or add a meal to your week.' : 'Save a recipe you already make, or try one from the starter library.'}</p>
            <Link to={data.hasRecipes ? '/recipes' : '/recipes?add=1'} className="btn btn-primary">
              {data.hasRecipes ? <BookOpen size={17} aria-hidden="true" /> : <Plus size={17} aria-hidden="true" />}
              {data.hasRecipes ? 'Pick a recipe' : 'Add a recipe'}
            </Link>
          </div>
        )}
      </section>

      <div className={styles.shortcuts}>
        <Link to={`/plan/${weekStart}`}>
          <img src={uiArtwork.plan} alt="" width={36} height={36} />
          <span><strong>Plan this week</strong><small>{formatWeekRange(weekStart)}</small></span>
          <ArrowRight size={16} aria-hidden="true" />
        </Link>
        <Link to={`/grocery?week=${weekStart}`}>
          <img src={uiArtwork.shop} alt="" width={36} height={36} />
          <span><strong>Open shopping list</strong><small>{formatWeekRange(weekStart)}</small></span>
          <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </div>

      {data?.upcoming.length ? (
        <section>
          <h2 className={styles.sectionTitle}>Coming up</h2>
          <ul className={styles.agenda}>
            {data.upcoming.map((meal) => {
              const recipe = meal.recipeId ? recipes.get(meal.recipeId) : undefined
              const title = mealTitle(meal, recipe)
              return (
                <li key={meal.id}>
                  <span>{relativeDayLabel(meal.date, today)}</span>
                  {recipe ? <Link to={`/recipes/${recipe.id}`}>{title}</Link> : <strong>{title}</strong>}
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}

      {data?.leftovers.length ? (
        <details className={styles.fridge}>
          <summary><Refrigerator size={17} aria-hidden="true" /> In the fridge</summary>
          <ul className={styles.agenda}>
            {data.leftovers.map((event) => (
              <li key={event.id}>
                <span>{event.remainingServings} {event.remainingServings === 1 ? 'serving' : 'servings'}</span>
                <Link to={`/recipes/${event.recipeId}`}>{event.recipeTitle}</Link>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}
