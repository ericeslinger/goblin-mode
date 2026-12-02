import { describe, expect, it, vi } from 'vitest';

// The deployed surface is an API: the Worker routes to these names, so a
// rename breaks production without a type error. Adding a function means
// extending this table in the same commit.
const EXPORTS = [
  'health',
  'mcp',
  'noteHistory',
  'noteTitle',
  'trashSweep',
  'oauth',
  'proposalAccepted',
  'revertRun',
  'rerouteRun',
  'sendDuePush',
  'digestPush',
  'reminderScheduled',
  'reminderWake',
  'habitNudgePush',
  'habitNudgeScheduled',
  'habitNudgeWake',
  'attachmentUploaded',
  'attachmentDeleted',
  'attachmentCreated',
  'attachmentTranscribe',
  'recipeImport',
  'importPastedRecipe',
  'saveKey',
  'removeKey',
  'startRun',
  'agentRun',
  'itemAssigned',
  'noteArrived',
  'feedsRefresh',
  'refreshFeeds',
  'feedRemoved',
  'feedKindChanged',
  'stampFeedItems',
  'fetchArticle',
  'applyRetentionNow',
  'sweepArticles',
  'discoverFeeds',
  'indexArticles',
  'searchArticles',
  'importFeedlySaves',
  'publicShare',
  'shareDeleted',
  'shareWritten',
];

vi.mock('firebase-admin/app', () => ({ initializeApp: vi.fn() }));
// A storage trigger reads its default bucket from here when it loads,
// as a deploy provides.
process.env['FIREBASE_CONFIG'] ??= JSON.stringify({
  projectId: 'demo-boundary',
  storageBucket: 'demo-boundary.appspot.com',
});

describe('functions boundary', () => {
  it('exports exactly the registered functions', async () => {
    const mod = await import('./index');
    expect(Object.keys(mod).sort()).toEqual([...EXPORTS].sort());
    // The whole index imported cold: about 3 s alone, and it passed the
    // default 5 s beside the other projects in the gate (2026-12-02).
  }, 30_000);
});
