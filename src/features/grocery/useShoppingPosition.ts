import { useLayoutEffect, type RefObject } from 'react'
import { useLocation } from 'react-router-dom'

interface ShoppingPosition {
  entry: string
  documentStart: number
  week: string
  aisle: string
  nearbyAisles?: string[]
  item: string
  offset: number
}

const STORAGE_KEY = 'mealhelp.shoppingPosition'
const AISLE = '[data-shopping-aisle]'
const ROW = '[data-shopping-item]'

/** Recover the visible shopping row when this browser entry is reloaded. */
export function useShoppingPosition(
  week: string,
  ready: boolean,
  pageRef: RefObject<HTMLDivElement | null>,
  toolbarRef: RefObject<HTMLDivElement | null>,
): void {
  const { key: entry } = useLocation()

  useLayoutEffect(() => {
    const page = pageRef.current
    const toolbar = toolbarRef.current
    if (!ready || !page || !toolbar) return

    const store = (position: ShoppingPosition | null) => {
      try {
        if (position) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(position))
        else sessionStorage.removeItem(STORAGE_KEY)
      } catch {
        // The checklist still works if the browser restricts storage.
      }
    }

    const save = () => {
      const toolbarBounds = toolbar.getBoundingClientRect()
      const row = toolbarBounds.top <= 0 ? [...page.querySelectorAll<HTMLElement>(`${AISLE} ${ROW}`)].find((item) => {
        const { top, bottom } = item.getBoundingClientRect()
        return top >= toolbarBounds.bottom && bottom <= window.innerHeight
      }) : undefined
      const aisle = row?.closest<HTMLElement>(AISLE)?.dataset.shoppingAisle
      const item = row?.dataset.shoppingItem
      const aisles = [...page.querySelectorAll<HTMLElement>(AISLE)]
        .map((section) => section.dataset.shoppingAisle ?? '')
      const index = aisle ? aisles.indexOf(aisle) : -1
      store(row && aisle && item ? {
        entry,
        documentStart: performance.timeOrigin,
        week,
        aisle,
        nearbyAisles: [...aisles.slice(index + 1), ...aisles.slice(0, index).reverse()],
        item,
        offset: row.getBoundingClientRect().top - toolbarBounds.bottom,
      } : null)
    }

    let saved: ShoppingPosition | null = null
    try {
      saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as ShoppingPosition | null
    } catch {
      // Ignore unavailable storage or a malformed snapshot.
    }
    // Same entry after a document reload, not a fresh visit or in-app Back.
    const resume = saved?.entry === entry && saved.week === week &&
      saved.documentStart !== performance.timeOrigin && Number.isFinite(saved.offset) ? saved : null
    const frame = resume ? requestAnimationFrame(() => {
      const sections = [...page.querySelectorAll<HTMLElement>(AISLE)]
      const byAisle = new Map(sections.map((section) => [section.dataset.shoppingAisle, section]))
      const aisle = byAisle.get(resume.aisle)
      // An aisle can disappear while the tab is interrupted. Continue forward
      // through the remaining aisles, then fall back to the nearest earlier one.
      const nearby = Array.isArray(resume.nearbyAisles)
        ? resume.nearbyAisles.map((name) => byAisle.get(name)).find(Boolean)
        : undefined
      const item = [...(aisle?.querySelectorAll<HTMLElement>(ROW) ?? [])].find(
        (row) => row.dataset.shoppingItem === resume.item,
      )
      const target = item ?? (aisle ?? nearby)?.querySelector('h2')
      if (target) {
        const offset = item ? Math.max(0, Math.min(resume.offset, 64)) : 8
        window.scrollBy(0, target.getBoundingClientRect().top - toolbar.offsetHeight - offset)
      }
      store(null)
    }) : undefined

    const saveWhenHidden = () => {
      if (document.visibilityState === 'hidden') save()
    }
    window.addEventListener('pagehide', save)
    document.addEventListener('visibilitychange', saveWhenHidden)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      window.removeEventListener('pagehide', save)
      document.removeEventListener('visibilitychange', saveWhenHidden)
    }
  }, [entry, week, ready, pageRef, toolbarRef])
}
