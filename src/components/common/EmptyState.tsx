import type { ReactNode } from 'react'

interface EmptyStateProps {
  title: string
  description?: string
  illustration?: string
  children?: ReactNode
}

/** Empty screens are a place to start, not a dead end. */
export function EmptyState({ title, description, illustration, children }: EmptyStateProps) {
  return (
    <div className="empty">
      {illustration ? <img className="empty-illustration" src={illustration} alt="" width={72} height={72} /> : null}
      <p className="empty-title">{title}</p>
      {description ? <p>{description}</p> : null}
      {children ? <div className="empty-actions">{children}</div> : null}
    </div>
  )
}
