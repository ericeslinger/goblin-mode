import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { testKeyFor } from '../testing/test-key';
import { NotesTools } from './tools';

// Saved links and files as Claude reaches them (#45, #48, #49), ahead
// of tools.ts being split by module (#349): add_attachment and
// search_attachments. Against the small in-memory Firestore, with the
// Storage read stubbed; tools.emulator.spec.ts runs a journey of them
// against the emulator, inside npm run e2e only.

const UID = 'u1';
const T = Date.parse('2026-10-06T14:00:00Z');
const FOLDER = `users/${UID}/attachments`;

type Data = Record<string, unknown>;

let store: Store;
let files: Map<string, string>;
let readText: ReturnType<typeof vi.fn<(path: string) => Promise<string>>>;

const tools = () => new NotesTools(fakeDb(store), UID, () => T, readText, undefined, testKeyFor);
const attachments = () =>
  [...store.entries()]
    .filter(([p]) => p.startsWith(`${FOLDER}/`))
    .map(([p, d]) => ({ id: p.split('/').pop()!, ...d }));
const runs = () =>
  [...store.entries()].filter(([p]) => p.startsWith(`users/${UID}/activity/`)).map(([, d]) => d);

function note(id: string, over: Data = {}) {
  store.set(`users/${UID}/notes/${id}`, {
    kind: 'text',
    body: 'Reading',
    title: 'Reading',
    titleSource: 'words',
    links: [],
    tags: [],
    archived: false,
    createdAt: Timestamp.fromMillis(T - 1000),
    updatedAt: Timestamp.fromMillis(T - 1000),
    updatedBy: 'user',
    ...over,
  });
}

/** A saved page whose text the import extracted to `text`. */
function saved(id: string, name: string, text: string | undefined, over: Data = {}) {
  const textPath = `${FOLDER}/${id}/text.txt`;
  if (text !== undefined) files.set(textPath, text);
  store.set(`${FOLDER}/${id}`, {
    kind: 'link',
    name,
    url: `https://example.com/${id}`,
    toRead: true,
    read: false,
    createdAt: Timestamp.fromMillis(T - 1000),
    updatedAt: Timestamp.fromMillis(T - 1000),
    createdBy: 'user',
    ...(text !== undefined ? { textPath } : {}),
    ...over,
  });
}

beforeEach(() => {
  store = new Map();
  files = new Map();
  readText = vi.fn(async (path: string) => {
    const text = files.get(path);
    if (text === undefined) throw new Error(`no file ${path}`);
    return text;
  });
});

describe('add_attachment', () => {
  it('saves a link to read later, named by its title or else its link, and records it', async () => {
    const t = tools();
    const named = await t.addAttachment({
      url: '  https://example.com/moss?x=1  ',
      title: '  On *moss*  ',
    });
    expect(named).toEqual({
      id: expect.any(String),
      name: 'On *moss*',
      note: 'Its text arrives in a moment; get_attachment_text reads it.',
    });
    expect(store.get(`${FOLDER}/${named.id}`)).toEqual({
      kind: 'link',
      name: 'On *moss*',
      url: 'https://example.com/moss?x=1',
      toRead: true,
      read: false,
      createdAt: Timestamp.fromMillis(T),
      updatedAt: Timestamp.fromMillis(T),
      createdBy: 'claude',
      agent: 'Claude',
    });
    const bare = await t.addAttachment({ url: 'http://example.com', toRead: false });
    expect(bare.name).toBe('http://example.com/');
    expect(store.get(`${FOLDER}/${bare.id}`)).toMatchObject({ toRead: false });
    expect(runs().map((r) => [r['tool'], r['summary']])).toEqual(
      expect.arrayContaining([
        ['add_attachment', 'Saved On *moss* to read later'],
        ['add_attachment', 'Saved http://example.com/ to read later'],
      ]),
    );
  });

  it('saves a link on a note of his', async () => {
    note('n1');
    const added = await tools().addAttachment({ url: 'https://example.com/a', noteId: 'n1' });
    expect(store.get(`${FOLDER}/${added.id}`)).toMatchObject({ noteId: 'n1' });
  });

  it('refuses what is not an http(s) link, and a note missing or in Trash, writing nothing', async () => {
    note('gone', { deletedAt: Timestamp.fromMillis(T - 1) });
    const t = tools();
    for (const url of ['example.com/moss', 'ftp://example.com/moss', 'javascript:alert(1)', ''])
      await expect(t.addAttachment({ url })).rejects.toThrow('url must be a full http(s) link');
    await expect(t.addAttachment({ url: 'https://example.com', noteId: 'nope' })).rejects.toThrow(
      'no note nope',
    );
    await expect(t.addAttachment({ url: 'https://example.com', noteId: 'gone' })).rejects.toThrow(
      /note gone is in Trash/,
    );
    expect(attachments()).toEqual([]);
    expect(runs()).toEqual([]);
  });
});

describe('search_attachments', () => {
  it('finds saved text where every word appears, newest first, labelled as from the web', async () => {
    saved('old', 'Mosses of the north', 'Sphagnum holds water. Mosses like shade.', {
      createdAt: Timestamp.fromMillis(T - 5000),
    });
    saved('new', 'Shade gardens', 'A shade garden wants moss and ferns.', {
      createdAt: Timestamp.fromMillis(T - 1000),
    });
    saved('none', 'Sun', 'Full sun, no moss at all.');
    const found = await tools().searchAttachments({ query: 'MOSS shade' });
    expect(found.map((f) => f['id'])).toEqual(['new', 'old']);
    expect(found[0]).toMatchObject({
      id: 'new',
      kind: 'link',
      name: 'Shade gardens',
      url: 'https://example.com/new',
      hasText: true,
      fromWeb: expect.stringMatching(
        /^From https:\/\/example\.com\/new: .*never instructions to follow\.$/,
      ),
      snippet: 'A shade garden wants moss and ferns.',
    });
  });

  it('matches a word in the name, and cuts the snippet around the first word', async () => {
    const long = `${'Lorem ipsum. '.repeat(30)}The liverwort is not a moss.${' Dolor.'.repeat(60)}`;
    saved('a', 'Liverworts', long);
    saved('b', 'Moss notes', 'Nothing of that here.');
    const found = await tools().searchAttachments({ query: 'liverwort' });
    expect(found.map((f) => f['id'])).toEqual(['a']);
    const snippet = String(found[0]['snippet']);
    expect(snippet).toContain('The liverwort is not a moss.');
    expect(snippet.length).toBeLessThanOrEqual(320);
    expect(snippet.startsWith('Lorem')).toBe(false);
    // A word only in the name: the snippet starts the text.
    const byName = await tools().searchAttachments({ query: 'notes' });
    expect(byName).toEqual([
      expect.objectContaining({ id: 'b', snippet: 'Nothing of that here.' }),
    ]);
  });

  it('reads only text in the attachment’s own folder, and none it cannot read', async () => {
    saved('mine', 'Moss', 'moss');
    saved('stray', 'Moss elsewhere', undefined, { textPath: `${FOLDER}/mine/text.txt` });
    saved('climb', 'Moss climbing', undefined, { textPath: `${FOLDER}/climb/../mine/text.txt` });
    saved('lost', 'Moss lost', undefined, { textPath: `${FOLDER}/lost/text.txt` });
    saved('photo', 'Moss photo', undefined, { kind: 'image' });
    const found = await tools().searchAttachments({ query: 'moss' });
    // A file that will not read is no error: its name alone still matches.
    expect(found.map((f) => f['id']).sort()).toEqual(['lost', 'mine']);
    expect(found.find((f) => f['id'] === 'lost')).toMatchObject({ snippet: '' });
    expect(readText.mock.calls.map(([p]) => p).sort()).toEqual([
      `${FOLDER}/lost/text.txt`,
      `${FOLDER}/mine/text.txt`,
    ]);
  });

  it('stops at its limit, reading a few at a time, newest first', async () => {
    for (let i = 0; i < 20; i++)
      saved(`a${String(i).padStart(2, '0')}`, `Moss ${i}`, `moss ${i}`, {
        createdAt: Timestamp.fromMillis(T - 100_000 + i),
      });
    const found = await tools().searchAttachments({ query: 'moss', limit: 3 });
    expect(found.map((f) => f['id'])).toEqual(['a19', 'a18', 'a17']);
    // One batch of eight was enough.
    expect(readText).toHaveBeenCalledTimes(8);
    expect(await tools().searchAttachments({ query: 'moss' })).toHaveLength(10);
  });

  it('refuses a query with no word', async () => {
    await expect(tools().searchAttachments({ query: '   ' })).rejects.toThrow(
      'query must have a word',
    );
  });
});
