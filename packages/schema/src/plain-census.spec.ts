import { describe, expect, it } from 'vitest';
import { textHash } from './merge';
import { CENSUS_KINDS, type CensusKind, censusOf, shownId } from './plain-census';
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

  it('takes null as absent and a value that is not text as other, never plain', () => {
    const c = censusOf('note', NOTE, {
      body: null,
      title: 42,
      synonyms: 'a single string',
      instructions: { text: WORDS.instructions },
      sendAsk: [],
      source: { text: 7 },
      baseHash: 12,
      titleHash: null,
    });
    expect(c.fields).toMatchObject({
      body: 'absent',
      title: 'other',
      synonyms: 'other',
      instructions: 'other',
      sendAsk: 'other',
      'source.text': 'other',
      baseHash: 'other',
      titleHash: 'absent',
    });
    expect(c.plain).toEqual([]);
    holdsNoneOf(c);
  });

  it('leaves out list elements that are not text, as fieldValue does', () => {
    expect(censusOf('note', NOTE, { synonyms: [3, null] }).fields['synonyms']).toBe('absent');
    expect(censusOf('note', NOTE, { synonyms: [3, WORDS.synonym] }).fields['synonyms']).toBe(
      'plain',
    );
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
    expect(c.fields).toEqual({
      title: 'sealed',
      reason: 'sealed',
      synonyms: 'sealed',
      'notes.title': 'labelled',
      key: 'keyed',
      outcome: 'labelled',
    });
    expect(c.plain).toEqual([]);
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

  it('reads the outcomes as organize/apply.ts writes them', () => {
    const outcome = (o: unknown) =>
      censusOf('proposal', ID, { ...sealedProposal(), outcome: o }).fields['outcome'];
    expect(outcome('Linked Sealed note, Sealed note')).toBe('labelled');
    expect(outcome('Already linked')).toBe('labelled');
    expect(outcome('Merged into Sealed note')).toBe('labelled');
    expect(outcome(`Merged into ${WORDS.title}`)).toBe('plain');
    expect(outcome('added another name; tagged x')).toBe('labelled');
    expect(outcome(`Nothing left to change; a, b already names another note`)).toBe('plain');
    expect(outcome(undefined)).toBe('absent');
    expect(outcome(3)).toBe('other');
  });

  it('a key that is not a refile, or a refile with no names, says nothing of names', () => {
    const key = (k: unknown) =>
      censusOf('proposal', ID, { ...sealedProposal(), key: k }).fields['key'];
    expect(key('link:a>b,c')).toBe('absent');
    expect(key('merge:a,b')).toBe('absent');
    expect(key('refile:c-x:person:')).toBe('absent');
    expect(key('refile:c-x::a:b')).toBe('plain');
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
      'notes.title': 'absent',
    });
    expect(odd.plain).toEqual([]);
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
    // An item run whose id has lost its hash part has no hash to judge.
    expect(censusOf('run', 'item-', { kind: 'item' }).fields['id']).toBe('absent');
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
    });
    expect(odd.plain).toEqual([]);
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
    holdsNoneOf([sealed, plain, mixed]);
  });
});

describe('censusOf: every kind', () => {
  it('answers names and forms only, whatever it is given', () => {
    const everything = { ...plainNote(), notes: [{ title: WORDS.title }], days: {} };
    for (const kind of CENSUS_KINDS) {
      const c = censusOf(kind as CensusKind, `item-${NOTE}-${PLAIN_ITEM_HASH}`, everything);
      expect(c.kind).toBe(kind);
      for (const name of Object.keys(c.fields)) expect(name).toMatch(/^[A-Za-z.]+$/);
      holdsNoneOf(c, PLAIN_ITEM_HASH);
    }
  });
});
