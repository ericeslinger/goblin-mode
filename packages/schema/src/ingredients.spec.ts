import { describe, expect, it } from 'vitest';
import {
  INGREDIENT_ID,
  IngredientRecord,
  NO_NAMES,
  RecipeMeta,
  alsoCalled,
  cleanNames,
  ingredientId,
  ingredientSections,
  heldIngredient,
  ingredientMerge,
  isPinned,
  itemKeyer,
  namesIndex,
  nearKeys,
  recipeItemKey,
  resolveItem,
} from './ingredients';
import { replanGrocery } from './grocery';
import { matchKey } from './match';
import { onHand, recipeKeys, useUp } from './pantry';
import { RecipeMetaDef } from './records/registry';
import { noteMetaWrite } from './records/meta';
import { SEALED_STAND_IN } from './records/def';
import { newDataKey } from './sealed';
import { suggestRecipes } from './suggest';

// Ingredients and recipe meta (#392 stage 2b, 2026-12-05): ids derived
// from the key and a name, the names index, the resolver, and today's
// Kitchen keyed through it with matchKey as the fallback.

const key = newDataKey();

describe('ingredient ids and item keys', () => {
  it('derives one id per name, whatever its case or spaces, from the key', () => {
    const id = ingredientId(key, 'Olive  Oil');
    expect(id).toMatch(INGREDIENT_ID);
    expect(ingredientId(key, 'olive oil')).toBe(id);
    expect(ingredientId(key, 'salt')).not.toBe(id);
    // Another gardener's key: another id, so no id says a name.
    expect(ingredientId(newDataKey(), 'olive oil')).not.toBe(id);
  });

  it('keys a recipe item by its matchKey, so an amount edited keeps it', () => {
    const k = recipeItemKey(key, '2 onions, sliced');
    expect(k).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(recipeItemKey(key, '3 onions')).toBe(k);
    expect(recipeItemKey(key, '1 lemon')).not.toBe(k);
  });
});

const olive = { id: 'i-b', names: ['olive oil', 'EVOO', 'extra virgin olive oil'] };
const salt = { id: 'i-a', names: ['kosher salt', 'salt'] };
const index = namesIndex([olive, salt]);

describe('the names index and the resolver', () => {
  it('maps every name to its ingredient, the first name its key', () => {
    expect(index.byKey.get('evoo')).toBe('i-b');
    expect(index.canonical.get('i-b')).toBe('olive oil');
    expect(index.clashes.size).toBe(0);
  });

  it('gives a name two ingredients claim to the lower id, and says so', () => {
    const both = namesIndex([olive, { id: 'i-0', names: ['oil', 'EVOO'] }]);
    expect(both.byKey.get('evoo')).toBe('i-0');
    expect(both.clashes.get('evoo')).toEqual(['i-0', 'i-b']);
  });

  it('resolves a line: pinned, tied, exact, other name, probably, or none', () => {
    const pins = { items: { k1: 'i-a' }, pins: { k1: true as const } };
    expect(resolveItem('1 tbsp EVOO', index, pins, 'k1')).toMatchObject({
      ingredient: 'i-a',
      how: 'pinned',
    });
    // #396's list reads as pins; an entry in neither is the migration's tie.
    expect(
      resolveItem('1 tbsp EVOO', index, { items: { k1: 'i-a' }, pinned: ['k1'] }, 'k1'),
    ).toMatchObject({ ingredient: 'i-a', how: 'pinned' });
    expect(resolveItem('1 tbsp EVOO', index, { items: { k1: 'i-b' } }, 'k1')).toMatchObject({
      ingredient: 'i-b',
      how: 'tied',
    });
    // A pin to an ingredient no longer there (and not merged) is passed over.
    expect(
      resolveItem('1 tbsp EVOO', index, { items: { k1: 'i-gone' }, pins: { k1: true } }, 'k1'),
    ).toMatchObject({ ingredient: 'i-b', how: 'other name' });
    expect(isPinned(pins, 'k1')).toBe(true);
    expect(isPinned({ items: { k1: 'i-a' } }, 'k1')).toBe(false);
    expect(resolveItem('2 tbsp olive oil', index)).toMatchObject({
      key: 'olive oil',
      ingredient: 'i-b',
      how: 'exact',
    });
    expect(resolveItem('1 tbsp EVOO', index)).toMatchObject({
      ingredient: 'i-b',
      how: 'other name',
    });
    expect(resolveItem('2 tsp kosher salts', index)).toMatchObject({
      ingredient: 'i-a',
      how: 'probably',
    });
    expect(resolveItem('fresh salt', index)).toMatchObject({ how: 'probably' });
    expect(resolveItem('1 cup flour (130 g)', index)).toEqual({
      key: 'flour (130 g)',
      item: 'flour (130 g)',
    });
  });

  // Review of #397 (2026-12-06): a tie stands only while the names say it.
  it('trusts a tie only while the line still names that ingredient', () => {
    const tied = { items: { k1: 'i-b' } };
    // EVOO was olive oil's other name when the run tied it; taken off, the
    // line is new again, and on salt it would be salt.
    const without = namesIndex([{ id: 'i-b', names: ['olive oil'] }, salt]);
    expect(resolveItem('1 tbsp EVOO', without, tied, 'k1')).toEqual({ key: 'evoo', item: 'EVOO' });
    const moved = namesIndex([
      { id: 'i-b', names: ['olive oil'] },
      { ...salt, names: ['EVOO'] },
    ]);
    expect(resolveItem('1 tbsp EVOO', moved, tied, 'k1')).toMatchObject({
      ingredient: 'i-a',
      how: 'exact',
    });
    // A tie to the wrong ingredient is never trusted; a pin is.
    expect(resolveItem('1 tbsp EVOO', index, { items: { k1: 'i-a' } }, 'k1').how).toBe(
      'other name',
    );
    expect(
      resolveItem('1 tbsp EVOO', without, { items: { k1: 'i-a' }, pins: { k1: true } }, 'k1'),
    ).toMatchObject({ ingredient: 'i-a', how: 'pinned' });
  });

  it('calls a name two ingredients claim only probably, tied or not', () => {
    const both = namesIndex([olive, { id: 'i-0', names: ['oil', 'EVOO'] }]);
    expect(resolveItem('1 tbsp EVOO', both)).toMatchObject({ ingredient: 'i-0', how: 'probably' });
    expect(resolveItem('1 tbsp EVOO', both, { items: { k1: 'i-0' } }, 'k1').how).toBe('probably');
    expect(
      resolveItem('1 tbsp EVOO', both, { items: { k1: 'i-b' }, pins: { k1: true } }, 'k1'),
    ).toMatchObject({ ingredient: 'i-b', how: 'pinned' });
  });

  it('reads a pin or tie to a merged-away ingredient as the one it went into', () => {
    const merged = namesIndex([{ ...olive, names: [...olive.names, 'oil'], was: ['i-0'] }, salt]);
    expect(merged.merged.get('i-0')).toBe('i-b');
    expect(heldIngredient(merged, 'i-0')).toBe('i-b');
    expect(heldIngredient(merged, 'i-b')).toBe('i-b');
    expect(heldIngredient(merged, 'i-9')).toBeUndefined();
    const pin = { items: { k1: 'i-0' }, pins: { k1: true as const } };
    expect(resolveItem('2 tsp chili oil', merged, pin, 'k1')).toMatchObject({
      ingredient: 'i-b',
      how: 'pinned',
    });
    expect(resolveItem('1 tbsp oil', merged, { items: { k1: 'i-0' } }, 'k1')).toMatchObject({
      ingredient: 'i-b',
      how: 'tied',
    });
    // An id held again answers for itself.
    const back = namesIndex([...[{ ...olive, was: ['i-a'] }], salt]);
    expect(back.merged.has('i-a')).toBe(false);
  });

  it('folds plurals, a parenthetical and a modifier, never giving the key back', () => {
    expect(nearKeys('lemons')).toContain('lemon');
    expect(nearKeys('berries')).toContain('berry');
    expect(nearKeys('tomatoes')).toContain('tomato');
    expect(nearKeys('glass')).not.toContain('glas');
    expect(nearKeys('flour (270 g)')).toContain('flour');
    expect(nearKeys('fresh basil')).toContain('basil');
    expect(nearKeys('basil')).not.toContain('basil');
  });

  it('keys lines as the ingredient first name, matchKey otherwise, never by a probable match', () => {
    const k = itemKeyer(index);
    expect(k('1 tbsp EVOO')).toBe('olive oil');
    expect(k('salt')).toBe('kosher salt');
    expect(k('2 lemons')).toBe('lemons');
    expect(k('2 tsp kosher salts')).toBe(matchKey('2 tsp kosher salts'));
    expect(itemKeyer(NO_NAMES)).toBe(matchKey);
  });

  it('files an ingredient with a section under its key', () => {
    expect(
      ingredientSections(index, [
        { id: 'i-b', section: 'Dry goods' },
        { id: 'i-a', section: ' ' },
      ]),
    ).toEqual({ 'olive oil': 'Dry goods' });
  });

  // Review of #400 (2026-12-06): a line written as a link is its words.
  it('reads a line written as a link by its words, never a false match', () => {
    const idx = namesIndex([
      { id: 'i-b', names: ['basil'] },
      { id: 'i-t', names: ['Thai basil'] },
    ]);
    expect(resolveItem('1 bunch [[Basil]]', idx)).toMatchObject({
      key: '[[basil]]',
      ingredient: 'i-b',
      how: 'exact',
    });
    expect(resolveItem('[[Basil|Thai basil]]', idx).ingredient).toBe('i-t');
    // A link to nothing an ingredient names stays its own key.
    expect(resolveItem('[[Oregano]]', idx)).toEqual({ key: '[[oregano]]', item: '[[Oregano]]' });
    expect(itemKeyer(idx)('[[Oregano]]')).toBe('[[oregano]]');
    expect(itemKeyer(idx)('2 [[basil]]')).toBe('basil');
  });

  it('shows Also called without brackets, leaving out a name that says the first again', () => {
    expect(alsoCalled(['Basil', '[[Basil]]', 'sweet basil', '[[Basil|Thai basil]]'])).toEqual([
      { name: 'sweet basil', shown: 'sweet basil' },
      { name: '[[Basil|Thai basil]]', shown: 'Thai basil' },
    ]);
    expect(alsoCalled(['olive oil'])).toEqual([]);
  });

  it('keeps names one per key, trimmed, in order', () => {
    expect(cleanNames([' olive  oil', 'Olive oil', '', 'EVOO'])).toEqual(['olive oil', 'EVOO']);
  });
});

describe('the stored shapes', () => {
  const now = { seconds: 1, nanoseconds: 0 };
  const base = { v: 1, createdAt: now, updatedAt: now, updatedBy: 'user' };

  it('takes sealed text where text is, and refuses it plain', () => {
    expect(IngredientRecord.safeParse({ ...base, names: [SEALED_STAND_IN] }).success).toBe(true);
    expect(IngredientRecord.safeParse({ ...base, names: ['salt'] }).success).toBe(false);
    expect(
      IngredientRecord.safeParse({ ...base, names: [SEALED_STAND_IN], sold: { word: 'dozen' } })
        .success,
    ).toBe(false);
  });

  it('holds a unit to the parser units and an id to its pattern', () => {
    const names = [SEALED_STAND_IN];
    const ok = (extra: object) => IngredientRecord.safeParse({ ...base, names, ...extra }).success;
    expect(ok({ sold: { size: 4, unit: 'cup' } })).toBe(true);
    expect(ok({ sold: { size: 4, unit: 'cups' } })).toBe(false);
    expect(ok({ from: { id: 'i-' + 'A'.repeat(22), per: 3, unit: 'tbsp' } })).toBe(true);
    expect(ok({ from: { id: 'lemons' } })).toBe(false);
    expect(ok({ never: true, stock: 'always' })).toBe(true);
  });

  it('makes a recipe meta write through noteMetaWrite, a pin a field merge', () => {
    const id = 'i-' + 'A'.repeat(22);
    const first = noteMetaWrite(RecipeMetaDef, undefined, {
      items: { k1: id },
      pins: { k1: true },
    });
    expect(first.set).toEqual({
      meta: { recipe: { items: { k1: id }, pins: { k1: true }, v: 1 } },
    });
    expect(RecipeMeta.safeParse(first.after).success).toBe(true);
    const second = noteMetaWrite(RecipeMetaDef, first.after, {
      items: { k2: id },
      pins: { k2: true },
    });
    expect(second.set.meta['recipe']).toEqual({ items: { k2: id }, pins: { k2: true }, v: 1 });
    expect(second.after['items']).toEqual({ k1: id, k2: id });
    expect(second.after['pins']).toEqual({ k1: true, k2: true });
    expect(() => noteMetaWrite(RecipeMetaDef, undefined, { items: { k1: 'salt' } })).toThrow(
      /not be whole/,
    );
  });

  // #392 stage 2c: a recipe with nothing to tie is marked done with
  // `items` empty, named on purpose (review of #397, 2026-12-06), so a
  // build of #396, which needs `items`, reads it; never by accident; and
  // #396's `pinned` list still reads.
  it('marks a recipe done with items empty only when asked, and #396 reads it', () => {
    expect(() => noteMetaWrite(RecipeMetaDef, undefined, { items: {}, migrated: 'run1' })).toThrow(
      /items/,
    );
    const done = noteMetaWrite(RecipeMetaDef, undefined, { migrated: 'run1' }, [], ['items']);
    expect(done.set).toEqual({ meta: { recipe: { migrated: 'run1', v: 1, items: {} } } });
    expect(done.after).toEqual({ migrated: 'run1', v: 1, items: {} });
    // #396's shape: `items` required, no `migrated` or `pins`.
    const of396 = RecipeMeta.pick({ v: true, items: true });
    expect(of396.safeParse(done.after).success).toBe(true);
    // A meta holding items already is not emptied.
    const kept = noteMetaWrite(
      RecipeMetaDef,
      { v: 1, items: { k1: 'i-' + 'A'.repeat(22) } },
      { migrated: 'run1' },
      [],
      ['items'],
    );
    expect(kept.set).toEqual({ meta: { recipe: { migrated: 'run1', v: 1 } } });
    // N1 (#392 stage 3): never `{}` over something that is not a map,
    // nor beside entries given, nor for a field the meta need not hold.
    expect(() =>
      noteMetaWrite(RecipeMetaDef, { v: 1, items: 'x' }, { migrated: 'run1' }, [], ['items']),
    ).toThrow(/items is there/);
    expect(() =>
      noteMetaWrite(
        RecipeMetaDef,
        undefined,
        { migrated: 'run1', items: { k1: 'i-' + 'A'.repeat(22) } },
        [],
        ['items'],
      ),
    ).toThrow(/items is there/);
    expect(() =>
      noteMetaWrite(RecipeMetaDef, undefined, { migrated: 'run1' }, [], ['pins']),
    ).toThrow(/not a map it must hold/);
    expect(RecipeMeta.safeParse({ v: 1, migrated: 'run1' }).success).toBe(false);
    expect(
      RecipeMeta.safeParse({ v: 1, items: { k1: 'i-' + 'A'.repeat(22) }, pinned: ['k1'] }).success,
    ).toBe(true);
    expect(RecipeMeta.safeParse({ v: 1, pins: { k1: false } }).success).toBe(false);
    expect(RecipeMeta.safeParse({ v: 1, migrated: 'a.b' }).success).toBe(false);
  });
});

describe("today's Kitchen, keyed through the names index", () => {
  const k = itemKeyer(index);
  const recipe = '## Ingredients\n\n- 2 tbsp EVOO\n- 1 lemon\n';

  it('leaves off the list what is on hand by another name', () => {
    const pantry = '## Dry goods\n- olive oil\n';
    const dinner = { recipe: 'Dressing', recipeBody: recipe, day: 'Mon' };
    const fed = replanGrocery('## Produce\n', [], [dinner], {}, onHand(pantry, k), [], {}, k);
    expect(fed.body).toContain('1 lemon');
    expect(fed.body).not.toContain('EVOO');
    // Without the index, as before ingredients: EVOO is bought again.
    const before = replanGrocery('## Produce\n', [], [dinner], {}, onHand(pantry), [], {});
    expect(before.body).toContain('EVOO');
  });

  it('uses up and suggests by the same keys', () => {
    const pantry = '## Dry goods\n- olive oil\n- lemon\n';
    expect(useUp(pantry, recipeKeys(recipe, k), k).used).toEqual(['olive oil', 'lemon']);
    const [s] = suggestRecipes(
      [{ id: 'r1', title: 'Dressing', body: recipe }],
      new Map(),
      onHand(pantry, k),
      '2026-12-05',
      5,
      k,
    );
    expect(s).toMatchObject({ onHand: 2, total: 2, missing: [] });
  });
});

// One merge for the app's Merge and merge_ingredients (2026-12-07).
describe('merging one ingredient into another', () => {
  const id = (c: string) => 'i-' + c.repeat(22);
  const [K, G, O, P] = [id('K'), id('G'), id('O'), id('P')];

  it('gives keep every name, its own first, the facts it lacks and gone in was', () => {
    const made = ingredientMerge(
      { id: K, names: ['eggs', 'egg'], section: 'Dairy', was: [P] },
      {
        id: G,
        names: ['large eggs', 'Egg'],
        section: 'Eggs',
        sold: { word: 'dozen', size: 12 },
        never: true,
        stock: 'have',
        amount: 'half a box',
        weekly: true,
        was: [O],
      },
      [],
    );
    expect(made).toEqual({
      set: {
        names: ['eggs', 'egg', 'large eggs'],
        was: [P, G, O],
        sold: { word: 'dozen', size: 12 },
        never: true,
        stock: 'have',
        amount: 'half a box',
        weekly: true,
      },
      remove: [],
      repoint: [],
    });
  });

  it('keeps what keep has, and never leaves either bought as the other', () => {
    // Keep bought as gone: it takes gone's own from, its per and unit cleared.
    expect(
      ingredientMerge(
        { id: K, names: ['juice'], from: { id: G, per: 3, unit: 'tbsp' } },
        { id: G, names: ['lemon'], from: { id: O } },
        [],
      ),
    ).toEqual({
      set: { names: ['juice', 'lemon'], was: [G], from: { id: O } },
      remove: ['from.per', 'from.unit'],
      repoint: [],
    });
    // Keep bought as gone, gone bought as keep: neither is bought as anything.
    expect(
      ingredientMerge(
        { id: K, names: ['a'], from: { id: G } },
        { id: G, names: ['b'], from: { id: K } },
        [],
      ),
    ).toMatchObject({ remove: ['from'] });
    // Keep's own from stays.
    const kept = ingredientMerge(
      { id: K, names: ['a'], from: { id: O, per: 2 } },
      { id: G, names: ['b'], from: { id: P } },
      [],
    );
    expect(kept).not.toHaveProperty('set.from');
    expect(kept).toMatchObject({ remove: [] });
  });

  it('re-points every other ingredient bought as gone', () => {
    const made = ingredientMerge({ id: K, names: ['lemons'] }, { id: G, names: ['lemon'] }, [
      { id: K },
      { id: G },
      { id: O, from: { id: G, per: 3, unit: 'tbsp' } },
      { id: P, from: { id: K } },
    ]);
    expect(made).toMatchObject({ repoint: [{ id: O, from: { id: K, per: 3, unit: 'tbsp' } }] });
  });

  it('refuses one into itself, too many names, and too many merged in', () => {
    expect(ingredientMerge({ id: K, names: ['a'] }, { id: K, names: ['a'] }, [])).toEqual({
      refused: 'An ingredient is not merged into itself.',
    });
    const names = (p: string) => Array.from({ length: 11 }, (_, i) => `${p}${i}`);
    expect(ingredientMerge({ id: K, names: names('a') }, { id: G, names: names('b') }, [])).toEqual(
      { refused: 'Together they have more than 20 names; remove some first.' },
    );
    const many = Array.from({ length: 100 }, (_, i) => 'i-' + String(i).padStart(22, 'x'));
    expect(
      ingredientMerge({ id: K, names: ['salt'], was: many }, { id: G, names: ['b'] }, []),
    ).toEqual({ refused: 'salt has had too many merged into it already.' });
  });
});
