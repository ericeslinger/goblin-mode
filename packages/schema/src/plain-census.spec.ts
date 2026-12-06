import { describe, expect, it } from 'vitest';
import { textHash } from './merge';
import {
  CENSUS_KINDS,
  type CensusKind,
  RECORD_CENSUS,
  censusField,
  censusOf,
  recordVersionOf,
  shownId,
} from './plain-census';
import {
  SEALED_FIELDS,
  aadFor,
  habitAnswerAadFor,
  newDataKey,
  recordAadFor,
  sealText,
} from './sealed';
import { itemHash, noteTextHash, noteTitleHash, refileNamesHash } from './text-hash';

const key = newDataKey();
const has = () => key;
const UID = 'uid-1';
const NOTE = 'note-1';
const seal = (field: Parameters<typeof aadFor>[2], text: string) =>
  sealText(key, aadFor(UID, NOTE, field), text);
const sealRecord = (c: 'proposals' | 'runs', id: string, f: string, text: string) =>
  sealText(key, recordAadFor(UID, c, id, f as never), text);

// Words no field name or form contains, so a leak is plain to see.
const WORDS = {
  body: 'Quokka body of the note',
  title: 'Wombat title',
  synonym: 'Numbat',
  instructions: 'Platypus instructions',
  sendAsk: 'Echidna ask',
  sendOutcome: 'Bilby outcome',
  importError: 'Dingo failed import',
  source: 'Kookaburra page text',
  reason: 'Possum reason',
  item: 'Wallaby item to look up',
  answer: 'Cassowary answer',
};
const PLAIN_HASH = textHash(WORDS.body);
const KEYED_HASH = noteTextHash(NOTE, WORDS.body, has)!;
const PLAIN_ITEM_HASH = itemHash(NOTE, WORDS.item, 'plain', has)!;
const KEYED_ITEM_HASH = itemHash(NOTE, WORDS.item, 'sealed', has)!;
const KEYED_NAMES = refileNamesHash('c-x', 'numbat', has)!;

/** Every value the result holds, flattened, to search for the input's text. */
const said = (x: unknown) => JSON.stringify(x);
/** That nothing in `result` holds any of the given texts or hashes. */
function holdsNoneOf(result: unknown, ...also: string[]) {
  const out = said(result);
  for (const t of [...Object.values(WORDS), PLAIN_HASH, KEYED_HASH, ...also]) {
    expect(out).not.toContain(t);
  }
  // Nor a seal: the private-use sentinel never appears.
  expect(out).not.toContain('');
}

const sealedNote = () => ({
  body: seal('body', WORDS.body),
  title: seal('title', WORDS.title),
  synonyms: [seal('synonyms', WORDS.synonym)],
  instructions: seal('instructions', WORDS.instructions),
  sendAsk: seal('sendAsk', WORDS.sendAsk),
  sendOutcome: seal('sendOutcome', WORDS.sendOutcome),
  importError: seal('importError', WORDS.importError),
  source: { url: 'https://example.com', text: seal('source.text', WORDS.source) },
  baseHash: KEYED_HASH,
  titleHash: noteTitleHash(NOTE, WORDS.title, WORDS.body, has),
  tags: ['plain-on-purpose'],
});
const plainNote = () => ({
  body: WORDS.body,
  title: WORDS.title,
  synonyms: [WORDS.synonym],
  instructions: WORDS.instructions,
  sendAsk: WORDS.sendAsk,
  sendOutcome: WORDS.sendOutcome,
  importError: WORDS.importError,
  source: { url: 'https://example.com', text: WORDS.source },
  baseHash: PLAIN_HASH,
  titleHash: PLAIN_HASH,
});

describe('censusOf: notes', () => {
  it('finds every sealed field sealed, and the hashes keyed', () => {
    const c = censusOf('note', NOTE, sealedNote());
    for (const f of SEALED_FIELDS) expect(c.fields[f]).toBe('sealed');
    expect(c.fields['baseHash']).toBe('keyed');
    expect(c.fields['titleHash']).toBe('keyed');
    expect(c.plain).toEqual([]);
    expect(c.sealed).toBe(true);
    holdsNoneOf(c);
  });

  it('finds every sealed field plain, and the hashes plain', () => {
    const c = censusOf('note', NOTE, plainNote());
    expect(c.plain).toEqual([...SEALED_FIELDS, 'baseHash', 'titleHash']);
    expect(c.sealed).toBe(false);
    holdsNoneOf(c);
  });

  it('names only the plain fields of a mixed note, a list plain when any element is', () => {
    const c = censusOf('note', NOTE, {
      ...sealedNote(),
      title: WORDS.title,
      synonyms: [seal('synonyms', 'A'), WORDS.synonym],
      'source.text': undefined,
      source: { url: 'u', text: WORDS.source },
      baseHash: PLAIN_HASH,
    });
    expect(c.plain).toEqual(['title', 'synonyms', 'source.text', 'baseHash']);
    expect(c.fields['body']).toBe('sealed');
    expect(c.sealed).toBe(true);
    holdsNoneOf(c);
  });

  it('reads a dotted source.text as the schema does', () => {
    expect(censusOf('note', NOTE, { 'source.text': WORDS.source }).fields['source.text']).toBe(
      'plain',
    );
  });

  it('finds nothing in an empty note, and every field absent', () => {
    const c = censusOf('note', NOTE, {});
    for (const f of [...SEALED_FIELDS, 'baseHash', 'titleHash']) {
      expect(c.fields[f]).toBe('absent');
    }
    expect(c.plain).toEqual([]);
    expect(c.sealed).toBe(false);
    expect(censusOf('note', NOTE, undefined).plain).toEqual([]);
    expect(censusOf('note', NOTE, 'not a map').plain).toEqual([]);
  });

  it("counts '' stored plain as empty, and a '' hash as not known", () => {
    const c = censusOf('note', NOTE, { body: '', title: seal('title', ''), baseHash: '' });
    expect(c.fields['body']).toBe('empty');
    expect(c.fields['title']).toBe('sealed');
    expect(c.fields['baseHash']).toBe('absent');
    expect(c.plain).toEqual(['body']);
  });

  it('takes null as absent, a value of an unexpected type as other, and any string as text', () => {
    const c = censusOf('note', NOTE, {
      body: null,
      title: 42,
      synonyms: 'a single string',
      instructions: { text: WORDS.instructions },
      sendAsk: [],
      sendOutcome: [WORDS.sendOutcome],
      source: { text: 7 },
      baseHash: 12,
      titleHash: null,
    });
    expect(c.fields).toMatchObject({
      body: 'absent',
      title: 'other',
      // A lone string where a list belongs is still words in the clear.
      synonyms: 'plain',
      instructions: 'other',
      sendAsk: 'absent',
      sendOutcome: 'plain',
      'source.text': 'other',
      baseHash: 'other',
      titleHash: 'absent',
    });
    expect(c.plain).toEqual(['synonyms', 'sendOutcome']);
    expect(c.odd).toEqual(['title', 'instructions', 'source.text', 'baseHash']);
    holdsNoneOf(c);
  });

  it('reads a source that is not a map as the text it holds', () => {
    expect(censusOf('note', NOTE, { source: WORDS.source }).fields['source.text']).toBe('plain');
    expect(censusOf('note', NOTE, { source: 3 }).fields['source.text']).toBe('other');
    expect(censusOf('note', NOTE, { source: { url: 'u' } }).fields['source.text']).toBe('absent');
  });

  it('takes a list element that is not text as other, and a plain one as plain', () => {
    expect(censusOf('note', NOTE, { synonyms: [3, null] }).fields['synonyms']).toBe('other');
    expect(censusOf('note', NOTE, { synonyms: [3, WORDS.synonym] }).fields['synonyms']).toBe(
      'plain',
    );
    expect(
      censusOf('note', NOTE, { synonyms: [seal('synonyms', 'x'), { x: 1 }] }).fields['synonyms'],
    ).toBe('other');
    expect(censusOf('note', NOTE, { synonyms: [] }).fields['synonyms']).toBe('absent');
    expect(censusOf('note', NOTE, { synonyms: [''] }).fields['synonyms']).toBe('empty');
  });

  it('takes a seal prefix too short to be one as plain, and a malformed seal as sealed', () => {
    // isSealed goes by shape (sentinel, `mg`, digits, a dot), well formed or not.
    const c = censusOf('note', NOTE, {
      body: 'mg',
      title: 'mg1',
      instructions: 'mg1.',
      sendAsk: 'mg1.not-a-seal',
      baseHash: 'k1',
      titleHash: 'k.abc',
    });
    expect(c.fields).toMatchObject({
      body: 'plain',
      title: 'plain',
      instructions: 'sealed',
      sendAsk: 'plain',
      baseHash: 'plain',
      titleHash: 'plain',
    });
  });
});

describe('censusOf: History versions', () => {
  it('sealed, plain, mixed and empty', () => {
    const sealed = censusOf('version', 'v1', {
      body: seal('body', WORDS.body),
      title: seal('title', WORDS.title),
    });
    expect(sealed.plain).toEqual([]);
    expect(sealed.sealed).toBe(true);
    const plain = censusOf('version', 'v1', { body: WORDS.body, title: WORDS.title });
    expect(plain.plain).toEqual(['body', 'title']);
    const mixed = censusOf('version', 'v1', { body: seal('body', 'x'), title: WORDS.title });
    expect(mixed.plain).toEqual(['title']);
    expect(censusOf('version', 'v1', {}).fields).toEqual({ body: 'absent', title: 'absent' });
    expect(censusOf('version', 'v1', { body: 5, title: null }).fields).toEqual({
      body: 'other',
      title: 'absent',
    });
    holdsNoneOf([sealed, plain, mixed]);
  });
});

describe('censusOf: replaced texts', () => {
  it('reads the body and whether the id is a keyed hash', () => {
    const keyed = censusOf('replaced', KEYED_HASH, { body: seal('body', WORDS.body) });
    expect(keyed.fields).toEqual({ body: 'sealed', id: 'keyed' });
    expect(keyed.plain).toEqual([]);
    const plain = censusOf('replaced', PLAIN_HASH, { body: WORDS.body });
    expect(plain.fields).toEqual({ body: 'plain', id: 'plain' });
    const mixed = censusOf('replaced', PLAIN_HASH, { body: seal('body', WORDS.body) });
    expect(mixed.plain).toEqual(['id']);
    expect(censusOf('replaced', KEYED_HASH, {}).fields['body']).toBe('absent');
    expect(censusOf('replaced', KEYED_HASH, { body: 1 }).fields['body']).toBe('other');
    holdsNoneOf([keyed, plain, mixed]);
  });

  it('never shows a replaced text id, which is a hash of words', () => {
    expect(shownId('replaced', PLAIN_HASH)).toBe('(hash)');
    expect(shownId('replaced', KEYED_HASH)).toBe('(hash)');
  });
});

describe('censusOf: suggestions', () => {
  const ID = 'p1';
  const sealedProposal = () => ({
    kind: 'refile',
    reason: sealRecord('proposals', ID, 'reason', WORDS.reason),
    title: sealRecord('proposals', ID, 'title', WORDS.title),
    synonyms: [sealRecord('proposals', ID, 'synonyms', WORDS.synonym)],
    notes: [{ id: 'c-x', title: 'Sealed note' }],
    key: `refile:c-x:project:${KEYED_NAMES}`,
    status: 'applied',
    outcome: 'Merged into a sealed note',
  });

  it('a sealed one: fields sealed, notes labelled, key keyed', () => {
    const c = censusOf('proposal', ID, sealedProposal());
    expect(c.fields).toMatchObject({
      title: 'sealed',
      reason: 'sealed',
      synonyms: 'sealed',
      'notes.title': 'labelled',
      'notes.before.body': 'absent',
      key: 'keyed',
      outcome: 'labelled',
    });
    expect(c.plain).toEqual([]);
    expect(c.odd).toEqual([]);
    holdsNoneOf(c, KEYED_NAMES);
  });

  it('a plain one: every field plain, the key naming its names', () => {
    const c = censusOf('proposal', ID, {
      kind: 'refile',
      reason: WORDS.reason,
      title: WORDS.title,
      synonyms: [WORDS.synonym],
      notes: [{ id: 'c-x', title: WORDS.title }],
      key: `refile:c-x:project:numbat`,
      outcome: `${WORDS.synonym} already names another note`,
    });
    expect(c.plain).toEqual(['title', 'reason', 'synonyms', 'notes.title', 'key', 'outcome']);
    holdsNoneOf(c, 'numbat');
  });

  it('a mixed one, one note named in the clear among labelled ones', () => {
    const c = censusOf('proposal', ID, {
      ...sealedProposal(),
      notes: [
        { id: 'a', title: 'Sealed note' },
        { id: 'b', title: WORDS.title },
      ],
      outcome: `Linked Sealed note, ${WORDS.title}`,
    });
    expect(c.plain).toEqual(['notes.title', 'outcome']);
    holdsNoneOf(c, KEYED_NAMES);
  });

  const outcome = (o: unknown) =>
    censusOf('proposal', ID, { ...sealedProposal(), outcome: o }).fields['outcome'];

  it('takes as labelled only the fixed wordings its writers use', () => {
    // organize/apply.ts and organize/store.ts, as written now.
    for (const o of [
      'Already linked',
      'Linked Sealed note',
      'Linked Sealed note, Sealed note',
      'Merged into Sealed note',
      'Nothing left to change',
      'Something went wrong; try again',
      'Stopped partway; check the changes below',
      // An applied refile of a sealed concept (mcp/tools/organize.ts).
      'filed as a person',
      'filed as a concept',
      'filed as a project; added the project sections',
      'added another name',
      'added 3 other names',
      'filed as a mood; added 2 other names',
      // The 2026-11-15 migration's relabel.
      'Merged into a sealed note',
      'Linked a sealed note',
      'Linked 4 sealed notes',
      'Changed a sealed note',
      'Could not be done; it was about a sealed note',
    ]) {
      expect(outcome(o), o).toBe('labelled');
    }
  });

  it('takes every other outcome as plain: names, error messages, unknown wordings', () => {
    for (const o of [
      // The review of #376: a refile of a concept that was not sealed.
      'added other names: Quokka, Wombat',
      'added another name: Quokka',
      `Merged into ${WORDS.title}`,
      `Linked Sealed note, ${WORDS.title}`,
      `Nothing left to change; ${WORDS.synonym} already names another note`,
      'filed as a person; Numbat already names another note',
      // A failed suggestion stores the tool's error message (apply.ts).
      'nothing links to n1 by name: its title is empty or names another note; give it its own title first',
      'note c-quokka is archived',
      // Wordings no writer uses.
      'Done',
      'Linked',
      'Linked 2 notes',
      'filed as a wombat',
      'added -1 other names',
      'tagged Quokka',
      'Merged into  Sealed note',
      'Already linked.',
    ]) {
      expect(outcome(o), o).toBe('plain');
    }
    expect(outcome('')).toBe('empty');
    expect(outcome(undefined)).toBe('absent');
    expect(outcome(3)).toBe('other');
    const c = censusOf('proposal', ID, {
      ...sealedProposal(),
      outcome: 'added other names: Quokka, Wombat',
    });
    expect(c.plain).toEqual(['outcome']);
    holdsNoneOf(c, 'Quokka', 'Wombat', KEYED_NAMES);
  });

  it('a key that is not a refile, or a refile with no names, says nothing of names', () => {
    const key = (k: unknown) =>
      censusOf('proposal', ID, { ...sealedProposal(), key: k }).fields['key'];
    expect(key('link:a>b,c')).toBe('absent');
    expect(key('merge:a,b')).toBe('absent');
    expect(key('refile:c-x:person:')).toBe('absent');
    expect(key('refile:c-x::a:b')).toBe('plain');
    // A key of no shape `keyOf` makes is read as text.
    expect(key('rename:Quokka')).toBe('plain');
    expect(key('link:a>b:c')).toBe('plain');
    expect(key('')).toBe('empty');
    expect(key(null)).toBe('absent');
    expect(key(9)).toBe('other');
  });

  it('an empty one, and odd values', () => {
    const empty = censusOf('proposal', ID, {});
    expect(Object.values(empty.fields).every((f) => f === 'absent')).toBe(true);
    const odd = censusOf('proposal', ID, {
      reason: 4,
      title: null,
      synonyms: [null],
      notes: 'not a list',
    });
    expect(odd.fields).toMatchObject({
      reason: 'other',
      title: 'absent',
      synonyms: 'other',
      // A string where the list of notes belongs is words in the clear.
      'notes.title': 'plain',
    });
    expect(odd.plain).toEqual(['notes.title']);
    expect(odd.odd).toEqual(['reason', 'synonyms']);
    expect(censusOf('proposal', ID, { notes: [3] }).odd).toEqual(['notes.title']);
    expect(censusOf('proposal', ID, { notes: [{ title: '' }] }).plain).toEqual(['notes.title']);
  });
});

describe('censusOf: runs', () => {
  const keyedId = `item-${NOTE}-${KEYED_ITEM_HASH}`;
  const plainId = `item-${NOTE}-${PLAIN_ITEM_HASH}`;
  const sealedRun = (id: string) => ({
    kind: 'item',
    noteId: NOTE,
    itemText: sealRecord('runs', id, 'itemText', WORDS.item),
    itemKey: sealRecord('runs', id, 'itemKey', WORDS.item),
    outcome: sealRecord('runs', id, 'outcome', WORDS.sendOutcome),
    status: 'done',
  });

  it('a sealed item run under its keyed id', () => {
    const c = censusOf('run', keyedId, sealedRun(keyedId));
    expect(c.fields).toEqual({
      itemText: 'sealed',
      itemKey: 'sealed',
      outcome: 'sealed',
      id: 'keyed',
    });
    expect(c.plain).toEqual([]);
    expect(c.status).toBeUndefined();
    holdsNoneOf(c, KEYED_ITEM_HASH);
  });

  it('a sealed item run still under a plain id, by status', () => {
    for (const status of ['done', 'failed', 'requested', 'working'] as const) {
      const c = censusOf('run', plainId, { ...sealedRun(plainId), status });
      expect(c.plain).toEqual(['id']);
      expect(c.status).toBe(status);
      holdsNoneOf(c, PLAIN_ITEM_HASH);
    }
    expect(censusOf('run', plainId, { ...sealedRun(plainId), status: 'odd' }).status).toBe('other');
    expect(censusOf('run', plainId, { kind: 'item' }).status).toBe('other');
  });

  it('a plain run, and a mixed one', () => {
    const plain = censusOf('run', plainId, {
      kind: 'item',
      itemText: WORDS.item,
      itemKey: WORDS.item,
      outcome: WORDS.sendOutcome,
      status: 'working',
    });
    expect(plain.plain).toEqual(['itemText', 'itemKey', 'outcome', 'id']);
    expect(plain.status).toBe('working');
    const mixed = censusOf('run', keyedId, { ...sealedRun(keyedId), outcome: WORDS.sendOutcome });
    expect(mixed.plain).toEqual(['outcome']);
    holdsNoneOf([plain, mixed], PLAIN_ITEM_HASH, KEYED_ITEM_HASH);
  });

  it('a queued-note run has no item id to judge', () => {
    const c = censusOf('run', 'run-abc', { kind: 'queued-note', status: 'done' });
    expect(c.fields).toEqual({ itemText: 'absent', itemKey: 'absent', outcome: 'absent' });
    expect(c.plain).toEqual([]);
  });

  it('an empty run, and odd values', () => {
    expect(censusOf('run', 'r', {}).plain).toEqual([]);
    const odd = censusOf('run', 'r', { itemText: 1, itemKey: null, outcome: ['x'] });
    expect(odd.fields).toEqual({ itemText: 'other', itemKey: 'absent', outcome: 'plain' });
    // An item run whose id is not `item-{noteId}-{hash}` is not understood.
    expect(censusOf('run', 'item-', { kind: 'item' }).fields['id']).toBe('other');
    expect(censusOf('run', 'item-n1-', { kind: 'item' }).fields['id']).toBe('other');
    expect(censusOf('run', 'abc', { kind: 'item' }).odd).toEqual(['id']);
  });

  it('shows an item run id without its hash', () => {
    expect(shownId('run', plainId)).toBe(`item-${NOTE}-(hash)`);
    expect(shownId('run', keyedId)).toBe(`item-${NOTE}-(hash)`);
    expect(shownId('run', 'run-abc')).toBe('run-abc');
  });
});

describe('censusOf: activity', () => {
  const sealedEntry = () => ({
    tool: 'update_note',
    summary: 'Changed a sealed note',
    notes: [
      {
        id: NOTE,
        title: 'Sealed note',
        before: {
          body: KEYED_HASH,
          title: seal('title', WORDS.title),
          titleSource: 'words',
          synonyms: [seal('synonyms', WORDS.synonym)],
          importError: seal('importError', WORDS.importError),
          importState: 'failed',
        },
      },
    ],
    reminders: [{ id: 'r1', title: 'reminder text is plain on purpose' }],
  });

  it('a sealed entry: titles labelled, before.body keyed, before fields sealed', () => {
    const c = censusOf('activity', 'a1', sealedEntry());
    expect(c.fields).toMatchObject({
      'notes.title': 'labelled',
      'notes.before.body': 'keyed',
      'notes.before.title': 'sealed',
      'notes.before.synonyms': 'sealed',
      'notes.before.importError': 'sealed',
      'notes.before.instructions': 'absent',
    });
    expect(c.plain).toEqual([]);
    holdsNoneOf(c);
  });

  it('a plain entry', () => {
    const c = censusOf('activity', 'a1', {
      notes: [
        {
          id: NOTE,
          title: WORDS.title,
          before: {
            body: PLAIN_HASH,
            title: WORDS.title,
            synonyms: [WORDS.synonym],
            instructions: WORDS.instructions,
            sendAsk: WORDS.sendAsk,
            sendOutcome: WORDS.sendOutcome,
            importError: WORDS.importError,
          },
        },
      ],
      reminders: [],
    });
    expect(c.plain).toEqual([
      'notes.title',
      'notes.before.body',
      'notes.before.title',
      'notes.before.synonyms',
      'notes.before.instructions',
      'notes.before.sendAsk',
      'notes.before.sendOutcome',
      'notes.before.importError',
    ]);
    holdsNoneOf(c);
  });

  it('a mixed entry: one note of two named in the clear, null befores absent', () => {
    const c = censusOf('activity', 'a1', {
      notes: [
        sealedEntry().notes[0],
        { id: 'n2', title: WORDS.title, before: { body: null, sendAsk: null } },
      ],
    });
    expect(c.plain).toEqual(['notes.title']);
    expect(c.fields['notes.before.sendAsk']).toBe('absent');
    holdsNoneOf(c);
  });

  it('an empty entry, and odd values', () => {
    const empty = censusOf('activity', 'a1', { notes: [], reminders: [] });
    expect(empty.plain).toEqual([]);
    expect(Object.values(empty.fields).every((f) => f === 'absent')).toBe(true);
    const odd = censusOf('activity', 'a1', {
      notes: [null, 3, { title: 5, before: 'x' }, { before: { body: 7, title: 8 } }],
    });
    expect(odd.fields).toMatchObject({
      'notes.title': 'other',
      'notes.before.body': 'other',
      'notes.before.title': 'other',
      // A string where a map of values belongs is words in the clear.
      'notes.before': 'plain',
    });
    expect(odd.plain).toEqual(['notes.before']);
  });

  it("reads a before value under a key it does not know as text, and a note's plain fields not", () => {
    const c = censusOf('activity', 'a1', {
      notes: [
        {
          id: NOTE,
          title: 'Sealed note',
          before: {
            body: KEYED_HASH,
            tags: ['plain-on-purpose'],
            stage: 'doing',
            conceptType: 'person',
            importState: 'failed',
            quokka: WORDS.instructions,
          },
        },
      ],
    });
    expect(c.plain).toEqual(['notes.before.(unknown field)']);
    holdsNoneOf(c);
    const sealedUnknown = censusOf('activity', 'a1', {
      notes: [{ title: 'Sealed note', before: { quokka: seal('body', 'x') } }],
    });
    expect(sealedUnknown.plain).toEqual([]);
  });

  it('reads a source map in before as the note does', () => {
    const c = censusOf('activity', 'a1', {
      notes: [{ title: 'Sealed note', before: { source: { url: 'u', text: WORDS.source } } }],
    });
    expect(c.plain).toEqual(['notes.before.source.text']);
  });

  it('takes a summary by the notes its entry names', () => {
    const summary = (notes: unknown, s: unknown = 'Changed a sealed note') =>
      censusOf('activity', 'a1', { notes, summary: s }).fields['summary'];
    expect(summary([{ title: 'Sealed note' }, { title: 'Sealed note' }])).toBe('labelled');
    // Named in the clear: the summary may quote the title.
    expect(summary([{ title: 'Sealed note' }, { title: WORDS.title }])).toBe('plain');
    expect(summary([3])).toBe('plain');
    // Naming no note: reminders' text, plain on purpose, not read.
    expect(summary([])).toBe('unchecked');
    expect(summary(undefined)).toBe('unchecked');
    expect(summary([{ title: 'Sealed note' }], '')).toBe('absent');
    expect(summary([{ title: 'Sealed note' }], 4)).toBe('other');
    const unchecked = censusOf('activity', 'a1', { notes: [], summary: 'Snoozed a reminder' });
    expect(unchecked.unchecked).toEqual(['summary']);
    expect(unchecked.plain).toEqual([]);
  });
});

describe('censusOf: habit answers', () => {
  const LOG = 'h1_2026-11';
  const answer = (day: string, text: string) =>
    sealText(key, habitAnswerAadFor(UID, LOG, day), text);

  it('sealed, plain, mixed, empty and odd', () => {
    const sealed = censusOf('habitLog', LOG, {
      days: {
        '01': { state: 'done', answer: answer('01', WORDS.answer) },
        '02': { state: 'skipped' },
        '03': { state: 'done', noteId: 'n' },
      },
    });
    expect(sealed.fields).toEqual({ 'days.answer': 'sealed' });
    const plain = censusOf('habitLog', LOG, { days: { '01': { answer: WORDS.answer } } });
    expect(plain.plain).toEqual(['days.answer']);
    const mixed = censusOf('habitLog', LOG, {
      days: { '01': { answer: answer('01', 'x') }, '02': { answer: WORDS.answer } },
    });
    expect(mixed.plain).toEqual(['days.answer']);
    expect(censusOf('habitLog', LOG, {}).fields).toEqual({ 'days.answer': 'absent' });
    expect(censusOf('habitLog', LOG, { days: { '01': { state: 'done' } } }).plain).toEqual([]);
    expect(
      censusOf('habitLog', LOG, { days: { '01': null, '02': 3, '03': { answer: 4 } } }).fields,
    ).toEqual({ 'days.answer': 'other' });
    // A string where a day's entry or the days belong is words in the clear.
    expect(censusOf('habitLog', LOG, { days: { '01': WORDS.answer } }).plain).toEqual([
      'days.answer',
    ]);
    expect(censusOf('habitLog', LOG, { days: WORDS.answer }).plain).toEqual(['days.answer']);
    expect(censusOf('habitLog', LOG, { days: 5 }).odd).toEqual(['days.answer']);
    holdsNoneOf([sealed, plain, mixed]);
  });
});

describe('censusOf: every kind', () => {
  it('answers names and forms only, whatever it is given', () => {
    const everything = { ...plainNote(), notes: [{ title: WORDS.title }], days: {} };
    for (const kind of CENSUS_KINDS) {
      const c = censusOf(kind as CensusKind, `item-${NOTE}-${PLAIN_ITEM_HASH}`, everything);
      expect(c.kind).toBe(kind);
      for (const name of Object.keys(c.fields)) expect(name).toMatch(/^[A-Za-z. ()]+$/);
      holdsNoneOf(c, PLAIN_ITEM_HASH);
    }
  });
});

// The registered records (2026-12-05, #392): a record with sealed paths
// is a kind, and every record is counted by its stored version.
describe('the registered records', () => {
  it('reads each registered collection, the sealed ones as kinds', () => {
    expect(RECORD_CENSUS).toEqual([
      { kind: 'habit', collection: 'habits', label: 'habits', sealed: false, version: 0 },
      {
        kind: 'habitLog',
        collection: 'habitLogs',
        label: 'habit logs',
        sealed: true,
        version: 0,
      },
      {
        kind: 'ingredient',
        collection: 'ingredients',
        label: 'ingredients',
        sealed: true,
        version: 1,
      },
      {
        kind: 'kitchenMove',
        collection: 'kitchenMoves',
        label: 'kitchen moves',
        sealed: false,
        version: 1,
      },
      {
        kind: 'kitchenWeek',
        collection: 'kitchenWeeks',
        label: 'kitchen weeks',
        sealed: true,
        version: 1,
      },
      {
        kind: 'kitchenSettings',
        collection: 'kitchenSettings',
        label: 'kitchen settings',
        sealed: true,
        version: 1,
      },
    ]);
    expect(CENSUS_KINDS).toContain('habitLog');
    expect(CENSUS_KINDS).not.toContain('habit');
    expect(censusField('days.*.answer')).toBe('days.answer');
    expect(() => censusOf('habit', 'h1', {})).toThrow(/not a kind/);
  });

  it('counts a record by its version, absent as 0, never by a value', () => {
    expect(recordVersionOf('habitLog', { days: {} })).toEqual({ v: 0, state: 'current' });
    expect(recordVersionOf('habit', { v: 1 })).toEqual({ v: 1, state: 'newer' });
    expect(recordVersionOf('habit', { v: 'one' })).toEqual({ v: 'other', state: 'other' });
    expect(recordVersionOf('habit', { v: 1.5 })).toEqual({ v: 'other', state: 'other' });
    expect(recordVersionOf('habit', null)).toEqual({ v: 0, state: 'current' });
    expect(() => recordVersionOf('note', {})).toThrow(/not a registered record/);
  });
});
