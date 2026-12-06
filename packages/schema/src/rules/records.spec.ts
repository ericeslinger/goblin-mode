import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Timestamp } from '../model';
import { RecordMapKey, SEALED_STAND_IN, defineRecord, sealedText } from '../records/def';
import { RECORDS } from '../records/registry';
// Read through Vite rather than node:fs: this package has no Node types.
import rules from '../../../../firestore.rules?raw';
import { validatorFor } from './generate';
import { RECORDS_BEGIN, RECORDS_END, missingChecks, recordsBlock } from './records';
import { recordCollection, renderRecordsBlock, rulesFor } from './registry';

// The records region of firestore.rules (2026-12-05, #392): what the
// generator makes of a definition, on made-up records shaped as
// Kitchen's will be, and that the committed region is the registry's.

const Week = z.object({
  v: z.literal(1),
  start: z.string(),
  slots: z.record(z.string(), z.object({ words: sealedText().optional() })),
  list: z.record(RecordMapKey, z.object({ text: sealedText().optional() })).optional(),
  names: z.array(z.string()).optional(),
  updatedAt: Timestamp,
});

const week = defineRecord({
  name: 'Week',
  module: 'kitchen',
  home: { collection: 'weeks', id: { pattern: '[0-9]{4}-[0-9]{2}-[0-9]{2}' } },
  schema: Week,
  version: 1,
  sealed: ['slots.*.words', 'list.*.text'],
  maps: { slots: { keys: ['Mon-dinner', 'Tue-dinner'] }, list: { maxKeys: 500 } },
  bounds: { start: { min: 10, max: 10 }, names: { min: 1, max: 20 } },
  example: (now) => ({
    id: '2026-12-07',
    data: {
      v: 1,
      start: '2026-12-07',
      slots: { 'Mon-dinner': { words: SEALED_STAND_IN } },
      list: { a: { text: SEALED_STAND_IN } },
      updatedAt: now(),
    },
  }),
  worstCase: () => ({ id: '2026-12-07', writes: [] }),
});

const meta = defineRecord({
  name: 'DishMeta',
  module: 'kitchen',
  home: { metaOf: 'recipe' },
  schema: z.object({
    v: z.literal(1),
    items: z.record(RecordMapKey, z.string()),
    note: z.string().optional(),
  }),
  version: 1,
  maps: { items: { maxKeys: 200 } },
  bounds: { note: { max: 500 } },
  example: () => ({ id: 'n1', data: { v: 1, items: {} } }),
  worstCase: () => ({ id: 'n1', writes: [] }),
});

const block = (defs: Parameters<typeof recordsBlock>[0], noteFields = ['kind', 'meta']) =>
  recordsBlock(defs, noteFields);

describe('recordsBlock', () => {
  it('gives a versioned record its id, maps and a v that never decreases', () => {
    const { block: out, problems } = block([week]);
    expect(problems).toEqual([]);
    expect(out).toContain("return id.matches('[0-9]{4}-[0-9]{2}-[0-9]{2}')");
    expect(out).toContain('&& isValidWeek(data)');
    expect(out).toContain(
      "&& data.slots is map && data.slots.keys().hasOnly(['Mon-dinner', 'Tue-dinner'])",
    );
    expect(out).toContain(
      "&& (!('list' in data) || (data.list is map && data.list.size() <= 500))",
    );
    expect(out).toContain('match /weeks/{id} {');
    expect(out).toContain('allow read, delete: if isOwner(uid);');
    expect(out).toContain(
      'allow create: if isOwner(uid) && isWeekRecord(id, request.resource.data);',
    );
    expect(out).toContain(
      "|| ('v' in request.resource.data && request.resource.data.v >= resource.data.v))",
    );
    // Bounded strings and lists, by size; an optional one only when there.
    expect(out).toContain('&& data.start.size() >= 10 && data.start.size() <= 10');
    expect(out).toContain(
      "&& (!('names' in data) || (data.names.size() >= 1 && data.names.size() <= 20))",
    );
    // No fence and no checked entries: one function and one match.
    expect(out).toContain('function isNoteKindOpen(kind) {\n        return true;');
    expect(out).not.toContain('Changed(');
  });

  it('checks a version as a literal in the validator, a record’s as any up to its own', () => {
    expect(validatorFor({ name: 'Week', schema: Week }, Timestamp)).toContain('&& data.v == 1');
    // A registered record (review of #395): an older build's merge into a
    // newer document leaves v as stored, and a document from before
    // versions has none; that v never decreases is the update rule's.
    const record = validatorFor(recordCollection(week), Timestamp);
    expect(record).toContain(
      "&& (!('v' in data) || (data.v is int && data.v >= 0 && data.v <= 1))",
    );
    expect(record).toContain("data.keys().hasAll(['start', 'slots', 'updatedAt'])");
  });

  it('fences the note kinds a record replaces, on create and on a change of kind', () => {
    const fenced = defineRecord({ ...week, name: 'Plan', fences: ['mealplan', 'pantry'] });
    const { block: out } = block([fenced]);
    expect(out).toContain("return !(kind in ['mealplan', 'pantry']);");
    // The notes' match calls it on create, and on an update that changes the kind.
    expect(rules).toMatch(
      /allow create: if isOwner\(uid\) && isValidNote\(request\.resource\.data\)\n\s+&& isNoteKindOpen\(request\.resource\.data\.kind\)/,
    );
    expect(rules).toContain(
      '&& (request.resource.data.kind == resource.data.kind\n            || isNoteKindOpen(request.resource.data.kind))',
    );
  });

  // #392 stage 3 (2026-12-06): a kind fenced only once the gardener's
  // move has run, by its mark, a registered record's document.
  it('fences a kind once a mark exists, and refuses a mark no record holds', () => {
    const mark = defineRecord({
      ...week,
      name: 'Move',
      home: { collection: 'moves', id: { pattern: 'pantry' } },
      example: (now) => ({ ...week.example(now), id: 'pantry' }),
    });
    const once = defineRecord({
      ...week,
      name: 'Plan',
      fences: ['mealplan', { kind: 'pantry', once: 'moves/pantry' }],
    });
    const { block: out, problems } = block([mark, once]);
    expect(problems).toEqual([]);
    expect(out.replace(/\s+/g, ' ')).toContain(
      "return !(kind in ['mealplan']) && !(kind == 'pantry' && " +
        'exists(/databases/$(database)/documents/users/$(uid)/moves/pantry));',
    );
    expect(block([once]).problems).toContain(
      'Plan: fence pantry waits for moves/pantry, no registered record',
    );
    const wrongId = defineRecord({ ...once, fences: [{ kind: 'pantry', once: 'moves/other' }] });
    expect(block([mark, wrongId]).problems).toContain(
      'Plan: fence pantry waits for moves/other, no registered record',
    );
    // The committed rules fence the pantry so.
    expect(rules).toContain(
      '&& exists(/databases/$(database)/documents/users/$(uid)/kitchenMoves/pantry)',
    );
  });

  it('holds a note’s meta to the registered kinds, each with a v that never decreases', () => {
    const { block: out, problems } = block([meta]);
    expect(problems).toEqual([]);
    expect(out).toContain("&& next.meta.keys().hasOnly(['recipe'])");
    expect(out).toContain("(!('recipe' in next.meta) || (next.meta.recipe is map");
    expect(out).toContain('next.meta.recipe.items is map && next.meta.recipe.items.size() <= 200');
    expect(out).toContain('next.meta.recipe.v is int && next.meta.recipe.v <= 1');
    expect(out).toContain(
      "(!('note' in next.meta.recipe) || (next.meta.recipe.note.size() <= 500))",
    );
    expect(out).toContain('next.meta.recipe.v >= prev.meta.recipe.v');
    expect(block([meta], ['kind']).problems).toContain(
      'note meta is registered, but Note has no meta field',
    );
    // None registered: a note has none, which isValidNote already says.
    expect(block([]).block).toContain("return !('meta' in next);");
  });

  // Review of #398 (2026-12-06): a mark only the server writes, and a
  // note shut once its move has run.
  it('makes a server-only record readable and never written by a client', () => {
    const mark = defineRecord({ ...week, name: 'Move', serverOnly: true });
    const { block: out, problems } = block([mark]);
    expect(problems).toEqual([]);
    expect(out.replace(/\s+/g, ' ')).toContain(
      'match /weeks/{id} { allow read: if isOwner(uid); allow create, update, delete: if false; }',
    );
    const onMeta = defineRecord({ ...meta, serverOnly: true });
    expect(block([onMeta]).problems).toContain('DishMeta: only a collection record is server only');
    expect(rules.replace(/\s+/g, ' ')).toContain(
      'match /kitchenMoves/{id} { allow read: if isOwner(uid); allow create, update, delete: if false; }',
    );
  });

  it('shuts a note carrying a meta once a mark exists, but for the fields it opens', () => {
    const mark = defineRecord({
      ...week,
      name: 'Move',
      home: { collection: 'moves', id: { pattern: 'pantry' } },
      example: (now) => ({ ...week.example(now), id: 'pantry' }),
    });
    const shut = defineRecord({ ...meta, shut: { once: 'moves/pantry', open: ['archived'] } });
    const { block: out, problems } = block([mark, shut], ['kind', 'meta', 'archived']);
    expect(problems).toEqual([]);
    expect(out.replace(/\s+/g, ' ')).toContain(
      "return (!('meta' in prev && prev.meta is map && 'recipe' in prev.meta && " +
        'exists(/databases/$(database)/documents/users/$(uid)/moves/pantry)) || ' +
        "next.diff(prev).affectedKeys().hasOnly(['archived']));",
    );
    expect(block([shut], ['kind', 'meta', 'archived']).problems).toContain(
      'DishMeta: shut waits for moves/pantry, no registered record',
    );
    expect(block([mark, shut], ['kind', 'meta']).problems).toContain(
      'DishMeta: shut opens archived, not on Note',
    );
    expect(block([meta]).block.replace(/\s+/g, ' ')).toContain(
      'function isNoteChangeOpen(next, prev) { return true; }',
    );
    // The committed rules shut the moved pantry note, and the note rule calls it.
    expect(rules).toContain("&& 'pantry' in prev.meta");
    expect(rules).toContain('&& isNoteChangeOpen(request.resource.data, resource.data);');
  });

  it('refuses a definition at odds with its schema', () => {
    const bad = defineRecord({ ...week, version: 0, sealed: ['nope.*.x'] });
    const { problems } = block([bad]);
    expect(problems).toContain("Week: an unversioned record stores no 'v'");
    expect(problems).toContain('Week: sealed path nope.*.x names no field');
    expect(block([week, week]).problems).toContain('Week twice');
    const unchecked = defineRecord({
      ...week,
      maps: { list: { maxKeys: 5, entry: { name: 'E', schema: z.object({}) } } },
    });
    expect(block([unchecked]).problems.join()).toMatch(/needs fixed keys and maxChanged/);
  });
});

describe('the committed records region', () => {
  it('is the registry’s, with no problem', () => {
    const { block: out, warnings } = renderRecordsBlock();
    expect(warnings).toEqual([]);
    const start = rules.indexOf(RECORDS_BEGIN);
    const end = rules.indexOf(RECORDS_END);
    expect(start).toBeGreaterThan(0);
    expect(out.trim()).toBe(rules.slice(start, end + RECORDS_END.length).trim());
  });

  it('calls only hand-written checks firestore.rules defines', () => {
    expect(missingChecks(RECORDS, rules)).toEqual([]);
    const lost = defineRecord({ ...week, rules: { checks: ['isNowhere'] } });
    expect(missingChecks([lost], rules)).toEqual(['isNowhere']);
  });

  it('wants a check defined where the records region can call it (review of #395)', () => {
    const uses = defineRecord({ ...week, rules: { checks: ['isWeekOk'] } });
    const region = `      ${RECORDS_BEGIN}\n      ${RECORDS_END}`;
    const at = (where: 'outer' | 'users' | 'sibling') =>
      [
        'service cloud.firestore { match /databases/{database}/documents {',
        where === 'outer' ? '  function isWeekOk(data) { return true; }' : '',
        '  match /shares/{id} {',
        where === 'sibling' ? '    function isWeekOk(data) { return true; }' : '',
        '  }',
        '  match /users/{uid} {',
        // A brace in a string or a comment is not a block.
        "    function isA(d) { return d.id.matches('[a-z]{1,64}'); } // {",
        where === 'users' ? '    function isWeekOk(data) { return true; }' : '',
        region,
        '  }',
        '} }',
      ].join('\n');
    expect(missingChecks([uses], at('users'))).toEqual([]);
    expect(missingChecks([uses], at('outer'))).toEqual([]);
    expect(missingChecks([uses], at('sibling'))).toEqual(['isWeekOk']);
  });

  it('makes rules for a record that is not registered, for the rules tests', () => {
    const made = rulesFor(rules, [...RECORDS, week]);
    expect(made.warnings).toEqual([]);
    expect(made.missing).toEqual([]);
    expect(made.rules).toContain('function isValidWeek(data) {');
    expect(made.rules).toContain('match /weeks/{id} {');
    expect(rulesFor(rules).rules).toBe(rules);
  });

  it('holds habits as they were built by hand (#324)', () => {
    expect(rules).toContain(
      'allow create, update: if isOwner(uid) && isHabitRecord(id, request.resource.data);',
    );
    expect(rules).toContain(
      "return id.matches('[A-Za-z0-9-]{1,64}')\n          && isValidHabit(data)",
    );
    expect(rules).toContain("&& id == data.habit + '_' + data.month");
    expect(rules).toContain('return changed.size() <= 4');
    expect(rules).toContain("(!('31' in changed) || !('31' in m) || isHabitEntry(m['31']))");
    // One match per collection: the hand-written ones are gone.
    expect(rules.match(/match \/habits\//g)).toHaveLength(1);
    expect(rules.match(/match \/habitLogs\//g)).toHaveLength(1);
  });
});
