import { describe, expect, it } from 'vitest';
import {
  HEADING_TITLE_MAX,
  bodyTitle,
  cleanTitle,
  firstLine,
  firstWordsTitle,
  headingTitle,
  headingTitleOf,
  namedBy,
  wantsClaudeTitle,
} from './title';

describe('firstWordsTitle', () => {
  it('is empty for an empty or blank body', () => {
    expect(firstWordsTitle('')).toBe('');
    expect(firstWordsTitle('  \n\n ')).toBe('');
  });

  it('takes the first six words of the first non-empty line', () => {
    expect(firstWordsTitle('\nBuy a card for my nephew, he turns 9\nmore')).toBe(
      'Buy a card for my nephew,',
    );
  });

  it('drops markdown markers and wiki brackets', () => {
    expect(firstWordsTitle('## Sync with [[Vikas]]')).toBe('Sync with Vikas');
    expect(firstWordsTitle('- [ ] call the dentist')).toBe('call the dentist');
  });

  it('caps very long words with an ellipsis', () => {
    const title = firstWordsTitle('a'.repeat(100));
    expect(title).toHaveLength(60);
    expect(title.endsWith('…')).toBe(true);
  });
});

describe('first words and the first line, whatever ends a line (2026-12-05)', () => {
  it('stop at \\r\\n and at a lone \\r', () => {
    expect(firstWordsTitle('Buy milk\r\nand eggs')).toBe('Buy milk');
    expect(firstWordsTitle('Buy milk\rand eggs')).toBe('Buy milk');
    expect(firstWordsTitle('\r\n## Sync\r\nmore')).toBe('Sync');
    expect(firstLine('\r\n  call the bank \r\nmore')).toBe('call the bank');
    expect(firstLine('call the bank\rmore')).toBe('call the bank');
  });
});

describe('firstLine', () => {
  it('is the first non-empty line, trimmed', () => {
    expect(firstLine('\n  call the bank about the loan \nmore')).toBe(
      'call the bank about the loan',
    );
    expect(firstLine('  \n')).toBe('');
  });
});

describe('wantsClaudeTitle', () => {
  const body = 'call the bank about the loan';

  it('asks when a note is settled', () => {
    expect(wantsClaudeTitle(undefined, { body, settledAt: 5 })).toBe(true);
    expect(wantsClaudeTitle({ settledAt: 1 }, { body, settledAt: 5 })).toBe(true);
  });

  it('skips writes that do not settle it, short notes, and titles Eric set', () => {
    expect(wantsClaudeTitle({ settledAt: 5 }, { body, settledAt: 5 })).toBe(false);
    expect(wantsClaudeTitle(undefined, { body })).toBe(false);
    expect(wantsClaudeTitle(undefined, { body: 'milk eggs', settledAt: 5 })).toBe(false);
    expect(wantsClaudeTitle(undefined, { body, titleSource: 'user', settledAt: 5 })).toBe(false);
  });

  it('never asks for a plain note named by its heading (2026-12-05)', () => {
    const essay = '# Software, Creative Work and AI\n\nI have been thinking about it.';
    expect(wantsClaudeTitle(undefined, { body: essay, settledAt: 5 })).toBe(false);
    expect(
      wantsClaudeTitle(undefined, { body: essay, kind: 'text', titleSource: 'llm', settledAt: 5 }),
    ).toBe(false);
    // A template is not named by a heading: asked as before.
    expect(wantsClaudeTitle(undefined, { body: essay, kind: 'template', settledAt: 5 })).toBe(true);
    // A level-two heading is a section, not a name.
    expect(wantsClaudeTitle(undefined, { body: `#${essay}`, settledAt: 5 })).toBe(true);
  });
});

describe('headingTitle', () => {
  it('is the words of a first line that is a level-one heading', () => {
    expect(headingTitle('# Software, Creative Work and AI\nmore')).toBe(
      'Software, Creative Work and AI',
    );
    expect(headingTitle('#\tTabbed')).toBe('Tabbed');
    expect(headingTitle('   # Three spaces in')).toBe('Three spaces in');
  });

  it('is a whole heading, not its first six words', () => {
    const long = '# One two three four five six seven eight nine ten';
    expect(headingTitle(long)).toBe('One two three four five six seven eight nine ten');
    expect(firstWordsTitle(long)).toBe('One two three four five six');
  });

  it('reads a heading whatever ends its line: \\r\\n or a lone \\r (2026-12-05)', () => {
    expect(headingTitle('# Hello\r\nbody')).toBe('Hello');
    expect(headingTitle('# Hello\r')).toBe('Hello');
    expect(headingTitle('# Hello\rbody')).toBe('Hello');
    expect(headingTitle('\r\n\r\n# Later\r\nbody')).toBe('Later');
    expect(headingTitle('# Closed ##\r\n')).toBe('Closed');
    expect(headingTitle('text\r# not first')).toBeUndefined();
    const essay = '# Software, Creative Work and AI\r\n\r\nthoughts';
    expect(wantsClaudeTitle(undefined, { body: essay, settledAt: 5 })).toBe(false);
    expect(bodyTitle({ kind: 'text', titleSource: 'llm' }, essay)).toEqual({
      title: 'Software, Creative Work and AI',
      titleSource: 'words',
    });
  });

  it('passes over leading blank lines', () => {
    expect(headingTitle('\n  \n# Later heading\ntext')).toBe('Later heading');
  });

  it('is no title for a tag, a deeper heading or other text first', () => {
    expect(headingTitle('#T is a tag')).toBeUndefined();
    expect(headingTitle('## A section')).toBeUndefined();
    expect(headingTitle('###### Deep')).toBeUndefined();
    expect(headingTitle('Text first\n# Heading')).toBeUndefined();
    expect(headingTitle('    # Indented four: code')).toBeUndefined();
    expect(headingTitle('')).toBeUndefined();
  });

  it('drops a closing sequence but keeps a # inside the words', () => {
    expect(headingTitle('# Closed ##')).toBe('Closed');
    expect(headingTitle('# Notes on C#')).toBe('Notes on C#');
  });

  it('is no title for an empty heading', () => {
    expect(headingTitle('#')).toBeUndefined();
    expect(headingTitle('#   ')).toBeUndefined();
    expect(headingTitle('# ##\ntext')).toBeUndefined();
  });

  it('reads nothing as a heading after a frontmatter-like line', () => {
    expect(headingTitle('---\ntitle: x\n---\n# Heading')).toBeUndefined();
    expect(headingTitle('title: x\n# Heading')).toBeUndefined();
  });

  it('reads a code fence first as no heading', () => {
    expect(headingTitle('```\n# not a heading\n```')).toBeUndefined();
  });

  it('reads links as the words they show', () => {
    expect(headingTitle('# Sync with [[Vikas]]')).toBe('Sync with Vikas');
    expect(headingTitle('# Notes for [[c-pottery|Pottery]]')).toBe('Notes for Pottery');
    expect(headingTitle('# Read [the essay](https://example.com/x)')).toBe('Read the essay');
  });

  it('drops emphasis and code marks, not marks inside a word', () => {
    expect(headingTitle('# *Software*, _Creative_ Work and ~~AI~~')).toBe(
      'Software, Creative Work and AI',
    );
    expect(headingTitle('# **Bold** and `code`')).toBe('Bold and code');
    expect(headingTitle('# snake_case stays')).toBe('snake_case stays');
  });

  it('cuts a very long heading, with an ellipsis', () => {
    const title = headingTitle(`# ${'word '.repeat(60)}`)!;
    expect(title).toHaveLength(HEADING_TITLE_MAX);
    expect(title.endsWith('…')).toBe(true);
  });

  it('names plain notes only', () => {
    expect(headingTitleOf({ kind: 'text' }, '# Glaze')).toBe('Glaze');
    expect(headingTitleOf({}, '# Glaze')).toBe('Glaze');
    for (const kind of ['recipe', 'concept', 'clipping', 'template', 'mealplan', 'pantry'])
      expect(headingTitleOf({ kind }, '# Glaze')).toBeUndefined();
  });
});

describe('bodyTitle', () => {
  const essay = '# Software, Creative Work and AI\n\nI have been thinking.';
  const heading = { title: 'Software, Creative Work and AI', titleSource: 'words' };

  it('keeps a title Eric set, heading or not', () => {
    expect(bodyTitle({ kind: 'text', titleSource: 'user' }, essay)).toBeUndefined();
    expect(bodyTitle({ kind: 'text', titleSource: 'user' }, 'plain words')).toBeUndefined();
  });

  it('names a plain note by its heading over a model title or first words', () => {
    expect(bodyTitle({ kind: 'text', titleSource: 'llm' }, essay)).toEqual(heading);
    expect(bodyTitle({ kind: 'text', titleSource: 'words' }, essay)).toEqual(heading);
    expect(bodyTitle({}, essay)).toEqual(heading);
  });

  it('keeps a model title without a heading, but not through a restore', () => {
    expect(bodyTitle({ kind: 'text', titleSource: 'llm' }, 'call the bank')).toBeUndefined();
    expect(
      bodyTitle({ kind: 'text', titleSource: 'llm' }, 'call the bank', { restore: true }),
    ).toEqual({ title: 'call the bank', titleSource: 'words' });
  });

  it('gives first words back once the heading is gone', () => {
    expect(bodyTitle({ kind: 'text', titleSource: 'words' }, 'Software and AI, again')).toEqual({
      title: 'Software and AI, again',
      titleSource: 'words',
    });
  });

  it('names other kinds by first words, as before', () => {
    expect(bodyTitle({ kind: 'template', titleSource: 'words' }, '# Journal\n- mood')).toEqual({
      title: 'Journal',
      titleSource: 'words',
    });
    expect(bodyTitle({ kind: 'template', titleSource: 'words' }, `# ${'a '.repeat(10)}`)).toEqual({
      title: 'a a a a a a',
      titleSource: 'words',
    });
  });
});

describe('namedBy', () => {
  const body = '# Glaze tests\ncone 6';

  it('says who named a note', () => {
    expect(namedBy({ body, title: 'Mine', titleSource: 'user' })).toBe('user');
    expect(namedBy({ kind: 'text', body, title: 'Glaze tests', titleSource: 'words' })).toBe(
      'heading',
    );
    expect(namedBy({ kind: 'text', body: 'x', title: 'Kiln', titleSource: 'llm' })).toBe('llm');
    expect(namedBy({ kind: 'text', body: 'kiln', title: 'kiln', titleSource: 'words' })).toBe(
      'words',
    );
    // A model title not yet put right by the heading is still the model's.
    expect(namedBy({ kind: 'text', body, title: 'Kiln', titleSource: 'llm' })).toBe('llm');
  });
});

describe('cleanTitle', () => {
  it('takes one line without quotes, a label or a trailing period', () => {
    expect(cleanTitle('"Bank loan call."\n')).toBe('Bank loan call');
    expect(cleanTitle('Title: Loan rates')).toBe('Loan rates');
    expect(cleanTitle('x'.repeat(80))).toHaveLength(60);
  });
});
