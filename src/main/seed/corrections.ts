/**
 * Corrections of the reference data on a database already installed (D-062). The seed only ever
 * adds entries; these steps change what an earlier version wrote:
 * - a brand merged into its product category: its recipes, bottles and links move to the
 *   category, its name becomes another name of it, and the brand is deleted (soft delete);
 * - a seed ingredient renamed, moved or given a sheet: the name and the category only while
 *   nobody changed the row, the sheet only where it is empty, other names always added;
 * - a seed category renamed while nobody changed it;
 * - once per revision, the classics nobody touched are rewritten from the seed: deleted here,
 *   then loaded again by loadSeedRecipes, so that names, lines and notes follow the corrections.
 *   A classic the user changed, rated, starred, filed, linked or used as a parent stays as it is.
 */
import { normalizeName } from '../../core/normalize'
import { frenchSpacing } from '../../shared/seed-corrections'
import type { Ids } from '../db/client'
import type { Sqlite as Database } from '../db/connection'
import { indexEntity, removeFromIndex } from '../db/repositories/search-index'

export type SeedCorrections = {
  readonly revision: number
  readonly categories: Readonly<Record<string, string>>
  readonly merge: Readonly<Record<string, string>>
  readonly update: Readonly<
    Record<
      string,
      {
        readonly name?: string
        readonly category?: string
        readonly aliases?: readonly string[]
        readonly drop_aliases?: readonly string[]
        readonly description?: string
      }
    >
  >
}

/** Settings key holding the revision of the corrections the classics were rewritten for. */
export const SEED_REVISION_KEY = 'seed.revision'

type IngredientRow = {
  id: string
  name: string
  category_id: string
  description: string | null
  created_at: number
  updated_at: number
  is_staple: number
  is_favorite: number
}

function liveIngredient(sqlite: Database, seedKey: string): IngredientRow | undefined {
  return sqlite
    .prepare(
      `SELECT id, name, category_id, description, created_at, updated_at, is_staple, is_favorite
         FROM ingredients WHERE seed_key = ? AND deleted_at IS NULL`,
    )
    .get(seedKey) as IngredientRow | undefined
}

function aliasesOf(sqlite: Database, id: string): string[] {
  return (
    sqlite
      .prepare('SELECT alias FROM ingredient_aliases WHERE ingredient_id = ? AND deleted_at IS NULL')
      .all(id) as Array<{ alias: string }>
  ).map((row) => row.alias)
}

function addAliases(sqlite: Database, ids: Ids, target: IngredientRow, names: readonly string[]): void {
  const taken = new Set([normalizeName(target.name), ...aliasesOf(sqlite, target.id).map(normalizeName)])
  const insert = sqlite.prepare(
    `INSERT INTO ingredient_aliases (id, created_at, updated_at, deleted_at, ingredient_id, alias, alias_normalized)
     VALUES (?, ?, ?, NULL, ?, ?, ?)`,
  )
  const now = ids.now()
  for (const name of names) {
    const normalized = normalizeName(name)
    if (normalized === '' || taken.has(normalized)) continue
    taken.add(normalized)
    insert.run(ids.newId(), now, now, target.id, name, normalized)
  }
}

function reindex(sqlite: Database, id: string): void {
  const row = sqlite.prepare('SELECT name, description FROM ingredients WHERE id = ?').get(id) as
    { name: string; description: string | null } | undefined
  if (!row) return
  indexEntity(sqlite, 'ingredient', id, {
    title: row.name,
    aliases: aliasesOf(sqlite, id),
    body: [row.description],
  })
}

/** Ingredient and category corrections; run inside the transaction that loads the seed. */
export function applySeedCorrections(sqlite: Database, ids: Ids, corrections: SeedCorrections): void {
  for (const [seedKey, name] of Object.entries(corrections.categories)) {
    sqlite
      .prepare(
        `UPDATE categories SET name = ? WHERE seed_key = ? AND deleted_at IS NULL
           AND updated_at = created_at AND name <> ?`,
      )
      .run(name, seedKey, name)
  }

  const now = ids.now()
  for (const [fromKey, intoKey] of Object.entries(corrections.merge)) {
    const from = liveIngredient(sqlite, fromKey)
    const into = liveIngredient(sqlite, intoKey)
    if (!from || !into) continue
    for (const table of ['recipe_lines', 'products', 'reference_spec_lines', 'knowledge_links']) {
      sqlite.prepare(`UPDATE ${table} SET ingredient_id = ? WHERE ingredient_id = ?`).run(into.id, from.id)
    }
    addAliases(sqlite, ids, into, [from.name, ...aliasesOf(sqlite, from.id)])
    sqlite
      .prepare(
        'UPDATE ingredients SET is_staple = MAX(is_staple, ?), is_favorite = MAX(is_favorite, ?) WHERE id = ?',
      )
      .run(from.is_staple, from.is_favorite, into.id)
    sqlite.prepare('UPDATE ingredients SET deleted_at = ? WHERE id = ?').run(now, from.id)
    removeFromIndex(sqlite, 'ingredient', from.id)
    reindex(sqlite, into.id)
  }

  for (const [seedKey, update] of Object.entries(corrections.update)) {
    const row = liveIngredient(sqlite, seedKey)
    if (!row) continue
    const untouched = row.updated_at === row.created_at
    let changed = false
    const categoryId =
      update.category === undefined
        ? row.category_id
        : ((
            sqlite
              .prepare('SELECT id FROM categories WHERE seed_key = ? AND deleted_at IS NULL')
              .get(update.category) as { id: string } | undefined
          )?.id ?? row.category_id)
    const name = update.name ?? row.name
    if (untouched && (name !== row.name || categoryId !== row.category_id)) {
      const clash = sqlite
        .prepare(
          `SELECT 1 FROM ingredients WHERE name_normalized = ? AND category_id = ? AND id <> ? AND deleted_at IS NULL`,
        )
        .get(normalizeName(name), categoryId, row.id)
      if (!clash) {
        sqlite
          .prepare('UPDATE ingredients SET name = ?, name_normalized = ?, category_id = ? WHERE id = ?')
          .run(name, normalizeName(name), categoryId, row.id)
        if (name !== row.name) addAliases(sqlite, ids, { ...row, name }, [row.name])
        changed = true
      }
    }
    if (update.aliases) {
      addAliases(sqlite, ids, { ...row, name }, update.aliases)
      changed = true
    }
    if (update.drop_aliases) {
      const dropped = new Set(update.drop_aliases.map(normalizeName))
      for (const alias of aliasesOf(sqlite, row.id)) {
        if (!dropped.has(normalizeName(alias))) continue
        sqlite
          .prepare('UPDATE ingredient_aliases SET deleted_at = ? WHERE ingredient_id = ? AND alias = ?')
          .run(now, row.id, alias)
        changed = true
      }
    }
    if (update.description && row.description === null) {
      sqlite
        .prepare('UPDATE ingredients SET description = ? WHERE id = ?')
        .run(frenchSpacing(update.description), row.id)
      changed = true
    }
    if (changed) reindex(sqlite, row.id)
  }
}

/** Tables whose rows make a classic the user's own: it is then never rewritten. */
const KEEPS_A_CLASSIC = [
  'SELECT 1 FROM tasting_notes WHERE recipe_id = r.id',
  'SELECT 1 FROM collection_items WHERE recipe_id = r.id',
  'SELECT 1 FROM reference_specs WHERE recipe_id = r.id OR linked_recipe_id = r.id',
  'SELECT 1 FROM knowledge_sheets WHERE recipe_id = r.id',
  'SELECT 1 FROM knowledge_items WHERE linked_recipe_id = r.id',
  'SELECT 1 FROM knowledge_links WHERE recipe_id = r.id',
  "SELECT 1 FROM notebook_links WHERE entity_type = 'recipe' AND entity_id = r.id",
  'SELECT 1 FROM recipes child WHERE child.parent_recipe_id = r.id',
  'SELECT 1 FROM prep_batches WHERE recipe_id = r.id',
]

/**
 * Deletes the seed cocktails nobody touched when the corrections have a new revision, so that
 * loadSeedRecipes writes them again from the corrected seed; a cocktail no longer in the seed
 * (an IBA sheet replaced by the reference list) is not written again. Returns how many went.
 */
export function rewriteUntouchedClassics(sqlite: Database, revision: number, now: number): number {
  const stored = sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(SEED_REVISION_KEY) as
    { value: string } | undefined
  const done = stored ? Number(JSON.parse(stored.value)) : 0
  if (done >= revision) return 0
  const firstLoad =
    (sqlite.prepare('SELECT COUNT(*) AS n FROM recipes WHERE seed_key IS NOT NULL').get() as { n: number })
      .n === 0
  let removed = 0
  if (!firstLoad) {
    const untouched = (
      sqlite
        .prepare(
          `SELECT r.id FROM recipes r
            WHERE r.deleted_at IS NULL AND r.kind = 'cocktail' AND r.source IN ('seed', 'seed_iba')
              AND r.version = 1 AND r.updated_at = r.created_at AND r.is_favorite = 0 AND r.photo_path IS NULL
              ${KEEPS_A_CLASSIC.map((query) => `AND NOT EXISTS (${query})`).join(' ')}`,
        )
        .all() as Array<{ id: string }>
    ).map((row) => row.id)
    const statements = [
      "DELETE FROM search_index WHERE entity_type = 'recipe' AND entity_id = ?",
      "DELETE FROM recent_views WHERE entity_type = 'recipe' AND entity_id = ?",
      'DELETE FROM recipe_lines WHERE recipe_id = ?',
      'DELETE FROM recipe_history WHERE recipe_id = ?',
      'DELETE FROM recipes WHERE id = ?',
    ].map((sql) => sqlite.prepare(sql))
    for (const id of untouched) for (const statement of statements) statement.run(id)
    removed = untouched.length
  }
  sqlite
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(SEED_REVISION_KEY, JSON.stringify(revision), now)
  return removed
}
