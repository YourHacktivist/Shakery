/**
 * Corrections of the reference data (D-062): brands merged into the product category that holds
 * them, names, categories and descriptive sheets of ingredients, new ingredients, and the 36
 * cocktails of the official reference list (« Cocktails de référence », edition 2025), which
 * replace the IBA sheet of the same cocktail. Read by build.ts; data/seed/corrections.json is
 * also bundled, so that an installed database receives the same corrections (src/main/seed).
 */
import { normalizeName } from '../../src/core/normalize'
import { frenchSpacing } from '../../src/shared/seed-corrections'
import type { IngredientSeed } from './build'
import { slugify } from './lib'
import { flavorTagsOf } from './profiles'
import type { RecipeSeed, SeedUnit } from './recipes'

export type IngredientUpdate = {
  name?: string
  category?: string
  aliases?: string[]
  drop_aliases?: string[]
  description?: string
}

export type Corrections = {
  revision: number
  categories: Record<string, string>
  merge: Record<string, string>
  update: Record<string, IngredientUpdate>
  add: Array<{
    name: string
    category: string
    aliases: string[]
    default_abv: number | null
    description: string
  }>
  preps: Array<{
    name: string
    category: string
    steps: string[]
    notes?: string
    lines: {
      ingredient: string
      quantity: number | null
      unit: SeedUnit
      note?: string
      optional?: boolean
    }[]
  }>
}

type SocleLine = [number | null, SeedUnit, string, string?, boolean?]

export type Socle = {
  credit: string
  cocktails: Array<{
    n: string
    iba?: string
    f: string
    m: string
    g: string
    i: string
    len: 'short' | 'long'
    mo: 'before_dinner' | 'all_day' | 'after_dinner'
    p: string
    d: string | null
    l: SocleLine[]
    s: string[]
    notes?: string
  }>
}

export type SocleSeed = RecipeSeed & {
  profile: string
  drink_length: 'short' | 'long'
  serving_moment: 'before_dinner' | 'all_day' | 'after_dinner'
}

/**
 * Applies the corrections to the built ingredients, in place. Returns the names each ingredient
 * had before (merged brands included), so that the recipes written with the old names still
 * find their ingredient.
 */
export function applyIngredientCorrections(
  out: IngredientSeed[],
  corrections: Corrections,
): Map<string, string> {
  const byKey = new Map(out.map((ingredient) => [ingredient.seed_key, ingredient] as const))
  const formerNames = new Map<string, string>()
  const need = (key: string) => {
    const found = byKey.get(key)
    if (!found) throw new Error(`Correction for an unknown ingredient: ${key}`)
    return found
  }

  for (const [from, into] of Object.entries(corrections.merge)) {
    const source = need(from)
    const target = need(into)
    target.aliases.push(source.name, ...source.aliases)
    formerNames.set(normalizeName(source.name), into)
    out.splice(out.indexOf(source), 1)
    byKey.delete(from)
  }

  for (const [key, update] of Object.entries(corrections.update)) {
    const target = need(key)
    if (update.name && update.name !== target.name) {
      formerNames.set(normalizeName(target.name), key)
      target.aliases.push(target.name)
      target.name = update.name
    }
    if (update.category) target.category = update.category
    if (update.aliases) target.aliases.unshift(...update.aliases)
    if (update.drop_aliases) {
      const dropped = new Set(update.drop_aliases.map(normalizeName))
      target.aliases = target.aliases.filter((alias) => !dropped.has(normalizeName(alias)))
    }
    if (update.description) target.description = frenchSpacing(update.description)
  }

  for (const item of corrections.add) {
    const seedKey = `ing.${slugify(item.name)}`
    if (byKey.has(seedKey)) throw new Error(`Added ingredient already present: ${item.name}`)
    const tags = flavorTagsOf(item.name, item.category)
    const added: IngredientSeed = {
      seed_key: seedKey,
      name: item.name,
      category: item.category,
      aliases: [...item.aliases],
      default_abv: item.default_abv,
      sugar_g_per_l: null,
      acid_g_per_l: null,
      composition_source: null,
      composition_confidence: null,
      density_g_per_ml: null,
      allergens: [],
      ...(tags.length > 0 ? { flavor_tags: tags } : {}),
      is_staple: false,
      source: 'seed',
      external_ref: null,
      description: frenchSpacing(item.description),
    }
    out.push(added)
    byKey.set(seedKey, added)
  }
  return formerNames
}

/** The cocktails of the official reference list, as seed recipes (seed_key « socle.* »). */
export function buildSocle(socle: Socle, byName: ReadonlyMap<string, string>): SocleSeed[] {
  return socle.cocktails.map((cocktail) => ({
    seed_key: `socle.${slugify(cocktail.n)}`,
    name: cocktail.n,
    kind: 'cocktail',
    source: 'seed',
    family: cocktail.f,
    method: cocktail.m,
    glass: `glass.${cocktail.g}`,
    ice: `ice.${cocktail.i}`,
    garnish: cocktail.d,
    steps: cocktail.s,
    notes: cocktail.notes ? frenchSpacing(cocktail.notes) : null,
    credit: socle.credit,
    yield_ml: null,
    ingredient_key: null,
    category: null,
    profile: cocktail.p,
    drink_length: cocktail.len,
    serving_moment: cocktail.mo,
    lines: cocktail.l.map(([quantity, unit, name, note, optional]) => {
      const key = byName.get(normalizeName(name))
      if (!key) throw new Error(`${cocktail.n}: unknown ingredient ${name}`)
      const garnish = note === 'garniture'
      return {
        ingredient: key,
        quantity,
        unit,
        is_optional: optional ?? false,
        is_garnish: garnish,
        note: garnish || note === undefined ? null : frenchSpacing(note),
      }
    }),
  }))
}

/**
 * The guide the extra classics were read from signs its own versions in brackets, with its name
 * in the possessive (« (X's recipe) », « (X's Cup No.3) »). That name is the possessive found
 * most often in brackets; null when none comes back often enough to be a signature.
 */
export function guideOf(names: readonly string[]): string | null {
  const counts = new Map<string, number>()
  for (const name of names) {
    for (const [, inner = ''] of name.matchAll(/\(([^)]*)\)/g)) {
      for (const [, word = ''] of inner.matchAll(/\b([A-Z][a-z]+?)['’]?s\b/g)) {
        counts.set(word, (counts.get(word) ?? 0) + 1)
      }
    }
  }
  const [best] = [...counts].sort((a, b) => b[1] - a[1])
  return best && best[1] >= 20 ? best[0] : null
}

/**
 * Name of an extra classic without the guide it was read from: « Aviation Cocktail (X's recipe) »
 * becomes « Aviation Cocktail », « Bamboo Cocktail (X's 'Perfect' recipe) » becomes « Bamboo
 * Cocktail (Perfect) », X being the name given by guideOf.
 */
export function withoutSourceName(name: string, guide: string | null): string {
  if (guide === null) return name
  const signed = new RegExp(`${guide}['’]?s?`, 'i')
  const signature = new RegExp(String.raw`${guide}['’]?s?\s*`, 'gi')
  return name
    .replace(/\s*\(([^)]*)\)/g, (whole, inner: string) => {
      if (!signed.test(inner)) return whole
      const rest = inner
        .replace(signature, '')
        .replace(/\b(recipe|repe|spec\.?|own)(?=\s|$)/gi, '')
        .replace(/['"‘’]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      return rest === '' ? '' : ` (${rest})`
    })
    .replace(signature, '')
    .replace(/\s+/g, ' ')
    .trim()
}
