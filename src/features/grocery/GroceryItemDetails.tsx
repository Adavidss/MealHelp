import { useId, useState } from 'react'
import { Link } from 'react-router-dom'
import { Modal } from '@/components/common/Modal'
import type { GroceryItemDetailsPatch } from '@/db/grocery'
import { GROCERY_CATEGORIES, type GroceryCategory, type GroceryItem } from '@/models'
import { parseShoppingQuantity, shoppingQuantityLabel } from '@/services/groceryAggregator/shoppingQuantity'
import styles from './GroceryPage.module.css'

interface GroceryItemDetailsProps {
  item: GroceryItem
  onSave: (patch: GroceryItemDetailsPatch) => Promise<void>
  onRemove: () => Promise<void>
  onClose: () => void
}

export function GroceryItemDetails({ item, onSave, onRemove, onClose }: GroceryItemDetailsProps) {
  const formId = useId()
  const [original] = useState(() => ({ quantity: shoppingQuantityLabel(item), category: item.category }))
  const [quantity, setQuantity] = useState(original.quantity)
  const [category, setCategory] = useState(original.category)
  const [resetQuantity, setResetQuantity] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const quantityChanged = quantity.trim() !== original.quantity
  const categoryChanged = category !== original.category
  const hasChanges = quantityChanged || resetQuantity || categoryChanged
  const sources = [...new Map(item.sources.map((source) =>
    [JSON.stringify([source.recipeId, source.recipeTitle, source.originalText]), source],
  )).entries()]

  const update = async (action: () => Promise<void>) => {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await action()
      onClose()
    } catch {
      setError('Could not update this item. Try again.')
    } finally {
      setSaving(false)
    }
  }

  const save = () => update(() => onSave({
    category: categoryChanged ? category : undefined,
    quantityOverride: resetQuantity ? null : quantityChanged ? parseShoppingQuantity(quantity) : undefined,
  }))

  return (
    <Modal
      open
      title={item.name}
      onClose={onClose}
      footer={(
        <>
          <button className="btn btn-ghost" type="button" disabled={saving} onClick={() => void update(onRemove)}>
            Remove item
          </button>
          <button className="btn btn-primary" type="submit" form={formId} disabled={saving || !hasChanges}>
            Save
          </button>
        </>
      )}
    >
      <form id={formId} className={styles.details} onSubmit={(event) => {
        event.preventDefault()
        if (hasChanges) void save()
      }}>
        <div className={styles.detailFields}>
          <label>
            Quantity
            <input
              className="input"
              value={quantity}
              onChange={(event) => {
                setQuantity(event.target.value)
                setResetQuantity(false)
              }}
              placeholder="e.g. 2 lb"
              enterKeyHint="done"
              readOnly={saving}
            />
          </label>
          <label>
            Aisle
            <select
              className="select"
              value={category}
              onChange={(event) => setCategory(event.target.value as GroceryCategory)}
              disabled={saving}
            >
              {GROCERY_CATEGORIES.map((aisle) => <option key={aisle}>{aisle}</option>)}
            </select>
          </label>
        </div>
        {item.quantityOverride && !resetQuantity ? (
          <button type="button" className={`btn btn-ghost ${styles.resetQuantity}`} disabled={saving} onClick={() => {
            setQuantity(shoppingQuantityLabel({ ...item, quantityOverride: null }))
            setResetQuantity(true)
          }}>
            Reset quantity
          </button>
        ) : null}
        {error ? <p role="alert" className="text-sm">{error}</p> : null}
        {item.quantityReview ? (
          <p className="text-sm">Previously checked: {shoppingQuantityLabel({ quantities: item.quantityReview.covered }) || 'amount unspecified'}</p>
        ) : null}
        {item.note ? <p>{item.note}</p> : null}
        {sources.length ? (
          <ul className={styles.sources}>
            {sources.map(([key, source]) => (
              <li key={key}>
                {source.recipeId
                  ? <Link to={`/recipes/${source.recipeId}`}>{source.recipeTitle}</Link>
                  : <strong>{source.recipeTitle}</strong>}
                <span>{source.originalText}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </form>
    </Modal>
  )
}
