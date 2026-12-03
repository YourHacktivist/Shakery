import path from 'node:path'
import { computeComposition } from '../../core/composition'
import { normalizeName } from '../../core/normalize'
import { describe, expect, it } from 'vitest'
import { createUuidV7Generator } from '../../core/uuid'
import { TYPICAL_STEPS_CREDIT } from '../../shared/classics'
import { createDb } from '../db/client'
import { databaseResolver } from '../db/facts'
import { openDatabase } from '../db/connection'
import { runMigrations } from '../db/migrate'
import { SqliteReferenceRepository } from '../db/repositories/reference'
import { IngredientRepository } from '../db/repositories/ingredients'
import { RecipeRepository } from '../db/repositories/recipes'
import { SearchRepository } from '../db/repositories/search'
import { BUNDLED_SEED, CLASSICS_FILE, withClassics } from './bundled'
import { loadSeedData, validateSeedData } from './load'

const MIGRATIONS = path.resolve(__dirname, '../../../resources/migrations')

describe('bundled seed data', () => {
  it('passes validation: unique keys and slugs, known parents, no cycle, nothing left to review', () => {
    const checked = validateSeedData(BUNDLED_SEED)
    expect(checked.categories.length).toBeGreaterThanOrEqual(50)
    expect(checked.categories.length).toBeLessThanOrEqual(100)
  })

  it('keeps the tree within three levels', () => {
    const parentOf = new Map(BUNDLED_SEED.categories.map((c) => [c.seed_key, c.parent]))
    for (const category of BUNDLED_SEED.categories) {
      let depth = 1
      let parent = category.parent
      while (parent) {
        depth += 1
        parent = parentOf.get(parent) ?? null
      }
      expect(depth, category.seed_key).toBeLessThanOrEqual(3)
    }
  })

  it('invents no glass capacity', () => {
    for (const glass of BUNDLED_SEED.glasses) expect(glass.capacity_ml, glass.seed_key).toBeNull()
  })

  it('loads into an empty notebook, then adds nothing the second time', () => {
    const sqlite = openDatabase(':memory:')
    runMigrations(sqlite, MIGRATIONS)
    const db = createDb(sqlite)
    const ids = {
      now: () => 1,
      newId: createUuidV7Generator(
        () => 1,
        (b) => b.fill(1),
      ),
    }
    const first = loadSeedData(db, ids, BUNDLED_SEED)
    expect(first).toEqual({
      categories: BUNDLED_SEED.categories.length,
      glasses: BUNDLED_SEED.glasses.length,
      ice: BUNDLED_SEED.ice.length,
      ingredients: BUNDLED_SEED.ingredients.length,
      recipes: BUNDLED_SEED.recipes.length,
    })
    expect(loadSeedData(db, ids, BUNDLED_SEED)).toEqual({
      categories: 0,
      glasses: 0,
      ice: 0,
      ingredients: 0,
      recipes: 0,
    })
    // Aliases are written and the ingredients can be found by the search index.
    const aliases = sqlite.prepare('SELECT COUNT(*) AS n FROM ingredient_aliases').get() as { n: number }
    expect(aliases.n).toBe(BUNDLED_SEED.ingredients.reduce((sum, item) => sum + item.aliases.length, 0))
    const indexed = sqlite
      .prepare("SELECT COUNT(*) AS n FROM search_index WHERE entity_type = 'ingredient'")
      .get() as { n: number }
    const preps = BUNDLED_SEED.recipes.filter((recipe) => recipe.kind === 'prep').length
    expect(indexed.n).toBe(BUNDLED_SEED.ingredients.length + preps)
    // Classic recipes are final, from the reference list, and a cocktail can use a seed preparation.
    const negroni = sqlite
      .prepare(
        "SELECT r.status, r.origin, r.source, COUNT(l.id) AS lines FROM recipes r JOIN recipe_lines l ON l.recipe_id = r.id WHERE r.seed_key = 'socle.negroni' GROUP BY r.id",
      )
      .get() as { status: string; origin: string; source: string; lines: number }
    expect(negroni).toEqual({ status: 'final', origin: 'classic', source: 'seed', lines: 3 })
    const zombie = sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM recipe_lines l JOIN ingredients i ON i.id = l.ingredient_id JOIN recipes r ON r.id = l.recipe_id WHERE r.seed_key = 'iba.zombie' AND i.prep_recipe_id IS NOT NULL",
      )
      .get() as { n: number }
    expect(zombie.n).toBe(1)
    const tree = new SqliteReferenceRepository(db).listCategories()
    expect(tree).toHaveLength(BUNDLED_SEED.categories.length)
    sqlite.close()
  })

  it('computes the seed syrups weighed in grams, and fills a composition added later (D-031)', () => {
    const sqlite = openDatabase(':memory:')
    runMigrations(sqlite, MIGRATIONS)
    const db = createDb(sqlite)
    const ids = {
      now: () => 1,
      newId: createUuidV7Generator(
        () => 1,
        (b) => b.fill(3),
      ),
    }
    // An older seed without the compositions, then the user's own value on brown sugar.
    const bare = BUNDLED_SEED.ingredients.map((item) => ({
      ...item,
      ...(item.density_g_per_ml === null
        ? {}
        : {
            default_abv: null,
            sugar_g_per_l: null,
            acid_g_per_l: null,
            composition_source: null,
            composition_confidence: null,
            density_g_per_ml: null,
          }),
    }))
    loadSeedData(db, ids, { ...BUNDLED_SEED, ingredients: bare, recipes: [] })
    sqlite.prepare("UPDATE ingredients SET sugar_g_per_l = 1400 WHERE seed_key = 'ing.sucre-roux'").run()
    loadSeedData(db, ids, BUNDLED_SEED)
    const sugars = sqlite
      .prepare(
        "SELECT seed_key AS key, sugar_g_per_l AS sugar, density_g_per_ml AS density FROM ingredients WHERE seed_key IN ('ing.sucre-blanc', 'ing.sucre-roux') ORDER BY seed_key",
      )
      .all()
    expect(sugars).toEqual([
      { key: 'ing.sucre-blanc', sugar: 1586.8, density: 1.59 },
      { key: 'ing.sucre-roux', sugar: 1400, density: null },
    ])
    const syrup = sqlite.prepare("SELECT id FROM recipes WHERE name = 'Sirop simple'").get() as { id: string }
    const resolver = databaseResolver(db)
    const recipe = resolver.recipe(syrup.id)
    if (!recipe) throw new Error('fixture')
    const result = computeComposition(recipe, { resolver })
    expect(result.abv.value).toBe(0)
    expect(result.sugarPer100Ml.status).toBe('complete')
    expect(result.sugarPer100Ml.value).toBeCloseTo(61.3, 1)
    sqlite.close()
  })

  it('completes the compositions of a notebook loaded earlier, never a value of the user (D-061)', () => {
    const sqlite = openDatabase(':memory:')
    runMigrations(sqlite, MIGRATIONS)
    const db = createDb(sqlite)
    const ids = {
      now: () => 1,
      newId: createUuidV7Generator(
        () => 1,
        (b) => b.fill(4),
      ),
    }
    const pick = (name: string) => {
      const item = BUNDLED_SEED.ingredients.find((candidate) => candidate.name === name)
      if (!item) throw new Error(`fixture: ${name}`)
      return item
    }
    type Composition = Pick<
      (typeof BUNDLED_SEED.ingredients)[number],
      'sugar_g_per_l' | 'acid_g_per_l' | 'composition_source' | 'composition_confidence'
    >
    const none: Composition = {
      sugar_g_per_l: null,
      acid_g_per_l: null,
      composition_source: null,
      composition_confidence: null,
    }
    const seed = (compositions: Record<string, Composition>) => ({
      ...BUNDLED_SEED,
      recipes: [],
      ingredients: Object.entries(compositions).map(([name, composition]) => ({
        ...pick(name),
        ...composition,
        density_g_per_ml: null,
      })),
    })
    const ciqual = (sugar: number, acid: number | null): Composition => ({
      sugar_g_per_l: sugar,
      acid_g_per_l: acid,
      composition_source: 'ciqual',
      composition_confidence: 'sourced',
    })
    const reference = (sugar: number, acid: number): Composition => ({
      sugar_g_per_l: sugar,
      acid_g_per_l: acid,
      composition_source: 'reference',
      composition_confidence: 'estimated',
    })
    loadSeedData(
      db,
      ids,
      seed({
        Gin: none,
        'Jus de citron': ciqual(20.6, 48),
        Cola: ciqual(102, null),
        'Vermouth rouge': none,
        'Triple sec': none,
      }),
    )
    // The user opens Cola without touching its composition, gives the vermouth a value of their
    // own, and types a sugar for the triple sec without choosing a source.
    sqlite.prepare("UPDATE ingredients SET updated_at = updated_at + 5 WHERE name = 'Cola'").run()
    sqlite
      .prepare(
        "UPDATE ingredients SET sugar_g_per_l = 140, composition_source = 'user', updated_at = updated_at + 5 WHERE name = 'Vermouth rouge'",
      )
      .run()
    sqlite.prepare("UPDATE ingredients SET sugar_g_per_l = 230 WHERE name = 'Triple sec'").run()

    loadSeedData(
      db,
      ids,
      seed({
        Gin: ciqual(0, 0),
        'Jus de citron': ciqual(21.2, 49.4),
        Cola: reference(105, 0.5),
        'Vermouth rouge': reference(150, 5),
        'Triple sec': reference(250, 0),
      }),
    )
    const rows = sqlite
      .prepare(
        `SELECT name, sugar_g_per_l AS sugar, acid_g_per_l AS acid, composition_source AS source,
                composition_confidence AS confidence, updated_at - created_at AS touched
           FROM ingredients ORDER BY name`,
      )
      .all()
    expect(rows).toEqual([
      { name: 'Cola', sugar: 102, acid: 0.5, source: 'ciqual', confidence: 'estimated', touched: 5 },
      { name: 'Gin', sugar: 0, acid: 0, source: 'ciqual', confidence: 'sourced', touched: 0 },
      { name: 'Jus de citron', sugar: 21.2, acid: 49.4, source: 'ciqual', confidence: 'sourced', touched: 0 },
      { name: 'Triple sec', sugar: 230, acid: null, source: null, confidence: null, touched: 0 },
      { name: 'Vermouth rouge', sugar: 140, acid: null, source: 'user', confidence: null, touched: 5 },
    ])
    sqlite.close()
  })

  it('never recreates an ingredient the user deleted, nor duplicates one the user named alike', () => {
    const sqlite = openDatabase(':memory:')
    runMigrations(sqlite, MIGRATIONS)
    const db = createDb(sqlite)
    const ids = {
      now: () => 1,
      newId: createUuidV7Generator(
        () => 1,
        (b) => b.fill(2),
      ),
    }
    const [first, second] = BUNDLED_SEED.ingredients
    if (!first || !second) throw new Error('fixture')
    loadSeedData(db, ids, { ...BUNDLED_SEED, ingredients: [first], recipes: [] })
    sqlite.prepare('UPDATE ingredients SET deleted_at = 5 WHERE seed_key = ?').run(first.seed_key)
    const category = sqlite
      .prepare('SELECT category_id AS id FROM ingredients WHERE seed_key = ?')
      .get(first.seed_key) as { id: string }
    // The user already has the second ingredient under the same name, without a seed key.
    const secondCategory = sqlite
      .prepare('SELECT id FROM categories WHERE seed_key = ?')
      .get(second.category) as {
      id: string
    }
    sqlite
      .prepare(
        "INSERT INTO ingredients (id, created_at, updated_at, name, name_normalized, category_id, source) VALUES ('mine', 1, 1, ?, ?, ?, 'user')",
      )
      .run(second.name, normalizeName(second.name), secondCategory.id)
    const report = loadSeedData(db, ids, BUNDLED_SEED)
    expect(report.ingredients).toBe(BUNDLED_SEED.ingredients.length - 2)
    expect(category.id).toBeTruthy()
    const live = sqlite
      .prepare('SELECT COUNT(*) AS n FROM ingredients WHERE seed_key = ? AND deleted_at IS NULL')
      .get(first.seed_key) as { n: number }
    expect(live.n).toBe(0)
    sqlite.close()
  })

  it('gives a free slug to a new entry whose slug a user category already holds', () => {
    const sqlite = openDatabase(':memory:')
    runMigrations(sqlite, MIGRATIONS)
    const db = createDb(sqlite)
    const ids = {
      now: () => 1,
      newId: createUuidV7Generator(
        () => 1,
        (b) => b.fill(2),
      ),
    }
    sqlite
      .prepare(
        "INSERT INTO categories (id, created_at, updated_at, name, slug) VALUES ('mine', 1, 1, 'Spiritueux perso', 'spiritueux')",
      )
      .run()
    loadSeedData(db, ids, BUNDLED_SEED)
    const slugs = new SqliteReferenceRepository(db).listCategories().map((c) => c.slug)
    expect(slugs).toContain('spiritueux')
    expect(slugs).toContain('spiritueux-2')
    sqlite.close()
  })

  it('gives every parent a batch hint at least as strict as its children', () => {
    const rank = { ok: 0, add_at_service: 1, fresh: 2 } as const
    for (const parent of BUNDLED_SEED.categories) {
      for (const child of BUNDLED_SEED.categories.filter((c) => c.parent === parent.seed_key)) {
        expect(rank[parent.batch_hint], `${parent.seed_key} > ${child.seed_key}`).toBeGreaterThanOrEqual(
          rank[child.batch_hint],
        )
      }
    }
  })
})

describe('extra classics (D-036)', () => {
  const file = path.resolve(__dirname, '../../../resources/seed', CLASSICS_FILE)

  it('validate with the bundled seed: thousands of classics, each cocktail name once', () => {
    const checked = validateSeedData(withClassics(BUNDLED_SEED, file))
    expect(checked.recipes.filter((recipe) => recipe.seed_key.startsWith('classic.')).length).toBeGreaterThan(
      7000,
    )
    const names = checked.recipes
      .filter((recipe) => recipe.kind === 'cocktail')
      .map((recipe) => normalizeName(recipe.name))
    expect(new Set(names).size).toBe(names.length)
  })

  it('load like a repository creation: a classic, same first snapshot, found first by its name', () => {
    const sqlite = openDatabase(':memory:')
    runMigrations(sqlite, MIGRATIONS)
    const db = createDb(sqlite)
    let clock = 10
    const ids = {
      now: () => (clock += 1),
      newId: createUuidV7Generator(
        () => clock,
        (b) => b.fill(7),
      ),
    }
    const all = withClassics(BUNDLED_SEED, file)
    const classics = all.recipes.filter((recipe) => recipe.seed_key.startsWith('classic.')).slice(0, 40)
    const report = loadSeedData(db, ids, { ...BUNDLED_SEED, recipes: [...BUNDLED_SEED.recipes, ...classics] })
    expect(report.recipes).toBe(BUNDLED_SEED.recipes.length + classics.length)
    const recipes = new RecipeRepository(db, ids, new IngredientRepository(db, ids))
    const search = new SearchRepository(db)
    for (const seed of classics) {
      const { id } = sqlite.prepare('SELECT id FROM recipes WHERE seed_key = ?').get(seed.seed_key) as {
        id: string
      }
      const detail = recipes.get(id)
      expect(detail).toMatchObject({
        name: seed.name,
        origin: 'classic',
        status: 'final',
        credit: TYPICAL_STEPS_CREDIT,
        family: seed.family,
      })
      expect(detail.lines).toHaveLength(seed.lines.length)
      expect(recipes.getVersion(id, 1)).toEqual({ ...detail, history: [] })
      expect(search.search(seed.name, 5)[0]?.id, seed.name).toBe(id)
    }
    expect(
      loadSeedData(db, ids, { ...BUNDLED_SEED, recipes: [...BUNDLED_SEED.recipes, ...classics] }).recipes,
    ).toBe(0)
    sqlite.close()
  })
})
