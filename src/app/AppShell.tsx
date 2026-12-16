import { Suspense } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import {
  BookOpen,
  CalendarDays,
  ChefHat,
  Ellipsis,
  Home,
  ShoppingCart,
} from 'lucide-react'
import { ErrorBoundary } from '@/components/common/ErrorBoundary'
import { useHouseholdSync } from '@/services/sync/useHouseholdSync'
import { useResumeLastPlace } from './useResumeLastPlace'
import { useStoragePersistence } from '@/services/storage/useStoragePersistence'
import { UpdatePrompt } from '@/components/common/UpdatePrompt'
import { TimerBar } from '@/features/cooking/TimerBar'
import styles from './AppShell.module.css'

interface NavItem {
  to: string
  label: string
  icon: typeof Home
  end?: boolean
}

const PRIMARY_NAV: NavItem[] = [
  { to: '/', label: 'Today', icon: Home, end: true },
  { to: '/recipes', label: 'Recipes', icon: BookOpen },
  { to: '/plan', label: 'Plan', icon: CalendarDays },
  { to: '/grocery', label: 'Shop', icon: ShoppingCart },
]

const DESKTOP_NAV = [...PRIMARY_NAV, { to: '/more', label: 'More', icon: Ellipsis }]

/**
 * Cooking mode and the print sheet take over the screen: navigation would only
 * be something to hit by accident with wet hands, or ink on the page.
 */
function isImmersive(pathname: string): boolean {
  return /\/cook$/.test(pathname) || /\/print$/.test(pathname) || pathname.startsWith('/print')
}

export function AppShell() {
  const location = useLocation()
  const immersive = isImmersive(location.pathname)
  // Before the hook order matters: a linked household catches up on open.
  useHouseholdSync()
  // A recipe left open on a phone that was put down is still open.
  useResumeLastPlace()
  // And the browser is asked to keep all of it, once there is some of it.
  useStoragePersistence()

  if (immersive) {
    return (
      <>
        <ErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<p className="muted">Loading…</p>}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
        <UpdatePrompt />
      </>
    )
  }

  return (
    <div className={styles.shell}>
      <a className={styles.skipLink} href="#main" onClick={(event) => {
        event.preventDefault()
        document.getElementById('main')?.focus()
      }}>
        Skip to content
      </a>

      <aside className={styles.sidebar}>
        <div className={styles.brand}>
          <ChefHat size={22} aria-hidden="true" />
          <span>MealHelp</span>
        </div>
        <nav aria-label="Main">
          <ul className={styles.sidebarList}>
            {DESKTOP_NAV.map(
              (item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    end={item.end}
                    className={({ isActive }) =>
                      isActive ? `${styles.sidebarLink} ${styles.active}` : styles.sidebarLink
                    }
                  >
                    <item.icon size={18} aria-hidden="true" />
                    {item.label}
                  </NavLink>
                </li>
              ),
            )}
          </ul>
        </nav>
      </aside>

      <main id="main" tabIndex={-1} className={styles.main}>
        {/* Scoped to the page so a failing screen keeps the navigation below
            it usable, instead of taking the whole app down — and so a screen
            still being fetched does not take the navigation with it. */}
        <ErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<p className="muted">Loading…</p>}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </main>

      {/* Whatever is on the hob follows you around the app. */}
      <TimerBar />

      <nav className={styles.tabBar} aria-label="Main">
        <ul className={styles.tabList}>
          {PRIMARY_NAV.map((item) => (
            <li key={item.to}>
              <NavLink
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  isActive ? `${styles.tab} ${styles.tabActive}` : styles.tab
                }
              >
                <item.icon size={21} aria-hidden="true" />
                <span>{item.label}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>

      <UpdatePrompt />
    </div>
  )
}
