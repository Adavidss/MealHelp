import type { GroceryStatusChange } from '@/db/grocery'

const KEY = 'mealhelp.checkoffUndo'

export interface CheckoffUndo {
  kind: 'checkoff'
  listId: string
  week: string
  message: string
  change: GroceryStatusChange
}

export function readCheckoffUndo(): CheckoffUndo | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as CheckoffUndo | null
    if (saved?.kind === 'checkoff' &&
      typeof saved.listId === 'string' && typeof saved.week === 'string' && typeof saved.message === 'string' &&
      typeof saved.change?.applied?.id === 'string' && typeof saved.change.applied.updatedAt === 'string' &&
      typeof saved.change.applied.checked === 'boolean' && typeof saved.change.previous?.checked === 'boolean') {
      return saved
    }
  } catch {
    // An unavailable or invalid record leaves the normal in-memory undo.
  }
  return undefined
}

export function writeCheckoffUndo(undo: CheckoffUndo | undefined): void {
  try {
    if (undo) sessionStorage.setItem(KEY, JSON.stringify(undo))
    else sessionStorage.removeItem(KEY)
  } catch {
    // An unavailable record leaves the normal in-memory undo.
  }
}
