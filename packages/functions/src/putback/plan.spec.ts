import { textHash } from '@mossgoblin/schema';
import { describe, expect, it } from 'vitest';
import {
  type NoteFacts,
  type RunFacts,
  RUN_SLACK_MS,
  didOf,
  nothingToPutBack,
  planPutBack,
  putBackSummary,
} from './plan';

const T = Date.parse('2026-11-08T10:00:00Z');
const DAY = 86_400_000;

const run = (over: Partial<RunFacts> = {}): RunFacts => ({
  id: 'r1',
  at: T,
  tool: 'add_lines',
  summary: 'Added 1 line to Shopping',
  device: 'claude',
  notes: [{ id: 'a', title: 'Shopping' }],
  ...over,
});

const note = (id: string, over: Partial<NoteFacts> = {}): NoteFacts => {
  const n = {
    id,
    body: `${id} body`,
    title: id,
    titleSource: 'user',
    archived: false,
    updatedAt: T,
    deviceId: 'claude',
    ...over,
  };
  // A plain note's body hash, as NoteCodec.hashText makes it.
  return { bodyHash: textHash(n.body), ...n };
};

const notes = (...ns: NoteFacts[]) => new Map(ns.map((n) => [n.id, n]));

describe('didOf', () => {
  it('reads a merge, a made note, an archive and an edit from the run', () => {
    expect(
      didOf(
        run({
          tool: 'merge_notes',
          notes: [
            { id: 'm', title: '' },
            { id: 'x', title: '' },
          ],
        }),
      ),
    ).toEqual(
      new Map([
        ['m', { kind: 'merged' }],
        ['x', { kind: 'original', into: 'm' }],
      ]),
    );
    // A split: the note keeps its first part; the record marks the pieces made.
    expect(
      didOf(
        run({
          tool: 'split_note',
          notes: [
            { id: 'a', title: '' },
            { id: 'p', title: '', made: true },
          ],
        }),
      ),
    ).toEqual(
      new Map<string, unknown>([
        ['a', { kind: 'edited', text: true }],
        ['p', { kind: 'created' }],
      ]),
    );
    expect(didOf(run({ tool: 'archive_note', summary: 'Archived a note' }))).toEqual(
      new Map([['a', { kind: 'edited', flip: 'archived', text: false }]]),
    );
    expect(didOf(run({ tool: 'update_note', summary: "Changed a note's title and tags" }))).toEqual(
      new Map([['a', { kind: 'edited', text: false }]]),
    );
    expect(
      didOf(run({ tool: 'update_note', summary: "Changed a note's text; Restored a note" })),
    ).toEqual(new Map([['a', { kind: 'edited', flip: 'restored', text: true }]]));
  });
});

describe('planPutBack', () => {
  it('writes back the text the run wrote over, verbatim, with its first-words title', () => {
    const a = note('a', { body: 'Shopping\n- [ ] limes', titleSource: 'words', baseHash: 'h' });
    const plan = planPutBack({
      run: run(),
      base: run(),
      depth: 0,
      notes: notes(a),
      textBefore: new Map([['a', 'Shopping list\n']]),
    });
    expect(plan).toEqual({
      writes: [
        { id: 'a', title: 'Shopping list', body: 'Shopping list\n', newTitle: 'Shopping list' },
      ],
      skipped: [],
    });
  });

  it('names a plain note by the heading of the text put back, over a model title (2026-12-05)', () => {
    const a = note('a', { body: 'tidied text', title: 'Tidy', titleSource: 'llm', baseHash: 'h' });
    const back = (n: NoteFacts, text: string) =>
      planPutBack({
        run: run(),
        base: run(),
        depth: 0,
        notes: notes(n),
        textBefore: new Map([['a', text]]),
      }).writes;
    expect(back(a, '# Kiln notes\ncone 6')).toEqual([
      { id: 'a', title: 'Kiln notes', body: '# Kiln notes\ncone 6', newTitle: 'Kiln notes' },
    ]);
    // No heading: the model's title stays, as before.
    expect(back(a, 'kiln notes')).toEqual([{ id: 'a', title: 'Tidy', body: 'kiln notes' }]);
    // A recipe is not named by a heading.
    const r = { ...a, kind: 'recipe', titleSource: 'user', title: 'Bread' };
    expect(back(r, '# Loaf')).toEqual([{ id: 'a', title: 'Bread', body: '# Loaf' }]);
  });

  it('keeps a title Eric set', () => {
    const plan = planPutBack({
      run: run(),
      base: run(),
      depth: 0,
      notes: notes(note('a', { title: 'Mine' })),
      textBefore: new Map([['a', 'before']]),
    });
    expect(plan.writes).toEqual([{ id: 'a', title: 'Mine', body: 'before' }]);
  });

  it('leaves a note written since alone, and one the run only named', () => {
    const r = run({
      tool: 'link_notes',
      notes: [
        { id: 'a', title: 'From' },
        { id: 'b', title: 'Target' },
      ],
    });
    const plan = planPutBack({
      run: r,
      base: r,
      depth: 0,
      notes: notes(
        note('a', { updatedAt: T + 1, deviceId: 'phone' }),
        note('b', { updatedAt: T - DAY, deviceId: 'phone' }),
      ),
      textBefore: new Map([['a', 'before']]),
    });
    expect(plan).toEqual({ writes: [], skipped: [{ id: 'a', title: 'a', why: 'changed' }] });
    expect(nothingToPutBack(plan)).toMatch(/changed since/);
  });

  it('counts a write stamped a moment before the record as the run’s own', () => {
    const plan = planPutBack({
      run: run(),
      base: run(),
      depth: 0,
      notes: notes(note('a', { updatedAt: T - RUN_SLACK_MS })),
      textBefore: new Map([['a', 'before']]),
    });
    expect(plan.writes).toHaveLength(1);
    // Another assistant's write is not this run's.
    const other = planPutBack({
      run: run(),
      base: run(),
      depth: 0,
      notes: notes(note('a', { deviceId: 'agent:Gemini CLI' })),
      textBefore: new Map([['a', 'before']]),
    });
    expect(other.writes).toEqual([]);
  });

  it('archives a note the run made, never deleting it', () => {
    const r = run({
      tool: 'create_note',
      summary: 'Wrote a new note',
      notes: [{ id: 'a', title: 'Shopping', made: true }],
    });
    const plan = planPutBack({
      run: r,
      base: r,
      depth: 0,
      notes: notes(note('a')),
      textBefore: new Map(),
    });
    expect(plan.writes).toEqual([{ id: 'a', title: 'a', archived: true }]);
  });

  it('puts back the text of a note Eric made a moment before the run (#211)', () => {
    // Made seconds before the run, but the record does not mark it made.
    const a = note('a', { body: 'Kiln\n- cone 6', baseHash: 'h' });
    const plan = planPutBack({
      run: run(),
      base: run(),
      depth: 0,
      notes: notes(a),
      textBefore: new Map([['a', 'Kiln\n']]),
    });
    expect(plan).toEqual({ writes: [{ id: 'a', title: 'a', body: 'Kiln\n' }], skipped: [] });
  });

  it('leaves alone a note an older record made, archiving nothing', () => {
    // Before `made`, a record named a note it made like any other.
    const r = run({ tool: 'create_note', summary: 'Wrote a new note' });
    const plan = planPutBack({
      run: r,
      base: r,
      depth: 0,
      notes: notes(note('a')),
      textBefore: new Map(),
    });
    expect(plan).toEqual({ writes: [], skipped: [{ id: 'a', title: 'a', why: 'unkept' }] });
  });

  it('brings back a merge’s originals and archives the merged note', () => {
    const r = run({
      tool: 'merge_notes',
      summary: 'Merged 2 notes into one',
      notes: [
        { id: 'm', title: 'Kiln' },
        { id: 'x', title: 'Kiln' },
        { id: 'y', title: 'Firing' },
      ],
    });
    const plan = planPutBack({
      run: r,
      base: r,
      depth: 0,
      notes: notes(
        note('m'),
        note('x', { archived: true, mergedInto: 'm' }),
        note('y', { archived: true, mergedInto: 'm' }),
      ),
      textBefore: new Map(),
    });
    expect(plan.writes).toEqual([
      { id: 'm', title: 'm', archived: true },
      { id: 'x', title: 'x', archived: false, mergedInto: null },
      { id: 'y', title: 'y', archived: false, mergedInto: null },
    ]);
  });

  it('unarchives what the run archived, and says when History lost the text', () => {
    const r = run({ tool: 'update_note', summary: "Changed a note's text; Archived a note" });
    const plan = planPutBack({
      run: r,
      base: r,
      depth: 0,
      notes: notes(note('a', { archived: true, baseHash: 'gone' })),
      textBefore: new Map(),
    });
    expect(plan.writes).toEqual([{ id: 'a', title: 'a', archived: false }]);
    expect(putBackSummary(r, plan)).toBe(
      "Put back “Changed a note's text; Archived a note”; History no longer had the text before for a note",
    );
  });

  it('puts back a put back by doing the run again', () => {
    const base = run({
      tool: 'merge_notes',
      summary: 'Merged 2 notes into one',
      at: T - DAY,
      notes: [
        { id: 'm', title: 'Kiln' },
        { id: 'x', title: 'Kiln' },
      ],
    });
    const back = run({
      id: 'putback-r1',
      tool: 'put_back',
      summary: 'Put back “Merged 2 notes into one”',
      device: 'agent:Mossgoblin~putback-r1',
      notes: [
        { id: 'm', title: 'Kiln' },
        { id: 'x', title: 'Kiln' },
      ],
    });
    const plan = planPutBack({
      run: back,
      base,
      depth: 1,
      notes: notes(
        note('m', { archived: true, deviceId: back.device }),
        note('x', { deviceId: back.device }),
      ),
      textBefore: new Map(),
    });
    expect(plan.writes).toEqual([
      { id: 'm', title: 'm', archived: false },
      { id: 'x', title: 'x', archived: true, mergedInto: 'm' },
    ]);
  });

  it('puts back a put back’s text from what it wrote over', () => {
    const back = run({ id: 'putback-r1', tool: 'put_back', device: 'pb' });
    const plan = planPutBack({
      run: back,
      base: run({ at: T - DAY }),
      depth: 1,
      notes: notes(note('a', { body: 'before', deviceId: 'pb' })),
      textBefore: new Map([['a', 'after the run']]),
    });
    expect(plan.writes).toEqual([{ id: 'a', title: 'a', body: 'after the run' }]);
  });

  it('writes nothing for a note already as the put back would leave it', () => {
    const plan = planPutBack({
      run: run(),
      base: run(),
      depth: 0,
      notes: notes(note('a', { body: 'same' })),
      textBefore: new Map([['a', 'same']]),
    });
    expect(plan).toEqual({ writes: [], skipped: [] });
    expect(nothingToPutBack(plan)).toBe('Nothing it changed is left to put back.');
  });

  describe('filing and a finished queue item (#206)', () => {
    const filed = (over: Partial<RunFacts> = {}) =>
      run({
        tool: 'refile',
        summary: 'Refiled Vase: tagged gift; stage glazed; filed under Pottery',
        notes: [
          { id: 'a', title: 'Vase', before: { tags: ['clay'], stage: null, parent: 'c-old' } },
        ],
        ...over,
      });
    const fields = { tags: ['clay', 'gift'], stage: 'glazed', parent: 'c-pottery' };

    it('reads filing as fields only with what it replaced kept', () => {
      expect(didOf(filed())).toEqual(new Map([['a', { kind: 'fields', text: false }]]));
      // The text only where the record kept the hash of the text it rewrote.
      expect(
        didOf(
          filed({ notes: [{ id: 'a', title: 'Kiln', before: { conceptType: null, body: 'h' } }] }),
        ),
      ).toEqual(new Map([['a', { kind: 'fields', text: true }]]));
      // A record from before #206 names the note only: nothing to put back.
      expect(didOf(filed({ notes: [{ id: 'a', title: 'Vase' }] }))).toEqual(new Map());
    });

    it('restores tags, parent and stage, deleting a field the run set from absent', () => {
      const plan = planPutBack({
        run: filed(),
        base: filed(),
        depth: 0,
        notes: notes(note('a', { fields })),
        textBefore: new Map(),
      });
      expect(plan).toEqual({
        writes: [
          {
            id: 'a',
            title: 'a',
            fields: { tags: ['clay'], stage: null, parent: 'c-old' },
            before: fields,
          },
        ],
        skipped: [],
      });
    });

    it('restores no text for a title that has the phrase in it', () => {
      const r = filed({
        summary: 'Refiled Notes: added the project sections: tagged gift',
        notes: [{ id: 'a', title: 'Notes: added the project sections', before: { tags: [] } }],
      });
      const plan = planPutBack({
        run: r,
        base: r,
        depth: 0,
        notes: notes(note('a', { body: 'Eric now', fields: { tags: ['gift'] } })),
        textBefore: new Map([['a', 'older text']]),
      });
      expect(plan.writes).toEqual([
        { id: 'a', title: 'a', fields: { tags: [] }, before: { tags: ['gift'] } },
      ]);
    });

    it('restores the text filing as a project rewrote, and records what it replaced', () => {
      const r = filed({
        summary: 'Refiled Kiln: filed as a project; added the project sections',
        notes: [{ id: 'a', title: 'Kiln', before: { conceptType: null, body: 'h-before' } }],
      });
      const plan = planPutBack({
        run: r,
        base: r,
        depth: 0,
        notes: notes(
          note('a', { body: 'Kiln\n\n## Overview', fields: { conceptType: 'project' } }),
        ),
        textBefore: new Map([['a', 'Kiln']]),
      });
      expect(plan.writes).toEqual([
        {
          id: 'a',
          title: 'a',
          body: 'Kiln',
          fields: { conceptType: null },
          before: { conceptType: 'project', body: textHash('Kiln\n\n## Overview') },
        },
      ]);
    });

    it('refuses a record without before, as before', () => {
      const r = filed({ notes: [{ id: 'a', title: 'Vase' }] });
      const plan = planPutBack({
        run: r,
        base: r,
        depth: 0,
        notes: notes(note('a', { fields })),
        textBefore: new Map([['a', 'before']]),
      });
      expect(plan).toEqual({ writes: [], skipped: [] });
    });

    it('leaves a note filed and written since alone', () => {
      const plan = planPutBack({
        run: filed(),
        base: filed(),
        depth: 0,
        notes: notes(note('a', { fields, updatedAt: T + 1, deviceId: 'phone' })),
        textBefore: new Map(),
      });
      expect(plan).toEqual({ writes: [], skipped: [{ id: 'a', title: 'a', why: 'changed' }] });
    });

    it('puts back a put back of filing by filing it again', () => {
      const back = run({
        id: 'putback-r1',
        tool: 'put_back',
        summary: 'Put back “Refiled Vase”',
        device: 'pb',
        notes: [{ id: 'a', title: 'Vase', before: fields }],
      });
      const plan = planPutBack({
        run: back,
        base: filed({ at: T - DAY }),
        depth: 1,
        notes: notes(note('a', { deviceId: 'pb', fields: { tags: ['clay'], parent: 'c-old' } })),
        textBefore: new Map(),
      });
      expect(plan.writes).toEqual([
        {
          id: 'a',
          title: 'a',
          fields,
          before: { tags: ['clay'], stage: null, parent: 'c-old' },
        },
      ]);
    });

    // finish_queued leaves the note's stamp as it was: Eric's, from before.
    const done = run({
      tool: 'finish_queued',
      summary: 'Did a note sent to it: Filed it',
      notes: [{ id: 'a', title: 'Vase', before: { sendState: 'queued', sendOutcome: null } }],
    });
    const sent = { sendState: 'done', sendOutcome: 'Filed it', sentAt: 'then' };

    it('queues a finished note again, its sentAt as it was', () => {
      const plan = planPutBack({
        run: done,
        base: done,
        depth: 0,
        notes: notes(note('a', { updatedAt: T - DAY, deviceId: 'phone', fields: sent })),
        textBefore: new Map(),
      });
      expect(plan.writes).toEqual([
        {
          id: 'a',
          title: 'a',
          fields: { sendState: 'queued', sendOutcome: null },
          before: { sendState: 'done', sendOutcome: 'Filed it' },
        },
      ]);
    });

    it('leaves a finished note Eric sent again or cleared since alone', () => {
      for (const fields of [{ sendState: 'queued', sentAt: 'now' }, {}]) {
        const plan = planPutBack({
          run: done,
          base: done,
          depth: 0,
          notes: notes(note('a', { updatedAt: T - DAY, deviceId: 'phone', fields })),
          textBefore: new Map(),
        });
        expect(plan).toEqual({ writes: [], skipped: [{ id: 'a', title: 'a', why: 'changed' }] });
      }
    });
  });

  it('puts back a reroute: the links and the text before its See also line (#235)', () => {
    const before = 'Kiln\nCone 6.';
    const after = `${before}\n\nSee also [[Pottery]]`;
    const reroute = run({
      id: 'reroute-putback-r1',
      tool: 'reroute',
      summary: 'Filed Kiln under Pottery',
      device: 'agent:Mossgoblin~reroute-putback-r1',
      notes: [{ id: 'k', title: 'Kiln', before: { body: textHash(before), links: [] } }],
    });
    expect(didOf(reroute)).toEqual(new Map([['k', { kind: 'fields', text: true }]]));
    const plan = planPutBack({
      run: reroute,
      base: reroute,
      depth: 0,
      notes: notes(
        note('k', {
          body: after,
          deviceId: 'agent:Mossgoblin~reroute-putback-r1',
          fields: { links: ['c-pottery'] },
        }),
      ),
      textBefore: new Map([['k', before]]),
    });
    expect(plan.writes).toEqual([
      {
        id: 'k',
        title: 'k',
        fields: { links: [] },
        body: before,
        before: { links: ['c-pottery'], body: textHash(after) },
      },
    ]);
  });

  it('names a note gone since', () => {
    const plan = planPutBack({
      run: run(),
      base: run(),
      depth: 0,
      notes: notes(),
      textBefore: new Map(),
    });
    expect(plan.skipped).toEqual([{ id: 'a', title: 'Shopping', why: 'gone' }]);
  });
});
