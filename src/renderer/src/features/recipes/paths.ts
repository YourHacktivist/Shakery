import { useParams } from 'react-router'
import { collectionPath } from '@renderer/features/collections/paths'
import { useCollection } from '@renderer/lib/queries'
import { fr } from '@renderer/i18n/fr'

/**
 * Addresses of the recipe pages (D-063). A recipe opened from a collection keeps its pages under
 * the collection (/collections/:collectionId/recipes/:id), so that Collections stays the active
 * screen and the way back leads to the collection, not to the list of recipes.
 */
export function useRecipePaths() {
  const { collectionId } = useParams()
  const collection = useCollection(collectionId ?? null)
  const base = collectionId ? `/collections/${collectionId}/recipes` : '/recipes'
  return {
    detail: (id: string) => `${base}/${id}`,
    edit: (id: string) => `${base}/${id}/edit`,
    back: collectionId ? collectionPath(collectionId) : '/recipes',
    backLabel: collectionId
      ? (collection.data?.name ?? fr.workshop.collections.title)
      : fr.recipes.detail.back,
  }
}
