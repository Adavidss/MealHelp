import { useMemo, useState } from 'react'
import { Plus, RotateCw, Store, Utensils } from 'lucide-react'
import type { MealSlotConfig, PlannedMeal, Recipe } from '@/models'
import { slotsForDate } from '@/models'
import { MealCard } from '@/components/meal/MealCard'
import { dayName, dayNameShort, monthDay } from '@/utils/date'
import { leftoverGraph } from './leftoverLinks'
import { mealTitle } from './mealTitle'
import styles from './WeekBoard.module.css'

interface WeekBoardProps {
  dates: string[]
  mealsByDate: Map<string, PlannedMeal[]>
  recipesById: Map<string, Recipe>
  slots: MealSlotConfig[]
  today: string
  onAdd: (date: string, slot: MealSlotConfig) => void
  onOpenMeal: (meal: PlannedMeal) => void
  onMove: (mealId: string, date: string, slot: MealSlotConfig) => void
}

export function WeekBoard({
  dates,
  mealsByDate,
  recipesById,
  slots,
  today,
  onAdd,
  onOpenMeal,
  onMove,
}: WeekBoardProps) {
  const [dragging, setDragging] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)

  const allMeals = useMemo(
    () => dates.flatMap((date) => mealsByDate.get(date) ?? []),
    [dates, mealsByDate],
  )
  const graph = useMemo(() => leftoverGraph(allMeals), [allMeals])

  return (
    <ol className={styles.week}>
      {dates.map((date) => {
        const meals = mealsByDate.get(date) ?? []
        const daySlots = slotsForDate(slots, date)
        const onlySlot = daySlots.length === 1 ? daySlots[0] : undefined
        const isToday = date === today
        const isPast = date < today

        return (
          <li
            key={date}
            className={[
              styles.day,
              isToday ? styles.isToday : '',
              isPast ? styles.isPast : '',
              dragOver === date ? styles.dropTarget : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onDragOver={(event) => {
              if (!dragging) return
              event.preventDefault()
              setDragOver(date)
            }}
            onDragLeave={() => setDragOver((current) => (current === date ? null : current))}
            onDrop={() => {
              if (dragging) onMove(dragging, date, slotsForDate(slots, date)[0] ?? slots[0])
              setDragging(null)
              setDragOver(null)
            }}
          >
            <div className={styles.dayHead}>
              <div className={styles.dayHeading}>
                <h3 className={styles.dayName}>{dayName(date)}</h3>
                <span className={styles.dayDate}>{monthDay(date)}</span>
              </div>
              {onlySlot ? (
                <button
                  type="button"
                  className={styles.add}
                  aria-label={`Add ${onlySlot.label.toLowerCase()} for ${dayName(date)}`}
                  onClick={() => onAdd(date, onlySlot)}
                >
                  <Plus size={16} aria-hidden="true" /> Add
                </button>
              ) : null}
            </div>

            {daySlots.map((slot) => {
              /*
               * A meal belongs to the slot whose id it stored. Meals planned
               * before slots existed have none, so they fall back to the first
               * slot of their kind — otherwise an upgrade would empty the week.
               */
              const forType = meals.filter((meal) =>
                meal.slotId
                  ? meal.slotId === slot.id
                  : meal.mealType === slot.type &&
                    daySlots.find((candidate) => candidate.type === meal.mealType)?.id === slot.id,
              )
              if (onlySlot && !forType.length) return null
              return (
                <div key={slot.id} className={styles.group}>
                  {!onlySlot && forType.length > 0 ? (
                    <p className={styles.groupLabel}>{slot.label}</p>
                  ) : null}

                  {forType.map((meal) => {
                    const recipe = meal.recipeId ? recipesById.get(meal.recipeId) : undefined
                    const from = graph.sourceOf.get(meal.id)
                    const feeds = graph.feeds.get(meal.id)

                    if (!recipe) {
                      return (
                        <button
                          type="button"
                          key={meal.id}
                          className={styles.plain}
                          onClick={() => onOpenMeal(meal)}
                        >
                          {meal.kind === 'eating-out' ? (
                            <Store size={16} aria-hidden="true" />
                          ) : (
                            <Utensils size={16} aria-hidden="true" />
                          )}
                          <span>{mealTitle(meal, undefined)}</span>
                        </button>
                      )
                    }

                    return (
                      <div
                        key={meal.id}
                        draggable
                        onDragStart={() => setDragging(meal.id)}
                        onDragEnd={() => {
                          setDragging(null)
                          setDragOver(null)
                        }}
                        className={styles.draggable}
                      >
                        <MealCard
                          recipe={recipe}
                          size="compact"
                          onSelect={() => onOpenMeal(meal)}
                          className={meal.kind === 'leftover' ? styles.leftoverCard : undefined}
                          eyebrow={
                            from ? (
                              <span className={styles.fromLink}>
                                <RotateCw size={11} aria-hidden="true" />
                                From {dayNameShort(from.sourceDate)}
                              </span>
                            ) : undefined
                          }
                        >
                          <p className={styles.slotMeta}>
                            {meal.kind === 'leftover'
                              ? 'Leftovers'
                              : meal.servings
                                ? `Cook ${meal.servings}`
                                : null}
                          </p>
                          {feeds?.length ? (
                            <p className={styles.feedsLine}>
                              <RotateCw size={11} aria-hidden="true" />
                              {/* One day can eat from a session twice — its
                                  lunch and its dinner — and "Feeds Tue, Tue"
                                  reads like a mistake. The useful fact is how
                                  far the batch stretches, so days are named
                                  once. */}
                              Feeds {[...new Set(feeds)].map((fed) => dayNameShort(fed)).join(', ')}
                            </p>
                          ) : null}
                        </MealCard>
                      </div>
                    )
                  })}

                  {!onlySlot ? (
                    <button
                      type="button"
                      className={styles.add}
                      aria-label={`Add ${forType.length ? 'another ' : ''}${slot.label.toLowerCase()} for ${dayName(date)}`}
                      onClick={() => onAdd(date, slot)}
                    >
                      <Plus size={16} aria-hidden="true" />
                      {forType.length ? 'Add another' : `Add ${slot.label.toLowerCase()}`}
                    </button>
                  ) : null}
                </div>
              )
            })}
          </li>
        )
      })}
    </ol>
  )
}
