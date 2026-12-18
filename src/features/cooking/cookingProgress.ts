/**
 * Where you had got to.
 *
 * Cooking is the one time a phone is most likely to be put down, locked,
 * splashed, or taken over by a timer app — and the one time losing your place
 * matters most, because the pot does not go back to the start with you. Step,
 * ticked ingredients and how much you are making are kept for the cooking session,
 * until the meal is finished or the day is over.
 */

const KEY = 'mealhelp.cooking'

/** Nobody is still on step four of last night's dinner. */
const KEEP_MS = 12 * 60 * 60 * 1000

export interface CookingProgress {
  step: number
  checked: string[]
  servings?: number
  eventId?: string
  at: number
}

type Stored = Record<string, CookingProgress>

function read(): Stored {
  try {
    const raw = localStorage.getItem(KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : undefined
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Stored : {}
  } catch {
    return {}
  }
}

function write(value: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(value))
  } catch {
    // Private mode: progress lasts as long as the screen stays open.
  }
}

export function readCookingProgress(sessionKey: string): CookingProgress | undefined {
  const progress = read()[sessionKey]
  if (!progress || !Number.isInteger(progress.step) || progress.step < 0 ||
    !Array.isArray(progress.checked) || !Number.isFinite(progress.at) || Date.now() - progress.at > KEEP_MS) {
    return undefined
  }
  const servings = progress.servings
  return {
    ...progress,
    servings: servings !== undefined && Number.isFinite(servings) && servings > 0 ? servings : undefined,
    eventId: typeof progress.eventId === 'string' && progress.eventId.startsWith('cook_') ? progress.eventId : undefined,
    checked: progress.checked.filter((id) => typeof id === 'string'),
  }
}

export function saveCookingProgress(
  sessionKey: string,
  progress: Omit<CookingProgress, 'at'>,
): void {
  const stored = read()
  stored[sessionKey] = { ...progress, at: Date.now() }
  write(stored)
}

export function clearCookingProgress(sessionKey: string): void {
  const stored = read()
  if (!(sessionKey in stored)) return
  delete stored[sessionKey]
  write(stored)
}
