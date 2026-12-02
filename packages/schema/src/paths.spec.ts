import { describe, expect, it } from 'vitest';
import { paths } from './model';

// Every `paths` builder called once, its string pinned (#349 pass 4,
// 2026-12-02): the measure report found most of them called in no unit
// spec. The rules, the functions and the app all build their paths
// here, so a builder that changes shape moves every reader with it;
// this says so. A builder added without a line here fails the first test.
const PINNED: { [K in keyof typeof paths]: [string, ...string[]] } = {
  user: ['users/u1'],
  notes: ['users/u1/notes'],
  note: ['users/u1/notes/n1', 'n1'],
  history: ['users/u1/notes/n1/history', 'n1'],
  reminders: ['users/u1/reminders'],
  devices: ['users/u1/devices'],
  settings: ['users/u1/settings/app'],
  modules: ['users/u1/settings/modules'],
  activity: ['users/u1/activity'],
  runs: ['users/u1/runs'],
  run: ['users/u1/runs/r1', 'r1'],
  proposals: ['users/u1/proposals'],
  attachments: ['users/u1/attachments'],
  feeds: ['users/u1/feeds'],
  feed: ['users/u1/feeds/f1', 'f1'],
  feedItems: ['users/u1/feedItems'],
  feedItem: ['users/u1/feedItems/i1', 'i1'],
  reader: ['users/u1/settings/reader'],
  readerServer: ['users/u1/settings/readerServer'],
  assistant: ['users/u1/settings/assistant'],
  keys: ['users/u1/settings/keys'],
  secrets: ['secrets/u1'],
  habits: ['users/u1/habits'],
  habit: ['users/u1/habits/h1', 'h1'],
  habitLogs: ['users/u1/habitLogs'],
  habitLog: ['users/u1/habitLogs/h1_2026-12', 'h1_2026-12'],
  usage: ['users/u1/usage/2026-12-02', '2026-12-02'],
  replaced: ['users/u1/notes/n1/replaced', 'n1'],
  attachmentFiles: ['users/u1/attachments/a1', 'a1'],
  // The one builder not under a uid: its only argument is the share id.
  share: ['shares/s1'],
};

describe('paths', () => {
  it('pins every builder', () => {
    expect(Object.keys(paths).sort()).toEqual(Object.keys(PINNED).sort());
  });

  it.each(Object.entries(PINNED))('builds %s', (name, [want, ...rest]) => {
    const build = paths[name as keyof typeof paths] as (...args: string[]) => string;
    const args = name === 'share' ? ['s1'] : ['u1', ...rest];
    expect(build.length).toBe(args.length);
    expect(build(...args)).toBe(want);
  });
});
