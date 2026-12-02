import { describe, expect, it } from 'vitest';
import { type Shareable, publicCopy as copyOf } from './public-copy';

/** The copy's body alone, with nothing shared. */
const publicCopy = (body: string) => copyOf(body).body;

describe('publicCopy', () => {
  it('writes wiki links as their words, a label over the name', () => {
    expect(publicCopy('Fired with [[Vik]] at [[Kiln log|the kiln]].')).toBe(
      'Fired with Vik at the kiln.',
    );
  });

  it('keeps the words of a name that holds markdown’s marks as words', () => {
    expect(publicCopy('See [[2 * 3]] and [[a_b_c]] and [[x|a [y]]')).toBe(
      'See 2 \\* 3 and a\\_b\\_c and [[x|a [y]]',
    );
  });

  it('keeps tags, checkboxes, emphasis, links and headings as written', () => {
    const body =
      '# Glaze\n\n#pottery *bold* _it_\n\n- [ ] buy clay\n- [x] fire\n\n[site](https://x.example)';
    expect(publicCopy(body)).toBe(body);
  });

  it('drops the assistant’s @goblin mark, keeping the item', () => {
    expect(publicCopy('- [ ] find a cone 6 glaze @goblin\n- [x] done @GOBLIN  ')).toBe(
      '- [ ] find a cone 6 glaze\n- [x] done  ',
    );
    // Not at the end of a checkbox item: words.
    expect(publicCopy('ask @goblin later')).toBe('ask @goblin later');
  });

  it('drops a line saying why the assistant could not do an item, keeps its findings', () => {
    const body = [
      '- [x] cone 6 glazes',
      '  - ✳ Mossgoblin, from the web:',
      '    - Try Floating Blue',
      '- [ ] another @goblin',
      '  - ✳ Mossgoblin: could not reach the web just now',
    ].join('\n');
    expect(publicCopy(body)).toBe(
      [
        '- [x] cone 6 glazes',
        '  - ✳ Mossgoblin, from the web:',
        '    - Try Floating Blue',
        '- [ ] another',
      ].join('\n'),
    );
  });

  it('drops attached images the caller does not share; a web image stays', () => {
    expect(publicCopy('Pots: ![kiln.jpg](attachment:a1) ![x](https://img.example/x.png)')).toBe(
      'Pots:  ![x](https://img.example/x.png)',
    );
    expect(copyOf('![kiln.jpg](attachment:a1)').files).toEqual([]);
  });

  it('writes an attached file’s link as its words, never its id (#374)', () => {
    expect(
      publicCopy('See [Kiln log.pdf](attachment:p1) and [*glaze* notes](attachment:p2).'),
    ).toBe('See Kiln log.pdf and *glaze* notes.');
    // With a title, an empty link, an autolink and a definition: no id in any.
    const odd = [
      '[a.pdf](attachment:p1 "Kiln") [](attachment:p2) <attachment:p3> [ref][r]',
      '',
      '[r]: attachment:p4',
    ].join('\n');
    const out = publicCopy(odd);
    expect(out).not.toContain('attachment:');
    expect(out).not.toMatch(/p[1-4]/);
    expect(out.startsWith('a.pdf  ')).toBe(true);
  });

  it('names a shared attachment as file n, counting from 1 in body order (#374)', () => {
    const asked: string[] = [];
    const shareable: Shareable = (ref) => {
      asked.push(`${ref.attachmentId}:${ref.image ? 'image' : 'link'}:${ref.words}`);
      if (ref.attachmentId === 'heic') return undefined;
      return ref.image ? { kind: 'image' } : { kind: 'pdf', name: ref.words };
    };
    const body = [
      '![first](attachment:a1) [Kiln log.pdf](attachment:p1)',
      '![not yet](attachment:heic) ![again](attachment:a1)',
      '- [ ] [[Vik]] has ![b](attachment:a2) @goblin',
    ].join('\n');
    expect(copyOf(body, shareable)).toEqual({
      body: ['![first](f:1) [Kiln log.pdf](f:2)', ' ![again](f:1)', '- [ ] Vik has ![b](f:3)'].join(
        '\n',
      ),
      files: [
        { attachmentId: 'a1', kind: 'image' },
        { attachmentId: 'p1', kind: 'pdf', name: 'Kiln log.pdf' },
        { attachmentId: 'a2', kind: 'image' },
      ],
    });
    // Once for each attachment, in the order the body first names them.
    expect(asked).toEqual([
      'a1:image:first',
      'p1:link:Kiln log.pdf',
      'heic:image:not yet',
      'a2:image:b',
    ]);
  });

  it('keeps a shared file’s words and writes a caption’s marks as words (#374)', () => {
    const all: Shareable = (ref) => ({ kind: ref.image ? 'image' : 'pdf' });
    expect(copyOf('[*Kiln* [[Log]]](attachment:p1 "t")', all).body).toBe('[*Kiln* Log](f:1)');
    expect(copyOf('![a *b* [c]](attachment:a1)', all).body).toBe('![a b \\[c\\]](f:1)');
    expect(copyOf('[](attachment:p1)', all).body).toBe('[](f:1)');
    // An autolink has no words but its id: left out, never a file.
    expect(copyOf('<attachment:p1>', all)).toEqual({ body: '', files: [] });
    // An empty id is no attachment to share.
    expect(copyOf('![x](attachment:)', all)).toEqual({ body: '', files: [] });
    // A photo in a file's link: both files.
    expect(copyOf('[![cover](attachment:a1)](attachment:p1)', all)).toEqual({
      body: '[![cover](f:2)](f:1)',
      files: [
        { attachmentId: 'p1', kind: 'pdf' },
        { attachmentId: 'a1', kind: 'image' },
      ],
    });
  });

  it('shares nothing on a line the copy drops (#374)', () => {
    const all: Shareable = () => ({ kind: 'image' });
    expect(copyOf('- ✳ Mossgoblin: could not read ![x](attachment:a1)\nok', all)).toEqual({
      body: 'ok',
      files: [],
    });
  });

  it('writes an `f:` address Eric wrote himself as words, never a file (#374)', () => {
    const all: Shareable = () => ({ kind: 'image' });
    // `<f:3>` is no autolink (a scheme is two letters or more): text.
    expect(copyOf('![a *b*](f:1) [*my* words](F:2) <f:3> ![x](attachment:a1)', all)).toEqual({
      body: 'a b *my* words <f:3> ![x](f:1)',
      files: [{ attachmentId: 'a1', kind: 'image' }],
    });
  });

  it('leaves an attachment in code as written', () => {
    const body = '`![x](attachment:a1)`';
    expect(copyOf(body, () => ({ kind: 'image' }))).toEqual({ body, files: [] });
  });

  it('leaves code exactly as it is', () => {
    const body = 'Use `[[x]]` for links.\n\n```\n[[Vik]] @goblin\n```';
    expect(publicCopy(body)).toBe(body);
  });

  it('is empty for an empty body', () => {
    expect(publicCopy('')).toBe('');
  });

  it('reads any nesting without running out of stack (review of #343)', () => {
    const deep = `${'> '.repeat(5_000)}[[Vik]] deep`;
    const out = publicCopy(deep);
    expect(out.endsWith('Vik deep')).toBe(true);
    const list = Array.from({ length: 300 }, (_, i) => `${'  '.repeat(i)}- [[n${i}]]`).join('\n');
    expect(publicCopy(list)).toContain('- n299');
  });
});
