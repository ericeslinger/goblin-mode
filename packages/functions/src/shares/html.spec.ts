import { describe, expect, it } from 'vitest';
import {
  MAX_DEPTH,
  MAX_INDENT,
  MAX_NESTING,
  STRETCH_LINES,
  escapeHtml,
  safeHref,
  shareBodyHtml,
  stretches,
  tooCostly,
} from './html';

/** Every tag the renderer may write, by name. */
const ALLOWED = new Set([
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'ul',
  'ol',
  'li',
  'input',
  'label',
  'blockquote',
  'pre',
  'code',
  'em',
  'strong',
  'del',
  'br',
  'hr',
  'a',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
]);
const ATTRIBUTES = new Set([
  'href',
  'rel',
  'start',
  'class',
  'type',
  'disabled',
  'checked',
  'align',
]);

/** Every tag and attribute in `html`, checked against what may be written. */
function expectOnlyAllowed(html: string): void {
  for (const [, name, attrs] of html.matchAll(/<\/?([a-zA-Z0-9]+)([^>]*)>/g)) {
    expect(ALLOWED, `tag <${name}>`).toContain(name.toLowerCase());
    // Every attribute is a name, and a value in double quotes or none.
    expect(attrs, `attributes of <${name}>`).toMatch(/^(\s[a-z]+(="[^"<>]*")?)*$/);
    for (const [, attr] of attrs.matchAll(/\s([a-zA-Z-]+)(?:="[^"]*")?/g)) {
      expect(ATTRIBUTES, `attribute ${attr} on <${name}>`).toContain(attr.toLowerCase());
    }
  }
  // Every href is http, https or mailto.
  for (const [, href] of html.matchAll(/href="([^"]*)"/g)) {
    expect(href).toMatch(/^(https?:\/\/|mailto:)/);
  }
}

/** The share's own photo addresses a spec gives, by n. */
const PHOTOS: Record<number, string> = {
  1: '/s/AbCdEfGhIjKlMnOpQrStUvWxYz012-_9/f/1?v=17',
  2: '/s/AbCdEfGhIjKlMnOpQrStUvWxYz012-_9/f/2?v=18',
};
const photos = (n: number) => (PHOTOS[n] ? { kind: 'image' as const, href: PHOTOS[n] } : undefined);
/** A share whose file 1 is a photo and 2 a PDF (step 5). */
const PDF_HREF = '/s/AbCdEfGhIjKlMnOpQrStUvWxYz012-_9/f/2?v=19';
const mixed = (n: number) =>
  n === 1
    ? { kind: 'image' as const, href: PHOTOS[1] }
    : n === 2
      ? { kind: 'pdf' as const, href: PDF_HREF }
      : undefined;
/** The download link the page draws for a shared PDF. */
const download = (href: string, words: string) =>
  `<a href="${href}" download rel="nofollow noopener">${words}</a>`;

/**
 * As expectOnlyAllowed, with an `<img>` too, whose only attributes are
 * src, alt and loading, and whose src is one of the share's own.
 */
function expectOnlyAllowedWithPhotos(html: string): void {
  const own = new Set(Object.values(PHOTOS));
  for (const [whole, src] of html.matchAll(/<img src="([^"]*)" alt="[^"<>]*" loading="lazy">/g)) {
    expect(own, whole).toContain(src.replace(/&amp;/g, '&'));
  }
  expect(html.match(/<img\b/g)?.length ?? 0).toBe(
    [...html.matchAll(/<img src="[^"]*" alt="[^"<>]*" loading="lazy">/g)].length,
  );
  expectOnlyAllowed(html.replace(/<img src="[^"]*" alt="[^"<>]*" loading="lazy">/g, ''));
}

describe('shareBodyHtml', () => {
  it('writes the app’s dialect: *bold*, _italic_, headings under the title', () => {
    const html = shareBodyHtml('# Glaze\n\nTwo parts *feldspar*, _one_ part ~~silica~~.');
    expect(html).toBe(
      '<h2>Glaze</h2>\n<p>Two parts <strong>feldspar</strong>, <em>one</em> part ' +
        '<del>silica</del>.</p>\n',
    );
  });

  it('writes lists, task lists as disabled checkboxes, quotes, code and rules', () => {
    const html = shareBodyHtml(
      '- eggs\n- milk\n\n3. three\n4. four\n\n- [ ] buy clay\n- [x] fire kiln\n\n' +
        '> a quote\n\n```\nlet x = 1 < 2;\n```\n\n---\n\nsay `a<b`',
    );
    expect(html).toContain('<ul>\n<li>eggs</li>\n<li>milk</li>\n</ul>');
    expect(html).toContain('<ol start="3">\n<li>three</li>');
    expect(html).toContain(
      '<li class="task"><label><input type="checkbox" disabled> buy clay</label></li>',
    );
    expect(html).toContain(
      '<li class="task"><label><input type="checkbox" disabled checked> fire kiln</label></li>',
    );
    expect(html).toContain('<blockquote>\n<p>a quote</p>\n</blockquote>');
    expect(html).toContain('<pre><code>let x = 1 &lt; 2;</code></pre>');
    expect(html).toContain('<hr>');
    expect(html).toContain('<code>a&lt;b</code>');
    expectOnlyAllowed(html);
  });

  it('shows raw HTML as its text, never as markup', () => {
    const hostile = [
      '<script>alert(1)</script>',
      'inline <img src=x onerror=alert(1)> here',
      '<iframe src="https://evil.example"></iframe>',
      '<style>body{display:none}</style>',
      '<a href="javascript:alert(1)">x</a>',
      '<div onclick="alert(1)">click</div>',
      '<!-- a comment --> and <svg onload=alert(1)>',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<base href="https://evil.example/">',
      '<form action="https://evil.example"><input name=p></form>',
    ].join('\n\n');
    const html = shareBodyHtml(hostile);
    expect(html).not.toMatch(/<(script|img|iframe|style|div|svg|meta|base|form|!--)/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    // Words like onerror= stay as words, never inside a tag.
    expectOnlyAllowed(html);
  });

  it('links only http, https and mailto; anything else is its text', () => {
    const html = shareBodyHtml(
      [
        '[ok](https://example.com/a?b=1&c=2)',
        '[mail](mailto:me@example.com)',
        '[js](javascript:alert(1))',
        '[js2](JaVaScRiPt:alert(1))',
        '[js3]( javascript:alert(1))',
        '[tab](java\tscript:alert(1))',
        '[data](data:text/html;base64,PHNjcmlwdD4=)',
        '[vb](vbscript:msgbox)',
        '[rel](/settings)',
        '[proto](//evil.example/x)',
        '[file](file:///etc/passwd)',
        '<javascript:alert(1)>',
        'https://bare.example/x',
      ].join('\n\n'),
    );
    expect(html).toContain(
      '<a href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer nofollow">ok</a>',
    );
    expect(html).toContain('<a href="mailto:me@example.com" rel="noopener noreferrer nofollow">');
    expect(html).toContain('<a href="https://bare.example/x"');
    for (const word of ['js', 'js2', 'js3', 'data', 'vb', 'rel', 'proto', 'file']) {
      expect(html).toContain(`<p>${word}</p>`);
    }
    expect(html).not.toMatch(/href="(?!https?:|mailto:)/);
    expect(html).not.toMatch(/javascript:alert\(1\)"/i);
    expectOnlyAllowed(html);
  });

  it('escapes every character HTML reads, entities included', () => {
    const html = shareBodyHtml('Tom & Jerry say "hi" & \'bye\' &lt;b&gt; &amp; &#x3C;script&#x3E;');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<script');
    expect(html).toContain('Tom &amp; Jerry say &quot;hi&quot; &amp; &#39;bye&#39;');
    // An entity in the note is read as markdown reads it, then escaped again.
    expect(html).toContain('&lt;b&gt;');
    expect(html).toContain('&lt;script&gt;');
    expectOnlyAllowed(html);
  });

  it('keeps an attribute closed whatever the link holds', () => {
    const html = shareBodyHtml('[x](https://a.example/"onmouseover="alert(1))');
    expect(html).not.toMatch(/"\s*onmouseover/);
    expectOnlyAllowed(html);
  });

  it('gives an image its alt text, a link on the web, never an <img>', () => {
    const html = shareBodyHtml(
      '![a kiln](https://img.example/k.jpg) ![](attachment:abc) ![x](javascript:alert(1))',
    );
    expect(html).not.toContain('<img');
    expect(html).toContain(
      '<a href="https://img.example/k.jpg" rel="noopener noreferrer nofollow">a kiln</a>',
    );
    expectOnlyAllowed(html);
  });

  it('shows a shared file, `f:<n>`, as its words when the page serves no copy of it (#374)', () => {
    const html = shareBodyHtml('![a kiln](f:1) and [Kiln log.pdf](f:2) ![](f:3)');
    expect(html).toBe('<p>a kiln and Kiln log.pdf image</p>\n');
    expectOnlyAllowed(html);
    // Nor when the caller has no address for it.
    expect(shareBodyHtml('![a kiln](f:1)', () => undefined)).toBe('<p>a kiln</p>\n');
  });

  it('draws the share’s own photo, `![caption](f:<n>)`, from the address it is given (#374)', () => {
    // The caption as the copy writes it, its marks escaped (publicCopy).
    const html = shareBodyHtml('Before\n\n![The \\*big\\* jar \\<3](f:1)\n\n![](f:2)', photos);
    expect(html).toBe(
      '<p>Before</p>\n' +
        `<p><img src="${PHOTOS[1]}" alt="The *big* jar &lt;3" loading="lazy"></p>\n` +
        `<p><img src="${PHOTOS[2]}" alt="" loading="lazy"></p>\n`,
    );
    expectOnlyAllowedWithPhotos(html);
  });

  it('draws only the copy’s own address as the grammar writes it; anything else is words', () => {
    // Each would read as f:1 once decoded, or is near it: none is a file.
    const near = [
      '![entity](f&#58;1)',
      '![hex](f&#x3A;1)',
      '![escaped](f\\:1)',
      '![percent](f%3A1)',
      '![angle](<f:1>)',
      '![titled](f:1 "t")',
      '![upper](F:1)',
      '![zero](f:01)',
      '![nought](f:0)',
      '![spaced]( f:1)',
      '![path](f:1/x)',
      '![query](f:1?v=2)',
      '![other](g:1)',
    ];
    for (const md of near) {
      const html = shareBodyHtml(md, photos);
      expect(html, md).not.toContain('<img');
      expectOnlyAllowed(html);
    }
    // A link to file n (a PDF's, step 5) is its words, never an image.
    expect(shareBodyHtml('[Kiln log](f:1)', photos)).toBe('<p>Kiln log</p>\n');
    // A reference image is its words.
    expect(shareBodyHtml('![jar][j]\n\n[j]: f:1', photos)).not.toContain('<img');
    // A number the caller has no address for is its caption.
    expect(shareBodyHtml('![third](f:3)', photos)).toBe('<p>third</p>\n');
  });

  it('never lets an address the caller gives break out of its attribute', () => {
    const href = '/s/x/f/1?v=1"><script>alert(1)</script>';
    const html = shareBodyHtml('![x](f:1)', () => ({ kind: 'image', href }));
    expect(html).not.toContain('<script');
    expect(html).toContain('src="/s/x/f/1?v=1&quot;&gt;&lt;script&gt;');
    const pdf = shareBodyHtml('[x](f:1)', () => ({ kind: 'pdf', href }));
    expect(pdf).not.toContain('<script');
    expect(pdf).toContain('href="/s/x/f/1?v=1&quot;&gt;&lt;script&gt;');
  });

  it('links the share’s own PDF, `[words](f:<n>)`, as a download, its words escaped (step 5)', () => {
    const html = shareBodyHtml('See [Kiln \\*log\\* <b>&amp;</b>](f:2) and ![kiln](f:1).', mixed);
    expect(html).toBe(
      `<p>See ${download(PDF_HREF, 'Kiln *log* &lt;b&gt;&amp;&lt;/b&gt;')} and ` +
        `<img src="${PHOTOS[1]}" alt="kiln" loading="lazy">.</p>\n`,
    );
    // A link with no words of its own still says what it is.
    expect(shareBodyHtml('[](f:2)', mixed)).toBe(`<p>${download(PDF_HREF, 'PDF')}</p>\n`);
    // Formatting in its words stays formatting, inside the link.
    expect(shareBodyHtml('[*Kiln* log](f:2)', mixed)).toBe(
      `<p>${download(PDF_HREF, '<strong>Kiln</strong> log')}</p>\n`,
    );
    // A photo's number as a link, or a PDF's as an image, is words.
    expect(shareBodyHtml('[kiln](f:1) ![log](f:2)', mixed)).toBe('<p>kiln log</p>\n');
    // Not as the grammar writes it, or no address for it: words.
    for (const md of [
      '[entity](f&#58;2)',
      '[escaped](f\\:2)',
      '[angle](<f:2>)',
      '[titled](f:2 "t")',
      '[upper](F:2)',
      '[ref][r]\n\n[r]: f:2',
      '<f:2>',
      '[third](f:3)',
    ]) {
      const out = shareBodyHtml(md, mixed);
      expect(out, md).not.toContain('download');
      expectOnlyAllowed(out);
    }
  });

  it('draws a photo inside a list, a quote and a long body’s later stretches', () => {
    const tail = '![late](f:2)';
    const body = [
      '- ![listed](f:1)',
      '> ![quoted](f:1)',
      ...Array.from({ length: 3 * STRETCH_LINES }, (_, i) => `line ${i}\n`),
      tail,
    ].join('\n');
    const html = shareBodyHtml(body, photos);
    expect(html.match(/<img /g)).toHaveLength(3);
    expect(html).toContain(`<img src="${PHOTOS[2]}" alt="late" loading="lazy">`);
    expectOnlyAllowedWithPhotos(html);
  });

  it('keeps a note’s lines as lines', () => {
    expect(shareBodyHtml('one\ntwo <b>')).toBe('<p>one<br>\ntwo &lt;b&gt;</p>\n');
  });

  it('writes wiki links and #tags as words', () => {
    expect(shareBodyHtml('See [[Kiln log|the log]] and [[Glaze]] #pottery')).toBe(
      '<p>See the log and Glaze #pottery</p>\n',
    );
  });

  it('survives nested markdown tricks without letting markup through', () => {
    const tricks = [
      '*[<b>](javascript:x)*',
      '[a](https://ok.example "<script>")',
      '[![x](javascript:y)](https://ok.example)',
      '`<script>` *`</code><script>`*',
      '> > > <img src=x>',
      '- [ ] <input type=text autofocus onfocus=alert(1)>',
      '| a | <b>b</b> |\n| - | - |\n| [x](javascript:1) | c |',
      '[ref]\n\n[ref]: javascript:alert(1)',
      'footnote[^1]\n\n[^1]: <script>x</script>',
    ].join('\n\n');
    const html = shareBodyHtml(tricks);
    expect(html).not.toMatch(/<(script|img|b>|input type="text")/i);
    expectOnlyAllowed(html);
  });

  it('shows nesting past MAX_DEPTH as text, and does not run away on deep input', () => {
    const deep = '>'.repeat(500) + ' deep';
    const html = shareBodyHtml(deep);
    expect(html).toContain('deep');
    expect((html.match(/<blockquote>/g) ?? []).length).toBeLessThanOrEqual(MAX_DEPTH);
    expectOnlyAllowed(html);
    const list = Array.from({ length: 200 }, (_, i) => `${'  '.repeat(i)}- item ${i}`).join('\n');
    expectOnlyAllowed(shareBodyHtml(list));
  });

  it('renders a long body, all of it escaped', () => {
    // About 60,000 characters; a typical note of 5,000 takes some 30 ms
    // in Node (DESIGN.md, Sharing a public copy, The Worker's cost).
    const long = 'a <script>x</script> *word*\n\n'.repeat(2_000);
    const started = Date.now();
    const html = shareBodyHtml(long);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(html).not.toContain('<script>');
    expect(html.match(/<strong>word<\/strong>/g)).toHaveLength(2_000);
    // One line of 100,000 characters, one paragraph.
    const line = shareBodyHtml(`<b>${'x'.repeat(100_000)}`);
    expect(line.startsWith('<p>&lt;b&gt;xxx')).toBe(true);
  });
});

describe('escapeHtml and safeHref', () => {
  it('escapes the five', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });

  it('takes only absolute http, https and mailto addresses', () => {
    expect(safeHref('https://a.example')).toBe('https://a.example/');
    expect(safeHref('mailto:x@y.example')).toBe('mailto:x@y.example');
    for (const bad of ['javascript:x', 'data:x', '/x', '//x.example', 'ftp://x', 'https://']) {
      expect(safeHref(bad)).toBeUndefined();
    }
  });
});

// Review of #343: shapes the grammar is slow on, at the 200,000-character
// cap. Before any guard: '> ' x100000 29 s, '_a' x100000 10 s, '[a](b'
// x40000 9.8 s, '![a](' x30000 5.4 s; under the first guard, 16 nested
// ordered markers on each of 8,000 lines 32.8 s. Every shape here must
// render under CEILING_MS on this machine (the worst measured, alone, was
// about 1.9 s: a flat checklist of 200,000 characters), all of it
// escaped, so a regression fails the gate.
const CAP = 200_000;
// Five times the worst measured, so suites run side by side in the gate
// do not fail it (review of #343).
const CEILING_MS = 10_000;
const fill = (unit: string) => unit.repeat(Math.ceil(CAP / unit.length)).slice(0, CAP);
const lines = (f: (i: number) => string) => {
  const out: string[] = [];
  for (let i = 0, n = 0; n < CAP; i++) {
    const l = f(i);
    out.push(l);
    n += l.length + 1;
  }
  return out.join('\n').slice(0, CAP);
};

/** Renders `body`, checks it took under the ceiling and wrote only allowed tags. */
function renderedSafely(body: string): string {
  const started = performance.now();
  const html = shareBodyHtml(body);
  expect(performance.now() - started).toBeLessThan(CEILING_MS);
  expectOnlyAllowed(html.replace(/<\/?pre( class="plain")?>/g, ''));
  return html;
}

describe('bodies the grammar is slow on (review of #343)', () => {
  const shapes: [string, () => string][] = [
    ['nested quotes on one line', () => fill('> ')],
    ['16 nested ordered markers a line', () => lines((i) => `${'1. '.repeat(16)}x${i}`)],
    ['16 nested unordered markers a line', () => lines((i) => `${'- '.repeat(16)}x${i}`)],
    ['8 nested markers, indented', () => lines((i) => `  ${'- '.repeat(8)}x${i}`)],
    ['quotes inside lists', () => lines((i) => `${'- > '.repeat(8)}x${i}`)],
    ['an outline 16 deep', () => lines((i) => `${'  '.repeat(i % 16)}- x${i}`)],
    ['two nested markers a line', () => lines((i) => `- - x${i}`)],
    ['a flat checklist', () => lines((i) => `- [ ] item ${i}`)],
    ['prose', () => lines(() => 'Some words *here* and [a link](https://x.example)\n')],
    ['reference definitions', () => lines((i) => `[d${i}]: https://x.example/${i}`)],
    ['reference uses', () => fill('[d1] ')],
    [
      'definitions and uses',
      () => lines((i) => (i % 2 ? `[d${i}]: https://x.example/` : `[d${i - 1}] x`)),
    ],
    ['an emphasis run', () => fill('_a')],
    ['emphasis lines', () => lines(() => '*a'.repeat(60))],
    ['link openers', () => fill('[a](b')],
    ['image openers', () => fill('![a](')],
    ['backtick runs', () => lines(() => '``a`'.repeat(40))],
    [
      'a wide table',
      () =>
        [
          '|' + 'a|'.repeat(500),
          '|' + '-|'.repeat(500),
          ...Array.from({ length: 200 }, () => '|' + 'x|'.repeat(500)),
        ]
          .join('\n')
          .slice(0, CAP),
    ],
    ['lines and rules', () => lines((i) => (i % 2 ? '---' : 'x'))],
    ['fences', () => lines((i) => (i % 2 ? '```' : 'x'))],
  ];
  for (const [name, make] of shapes) {
    it(`${name}: under ${CEILING_MS} ms, escaped`, { timeout: 60_000 }, () => {
      renderedSafely(make());
    });
  }

  it('shows only the costly stretch as plain text; the rest keeps its formatting', () => {
    const body = `# Glaze\n\nTwo parts *feldspar*.\n\n${'_a'.repeat(5_000)}\n\nAfter **it**.`;
    const html = renderedSafely(body);
    expect(html).toContain('<h2>Glaze</h2>');
    expect(html).toContain('<strong>feldspar</strong>');
    expect(html).toContain('<pre class="plain">_a_a');
    expect(html).toContain('After <strong>it</strong>.');
  });

  it('keeps an honest long checklist and table formatted', { timeout: 60_000 }, () => {
    const checklist = Array.from({ length: 3_000 }, (_, i) => `- [ ] item ${i}`).join('\n');
    const list = renderedSafely(checklist);
    expect(list).not.toContain('class="plain"');
    expect(list.match(/type="checkbox"/g)).toHaveLength(3_000);
    const table = [
      '|a|b|c|d|e|f|g|h|',
      '|-|-|-|-|-|-|-|-|',
      ...Array.from({ length: 300 }, (_, i) => `|${i}|b|c|d|e|f|g|h|`),
    ].join('\n');
    const rows = renderedSafely(table);
    expect(rows).not.toContain('class="plain"');
    expect(rows.match(/<tr>/g)).toHaveLength(301);
  });

  it('flattens nesting past MAX_NESTING, never inside fenced code', () => {
    const [deep] = stretches(`${'> '.repeat(100)}x`);
    expect(deep.lines[0]).toBe(`${'> '.repeat(MAX_NESTING)}x`);
    const [indented] = stretches(`${' '.repeat(500)}- x`);
    expect(indented.lines[0]).toBe(`${' '.repeat(MAX_INDENT)}- x`);
    const code = '```\n' + `${' '.repeat(100)}kept\n` + `${'> '.repeat(40)}kept\n` + '```';
    expect(stretches(code)[0].lines.join('\n')).toBe(code);
    expect(shareBodyHtml(code)).toContain(`${' '.repeat(100)}kept`);
  });

  it('parses a note shorter than a stretch whole, as before', () => {
    const note = Array.from({ length: STRETCH_LINES - 1 }, (_, i) => `line ${i}`).join('\n');
    expect(stretches(note)).toHaveLength(1);
  });

  it('never cuts inside fenced code', () => {
    const body = '```\n' + 'x\n'.repeat(5 * STRETCH_LINES) + '```\nafter';
    const parts = stretches(body);
    expect(parts[0].lines.join('\n')).toContain('x\n'.repeat(5 * STRETCH_LINES - 1));
    expect(tooCostly(parts[0].lines)).toBe(false);
  });
});
