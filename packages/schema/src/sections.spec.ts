import { describe, expect, it } from 'vitest';
import { insertUnder } from './sections';

const under = (body: string, heading: string, add: string[]) => {
  const lines = body.split('\n');
  insertUnder(lines, heading, add);
  return lines.join('\n');
};

describe('insertUnder (#349)', () => {
  it('adds after the section’s last line of text, before its blank lines', () => {
    expect(under('## Produce\n- onions\n\n## Dairy\n- milk\n', 'produce', ['- leeks'])).toBe(
      '## Produce\n- onions\n- leeks\n\n## Dairy\n- milk\n',
    );
  });

  it('leaves a blank line under a heading with nothing in it yet', () => {
    expect(under('## Produce\n## Dairy', 'Produce', ['- leeks'])).toBe(
      '## Produce\n\n- leeks\n## Dairy',
    );
  });

  it('makes a new section at the end, after trimming blank lines', () => {
    expect(under('## Produce\n- onions\n\n\n', 'Dairy', ['- milk'])).toBe(
      '## Produce\n- onions\n\n## Dairy\n\n- milk\n',
    );
  });
});
