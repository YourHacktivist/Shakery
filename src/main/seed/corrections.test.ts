import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createUuidV7Generator } from '../../core/uuid'
import { createDb } from '../db/client'
import { openDatabase } from '../db/connection'
import { runMigrations } from '../db/migrate'
import { BUNDLED_SEED } from './bundled'
import { SEED_REVISION_KEY } from './corrections'
import { loadSeedData } from './load'

const MIGRATIONS = path.resolve(__dirname, '../../../resources/migrations')
const TRIPLE_SEC = 'ing.q3539556'

describe('seed corrections on a notebook already installed (D-062)', () => {
  it('merges a brand into its category, rewrites the untouched classics and keeps the starred one', () => {
    const sqlite = openDatabase(':memory:')
    runMigrations(sqlite, MIGRATIONS)
    const db = createDb(sqlite)
    let clock = 1
    const ids = {
      now: () => clock,
      newId: createUuidV7Generator(
        () => clock,
        (b) => b.fill(5),
      ),
    }
    const tripleSec = BUNDLED_SEED.ingredients.find((item) => item.seed_key === TRIPLE_SEC)
    const model = BUNDLED_SEED.recipes.find((recipe) => recipe.kind === 'cocktail')
    if (!tripleSec || !model) throw new Error('Seed without triple sec or cocktail')
    const brand = { ...tripleSec, seed_key: 'ing.old-brand', name: 'Marque ancienne', aliases: [] }
    const classic = (key: string, ingredient: string) => ({
      ...model,
      seed_key: key,
      name: key,
      lines: [
        { ingredient, quantity: 30, unit: 'ml' as const, is_optional: false, is_garnish: false, note: null },
      ],
    })

    // An earlier version: the brand is an ingredient of its own, two classics use it.
    loadSeedData(db, ids, {
      ...BUNDLED_SEED,
      corrections: undefined,
      ingredients: [...BUNDLED_SEED.ingredients, brand],
      recipes: [
        ...BUNDLED_SEED.recipes,
        classic('classic.a', brand.seed_key),
        classic('classic.b', brand.seed_key),
      ],
    })
    const idOf = (key: string) =>
      (sqlite.prepare('SELECT id FROM recipes WHERE seed_key = ?').get(key) as { id: string } | undefined)?.id
    const [before, starred] = [idOf('classic.a'), idOf('classic.b')]
    sqlite.prepare('UPDATE recipes SET is_favorite = 1 WHERE id = ?').run(starred)

    // The corrected version: the brand is merged, the seed names the category.
    clock = 2
    const corrected = {
      ...BUNDLED_SEED,
      recipes: [...BUNDLED_SEED.recipes, classic('classic.a', TRIPLE_SEC), classic('classic.b', TRIPLE_SEC)],
      corrections: { revision: 1, categories: {}, merge: { 'ing.old-brand': TRIPLE_SEC }, update: {} },
    }
    loadSeedData(db, ids, corrected)

    const brandRow = sqlite
      .prepare("SELECT deleted_at FROM ingredients WHERE seed_key = 'ing.old-brand'")
      .get() as { deleted_at: number | null }
    expect(brandRow.deleted_at).toBe(2)
    const target = sqlite
      .prepare('SELECT id FROM ingredients WHERE seed_key = ? AND deleted_at IS NULL')
      .get(TRIPLE_SEC) as { id: string }
    const aliases = sqlite
      .prepare('SELECT alias FROM ingredient_aliases WHERE ingredient_id = ? AND deleted_at IS NULL')
      .all(target.id) as Array<{ alias: string }>
    expect(aliases.map((row) => row.alias)).toContain('Marque ancienne')

    const linesOf = (id: string | undefined) =>
      (
        sqlite.prepare('SELECT ingredient_id FROM recipe_lines WHERE recipe_id = ?').all(id) as Array<{
          ingredient_id: string
        }>
      ).map((row) => row.ingredient_id)
    // The untouched classic was written again; the starred one stayed, its line moved to the category.
    const after = idOf('classic.a')
    expect(after).toBeDefined()
    expect(after).not.toBe(before)
    expect(linesOf(after)).toEqual([target.id])
    expect(idOf('classic.b')).toBe(starred)
    expect(linesOf(starred)).toEqual([target.id])
    const revision = sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(SEED_REVISION_KEY) as {
      value: string
    }
    expect(JSON.parse(revision.value)).toBe(1)

    // The same revision rewrites nothing at the next start.
    clock = 3
    expect(loadSeedData(db, ids, corrected).recipes).toBe(0)
    expect(idOf('classic.a')).toBe(after)
    sqlite.close()
  })
})
