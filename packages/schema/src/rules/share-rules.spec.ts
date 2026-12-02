import { describe, expect, it } from 'vitest';
import { SHARE_FILES_MAX, SHARE_FILE_ID_MAX, ShareFile } from '../model';
// Read through Vite rather than node:fs: this package has no Node types.
import rules from '../../../../firestore.rules?raw';

// A public copy's files are checked in firestore.rules by hand, not by a
// generated validator: twenty of those pass the rules' 1,000 expressions
// a request (2026-12-02, #374). This keeps the hand-written check and
// the schema from drifting apart.

function fn(name: string): string {
  const start = rules.indexOf(`function ${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return rules.slice(start, rules.indexOf('\n    }\n', start));
}

describe('firestore.rules: a public copy’s files', () => {
  it('reads every file the schema allows, and no more', () => {
    const files = fn('isShareFiles');
    expect(files).toContain(`return n <= ${SHARE_FILES_MAX}\n`);
    for (let i = 0; i < SHARE_FILES_MAX; i++) {
      expect(files).toContain(`(n <= ${i} || isShareFile(f[${i}]))`);
    }
    expect(files).not.toContain(`f[${SHARE_FILES_MAX}]`);
  });

  it('holds each file to the keys, id and kinds of `ShareFile`', () => {
    const file = fn('isShareFile');
    const keys = Object.keys(ShareFile.shape)
      .map((k) => `'${k}'`)
      .join(', ');
    expect(file).toContain(`e.keys().hasOnly([${keys}])`);
    expect(file).toContain(`e.attachmentId.matches('(?s).{1,${SHARE_FILE_ID_MAX}}')`);
    const kinds = ShareFile.shape.kind.options.map((k) => `'${k}'`).join(', ');
    expect(file).toContain(`e.kind in [${kinds}]`);
    // Every key but name is required: reading it fails a file without it.
    expect(ShareFile.shape.name.isOptional()).toBe(true);
    expect(ShareFile.shape.attachmentId.isOptional()).toBe(false);
    expect(ShareFile.shape.kind.isOptional()).toBe(false);
  });
});
