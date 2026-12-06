// The contract between the app, the functions and (later) the generated
// Firestore rules. Each schema value and its inferred type share a name.
//
// Write path per collection (2026-10-05), all under users/{uid}:
//
// | Collection | Writes | Why |
// | --- | --- | --- |
// | notes | client, direct | capture must work offline; owner-only, nothing derived |
// | notes/history | function only | written by a trigger on note writes |
// | reminders | client, direct | swipe to done/snooze must work offline |
// | devices | client, direct | the device's own push token |
// | settings | client, direct | theme and mode, changed offline (#24, 2026-10-06); the modules switched on (#126) |
// | activity | function only | "What assistants changed" records |
// | runs | function only | the garden's own agent runs (#144 step 3) |
// | proposals | function, plus the owner's accept or dismiss | nightly organize (#35) |
// | attachments | client, direct | a photo taken offline must be recorded offline (#43) |
// | notes/replaced | function only | texts writes replaced, for merges (2026-10-07) |
// | settings/keys | function only | a gardener's masked provider keys (#144) |
// | feeds | client, direct | the feeds followed (#159): an OPML import works offline; functions add fetch state |
// | feedItems | function, plus the owner's read and saved marks | the Reader's articles (#159), written by the fetcher |
// | settings/reader | client, direct | the Reader's folder order and switches (#159) |
// | settings/assistant | client, direct | the assistant's switches, e.g. garden on arrival (#214) |
// | settings/readerServer | function only | items stamped by module, so the app may filter (#248) |
// | habits | client, direct | a habit made or changed offline (#324); the assistant's through functions |
// | habitLogs | client, direct | a tick must work offline (#324); one doc per habit per month, id derived |
// | oauth (top level) | function only | MCP auth state, never client-readable |
// | secrets (top level) | function only | a gardener's encrypted provider keys (#144), never client-readable |
// | shares (top level) | client, direct | a note's public copy (2026-11-26): owner-only; public only as the page publicShare renders |
//
// Direct-write collections get shape validators generated from these
// schemas into firestore.rules; that generator lands with the first
// real client write (build order step 3). Claude's MCP writes go through
// functions and are validated against the same schemas there.
import { WEEKDAYS } from './mealplan';
import { isSealed } from './sealed';
import { z } from 'zod';

/**
 * A Firestore Timestamp from either SDK. Client and admin Timestamps are
 * different classes, so the contract checks the shape, not the class.
 */
export const Timestamp = z.custom<{ seconds: number; nanoseconds: number }>(
  (v) =>
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { seconds?: unknown }).seconds === 'number' &&
    typeof (v as { nanoseconds?: unknown }).nanoseconds === 'number',
  { message: 'expected a Firestore Timestamp' },
);
export type Timestamp = z.infer<typeof Timestamp>;

/**
 * `context` (#113, 2026-10-17): the one note, at id `context`, whose text
 * Claude is given on every connection.
 */
export const NoteKind = z.enum([
  'text',
  'sketch',
  'concept',
  'template',
  'context',
  'recipe',
  'mealplan',
  'pantry',
  /** An article filed from the Reader (#163, 2026-11-07): web text, labelled so for assistants. */
  'clipping',
]);
export type NoteKind = z.infer<typeof NoteKind>;

/**
 * How a document takes new material (#231, step 3 of #155, 2026-11-09):
 * presets over its Instructions for Claude, worded in `modes.ts`.
 */
export const NoteMode = z.enum(['list', 'log', 'synthesis']);
export type NoteMode = z.infer<typeof NoteMode>;

export const ConceptType = z.enum(['person', 'project', 'mood', 'other']);
export type ConceptType = z.infer<typeof ConceptType>;

/**
 * What a project needs (#41, Eric 2026-10-08): build, Claude work
 * (code, tooling); content, Eric writes and Claude does not.
 */
export const ProjectKind = z.enum(['build', 'content']);
export type ProjectKind = z.infer<typeof ProjectKind>;

/** Where a project stands (#41, Eric's six). */
export const ProjectStatus = z.enum([
  'active',
  'nearly-done',
  'maintenance',
  'waiting',
  'done',
  'new',
]);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

/**
 * How a template is used (#36): living, one note reused (the shopping
 * list); entry, a new note each time (a journal entry).
 */
export const TemplateMode = z.enum(['living', 'entry']);
export type TemplateMode = z.infer<typeof TemplateMode>;

export const TitleSource = z.enum(['words', 'llm', 'user']);
export type TitleSource = z.infer<typeof TitleSource>;

/** Who wrote it: Eric, or an assistant (`claude`, whichever one; see `agent`). */
export const Author = z.enum(['user', 'claude']);
export type Author = z.infer<typeof Author>;

/**
 * Which assistant wrote it, by the name its app registered with (#142):
 * "Claude", "Gemini CLI". Set on every write an assistant or the server
 * makes (updatedBy or createdBy `claude`, which means any assistant);
 * absent on writes before #142, which were all Claude's.
 */
export const AgentName = z.string().min(1).max(100);

/**
 * An assistant's name as stored: its app's registered name, kept to
 * letters, digits, spaces and plain punctuation, at most 60 characters.
 * It goes into note text (capture's `✳ <name>:`) and deviceIds, so no
 * newline, link, markup or emphasis gets through (review on #146).
 */
export function cleanAgentName(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} .,'()-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
}

/** The assistant a document names, read leniently: Claude when none. */
export function agentOf(data: { agent?: unknown }): string {
  return typeof data.agent === 'string' && data.agent.trim() ? data.agent : 'Claude';
}

/** Days a deleted note stays in Trash before the sweep removes it (#217). */
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 24 * 60 * 60_000;

/**
 * Whole days until a note deleted at `deletedAt` is gone for good, as
 * Trash says it ("gone in N days"): rounded up, never below 0.
 */
export function trashDaysLeft(deletedAt: number, now: number): number {
  return Math.max(0, Math.ceil((deletedAt + TRASH_MS - now) / (24 * 60 * 60_000)));
}

/**
 * How long a Send to an assistant ask, and its outcome, may be (#143),
 * in plain text. Each writer cuts its text to this before sealing it;
 * the stored fields carry no limit (2026-11-13), since a sealed value
 * is longer than its text.
 */
export const SEND_ASK_MAX = 500;
export const SEND_OUTCOME_MAX = 300;
/** A stored value that is sealed, or plain and at most `max` characters. */
const plainWithin = (max: number) => (value: string) => {
  // isSealed narrows what it is given; asked of a copy, `value` stays a string.
  const stored: unknown = value;
  return isSealed(stored) || value.length <= max;
};

export const Note = z.object({
  kind: NoteKind,
  body: z.string(),
  title: z.string(),
  titleSource: TitleSource,
  /** Only on concepts. People and projects will extend this later. */
  conceptType: ConceptType.optional(),
  /**
   * Only on projects (#41): the project this one belongs to. Grouping,
   * never ordering or dependency: sub-projects run side by side.
   */
  parent: z.string().optional(),
  projectKind: ProjectKind.optional(),
  projectStatus: ProjectStatus.optional(),
  /**
   * Only on projects (Eric, 2026-10-17): the stages the project's items
   * (its sub-projects and tasks) move through, in order, and the tags
   * they may carry. Data, so a new stage needs no new app.
   */
  stages: z.array(z.string()).optional(),
  itemTags: z.array(z.string()).optional(),
  /** Only on a sub-project: where it stands among its parent's `stages`. */
  stage: z.string().optional(),
  synonyms: z.array(z.string()).optional(),
  /** Ids of notes this note links to. */
  links: z.array(z.string()),
  tags: z.array(z.string()),
  /** Only on templates. Its schedule is a reminder naming it (`template`). */
  templateMode: TemplateMode.optional(),
  /**
   * How Claude fills in or tidies the note, kept out of the text Eric
   * writes in. On templates since #111 (2026-10-17), for the notes made
   * from it; a template from before still holds an "Instructions for
   * Claude" section in its body until the app moves it here. Since #231
   * (2026-11-09) also on plain notes, concepts and clippings
   * (`takesInstructions`).
   */
  instructions: z.string().optional(),
  /**
   * How the note takes new material (#231, 2026-11-09): a preset the
   * assistant reads with the instructions (`modeBrief`). On a template,
   * its living note inherits it (`effectiveMode`).
   */
  mode: NoteMode.optional(),
  /**
   * Only on recipes (#127, 2026-10-18) and clippings (#163): where it
   * came from (a page, an attached photo or PDF, the original text, the
   * Reader article it was filed from) and, for a recipe, how many it
   * serves.
   */
  source: z
    .object({
      url: z.string().optional(),
      attachmentId: z.string().optional(),
      text: z.string().optional(),
      feedItemId: z.string().optional(),
    })
    .optional(),
  servings: z.number().optional(),
  /**
   * Only on a recipe imported from its source url (#128, 2026-10-18):
   * the app asks with 'requested'; a function reads the page and says
   * 'done', or 'failed' with why in `importError`.
   */
  importState: z.enum(['requested', 'working', 'done', 'failed']).optional(),
  importError: z.string().optional(),
  /**
   * Only on meal plans (#129, 2026-10-18): the first day of the week the
   * plan covers, YYYY-MM-DD; its id is meals-<that day>.
   */
  periodStart: z.string().optional(),
  /**
   * Sent to an assistant (#143): Eric's Send to an assistant sets
   * `queued`, with what he asks in `sendAsk` and when in `sentAt`. His
   * own assistant, checking on a schedule (list_queue), does it and
   * marks it `done` with one line in `sendOutcome` (finish_queued).
   */
  sendState: z.enum(['queued', 'done']).optional(),
  /**
   * At most SEND_ASK_MAX characters of plain text, cut so by its writer
   * (the app's Send to). Since 2026-11-13 the limit holds only for a
   * plain value: it may be stored sealed (sealed-note.ts), and a sealed
   * value is longer than its text, so a limit on every stored value
   * would refuse a full ask once sealed, and put back, which checks
   * the note as stored, with it. A plain value is still held to it
   * here (review on #266), as the last check behind its writers.
   */
  sendAsk: z.string().refine(plainWithin(SEND_ASK_MAX)).optional(),
  sentAt: Timestamp.optional(),
  /**
   * At most SEND_OUTCOME_MAX characters of plain text, cut so by its
   * writer (finish_queued); a sealed value may be longer, as for
   * `sendAsk` (2026-11-13).
   */
  sendOutcome: z.string().refine(plainWithin(SEND_OUTCOME_MAX)).optional(),
  /** The run doing it now (#144 step 3), under `runs`, if Eric asked for one. */
  sendRun: z.string().optional(),
  /**
   * Sent by the server when the note first settled, not by Eric (#214,
   * Garden on arrival): the back says so. Cleared with the other send
   * fields when he takes it back or sends it himself.
   */
  sentOnArrival: z.boolean().optional(),
  /**
   * Leave this note alone (#229, step 2 of #155): Eric's own, never
   * sent on arrival; an assistant may read it but leaves its text and
   * filing as they are. He may still send it himself, with an ask.
   */
  gardenHold: z.boolean().optional(),
  /** The id of the template this note was made from. */
  fromTemplate: z.string().optional(),
  /** Merged away by Claude; kept so a merge can be undone. */
  archived: z.boolean(),
  mergedInto: z.string().optional(),
  /**
   * In Trash (#217): when Eric deleted it, on the device's clock. A
   * tombstone, so a delete works offline and Restore clears it; the
   * sweep removes the note for good `TRASH_DAYS` later.
   */
  deletedAt: Timestamp.optional(),
  /**
   * When Eric last left the note after changing it (a fresh note after
   * five minutes, New, or opening another note). Asks noteTitle for a
   * Claude title.
   */
  settledAt: Timestamp.optional(),
  /**
   * Written by noteTitle beside a model title (2026-11-22): the keyed
   * hash of that title and the text it was made from (`noteTitleHash`),
   * so a settle over the same text asks the model nothing. Only ever
   * keyed; a stale one only means the model is asked again.
   */
  titleHash: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  updatedBy: Author,
  agent: AgentName.optional(),
  /** The last device to write, so conflicts land in history. */
  deviceId: z.string(),
  /**
   * `textHash` of the text this body was written over, as the writer
   * last had it; '' when not known. A write over a newer text than that
   * is merged by noteHistory (#37).
   */
  baseHash: z.string().optional(),
  /**
   * The note's public copy, when it has one (2026-11-26, Eric): the id
   * of its `shares/{shareId}` document, which is also the link's
   * secret part. Set and cleared by Eric's app alone; a stopped share
   * clears it, and sharing again makes a new id (shares.ts).
   */
  shareId: z.string().optional(),
  /**
   * The note's meta (2026-12-05, #392 stage 2b; DESIGN.md, Records and
   * note meta): one typed, versioned entry per kind the registry
   * declares (`recipe` first, `RecipeMeta`), written with the note
   * through `noteMetaWrite`. The rules hold it to the registered kinds
   * (`isNoteMeta`); each entry's inside is zod's, in every writer.
   */
  meta: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});
export type Note = z.infer<typeof Note>;

/** What a public copy is of: a plain note or a recipe (2026-11-26). */
export const ShareKind = z.enum(['note', 'recipe']);
export type ShareKind = z.infer<typeof ShareKind>;

/** The longest title and body a public copy holds, in characters (shares.ts). */
export const SHARE_TITLE_MAX = 1000;
export const SHARE_BODY_MAX = 200_000;

/**
 * The most files a public copy names, the largest PDF it shares and the
 * most bytes of files it holds in all (2026-12-02, Eric, #374; DESIGN.md,
 * Sharing a public copy, Part 2). A photo has no cap of its own: the
 * copy re-encodes it to at most 2400 px. The byte caps are the copy
 * step's to keep (packages/functions); the rules hold the count.
 */
export const SHARE_FILES_MAX = 20;
export const SHARE_FILE_PDF_MAX_BYTES = 10 * 1024 * 1024;
export const SHARE_BYTES_MAX = 50 * 1024 * 1024;
/** The longest attachment id and PDF name a shared file holds. */
export const SHARE_FILE_ID_MAX = 64;
export const SHARE_FILE_NAME_MAX = 200;
/**
 * An attachment id a share may name: one path segment of Firestore's
 * auto id alphabet. The copy step copies no other (packages/functions,
 * shares/files.ts), and the app neither watches nor shares one that is
 * not (2026-12-03, review of #383: `attachment:a/b` in a body made its
 * listener throw).
 */
export const SHARE_ATTACHMENT_ID = new RegExp(`^[A-Za-z0-9_-]{1,${SHARE_FILE_ID_MAX}}$`);
export const isShareAttachmentId = (id: unknown): id is string =>
  typeof id === 'string' && SHARE_ATTACHMENT_ID.test(id);

/**
 * A photo or PDF a public copy shares (2026-12-02, Eric, #374): the copy
 * body names file n (1-based, its place in `Share.files`) as
 * `![caption](f:<n>)` or `[words](f:<n>)`, never by its attachment id.
 * `attachmentId` is the owner's attachment the server copies from; it
 * is never shown on the public page. `name` is a PDF's download name,
 * from its link's words; a photo goes as `<n>.<ext>`.
 */
export const ShareFile = z.object({
  attachmentId: z.string().min(1).max(SHARE_FILE_ID_MAX),
  kind: z.enum(['image', 'pdf']),
  name: z.string().max(SHARE_FILE_NAME_MAX).optional(),
});
export type ShareFile = z.infer<typeof ShareFile>;

/**
 * A note's public copy, `shares/{shareId}` (2026-11-26, Eric): the first
 * data outside `users/{uid}`, still its owner's alone in the rules; it
 * is public only as the page the `publicShare` function renders from it
 * for the link `/s/<shareId>` and, since 2026-12-02, its photos and
 * files. A snapshot, not live: the title and
 * body as the app wrote them when Eric shared the note or last updated
 * the copy, plain (never sealed) and with the app's machinery taken out
 * (`publicCopy`). Nothing else of the note is here: no tags, links,
 * history, reminders or assistant fields. `owner` and `noteId` let the
 * rules keep every change to the owner and let the app find its note;
 * neither is ever shown on the public page. `source` is a recipe's
 * link, when it has one. `files` (2026-12-02, #374) are the photos and
 * PDFs the body names as `f:<n>`, absent when it names none; the app
 * writes its photos there since part 2's step 4 (2026-12-02), and the
 * PDFs its body links since step 5 (2026-12-03).
 */
export const Share = z.object({
  owner: z.string().min(1),
  noteId: z.string().min(1),
  kind: ShareKind,
  title: z.string().max(SHARE_TITLE_MAX),
  body: z.string().max(SHARE_BODY_MAX),
  source: z.string().max(4096).optional(),
  files: z.array(ShareFile).max(SHARE_FILES_MAX).optional(),
  sharedAt: Timestamp,
  updatedAt: Timestamp,
});
export type Share = z.infer<typeof Share>;

/** Why history kept a version (packages/schema/src/history.ts). */
export const KeepReason = z.enum(['device', 'author', 'interval', 'deleted']);
export type KeepReason = z.infer<typeof KeepReason>;

/**
 * A note as it stood before a later write replaced it, kept under
 * notes/{id}/history by the noteHistory trigger (function-only).
 */
export const NoteVersion = z.object({
  body: z.string(),
  title: z.string(),
  /** When this version was written, and by whom, from where. */
  updatedAt: Timestamp,
  updatedBy: Author,
  agent: AgentName.optional(),
  deviceId: z.string(),
  /** When history kept it. */
  savedAt: Timestamp,
  reason: KeepReason,
});
export type NoteVersion = z.infer<typeof NoteVersion>;

export const Recurrence = z.object({
  freq: z.enum(['daily', 'weekdays', 'weekly']),
  /** Local time of day, "HH:MM". */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  /** IANA time zone the time is in. */
  tz: z.string().min(1),
});
export type Recurrence = z.infer<typeof Recurrence>;

export const ReminderStatus = z.enum(['open', 'done', 'snoozed']);
export type ReminderStatus = z.infer<typeof ReminderStatus>;

export const Reminder = z.object({
  text: z.string().min(1),
  /** None means Someday. */
  dueAt: Timestamp.optional(),
  recurrence: Recurrence.optional(),
  status: ReminderStatus,
  snoozedUntil: Timestamp.optional(),
  /** Drives push; absent when there is nothing to send. */
  nextFireAt: Timestamp.optional(),
  noteId: z.string().optional(),
  /**
   * A template's id: the reminder is that template's schedule, and
   * tapping it opens the template's note (#36).
   */
  template: z.string().optional(),
  /**
   * A project's task (one with `noteId` naming a project): where it
   * stands among the project's `stages`, and which of its `itemTags`
   * it carries (Eric, 2026-10-17).
   */
  stage: z.string().optional(),
  tags: z.array(z.string()).optional(),
  createdBy: Author,
  agent: AgentName.optional(),
});
export type Reminder = z.infer<typeof Reminder>;

/** A device that can receive web push: one per installed app. */
export const Device = z.object({
  /** The Firebase Cloud Messaging token for this device. */
  token: z.string().min(1),
  updatedAt: Timestamp,
});
export type Device = z.infer<typeof Device>;

/** The five themes (UX Spec, Brand and style; Eric, 2026-10-06). */
export const ThemeId = z.enum(['herbarium', 'night', 'moss', 'bog', 'pixel']);
export type ThemeId = z.infer<typeof ThemeId>;
export const ThemeMode = z.enum(['system', 'light', 'dark']);
export type ThemeMode = z.infer<typeof ThemeMode>;

/**
 * The screen a cold open of `/` lands on (#219, 2026-11-09): Home,
 * `note` (the default), Right Now, Kitchen, the Reader, or since
 * 2026-11-10 Podcasts (#245). `note` was a new note; since 2026-11-15
 * it means where he left off (#272, Eric), the stored value unchanged.
 */
export const StartOn = z.enum(['home', 'note', 'right-now', 'kitchen', 'reader', 'podcasts']);
export type StartOn = z.infer<typeof StartOn>;

/** The gardener's settings, one doc (`settings/app`), shared by devices. */
export const Settings = z.object({
  theme: ThemeId,
  mode: ThemeMode,
  /** Absent until chosen, and on every doc from before #219: `note`. */
  startOn: StartOn.optional(),
  /**
   * Home's tiles in the gardener's order (#222, 2026-11-09), by id.
   * Absent until arranged; a tile missing from it joins at the end.
   */
  homeTiles: z.array(z.string().min(1).max(40)).max(40).optional(),
  /** The tiles taken off Home in Arrange Home, by id (#222). */
  homeHidden: z.array(z.string().min(1).max(40)).max(40).optional(),
  updatedAt: Timestamp,
});
export type Settings = z.infer<typeof Settings>;

/**
 * One module's switch and its configuration (#126, Eric 2026-10-18).
 * The config's shape is the module's own; the rules check it is a map.
 */
export const ModuleSetting = z.object({
  enabled: z.boolean(),
  config: z.object({}).passthrough().optional(),
});
export type ModuleSetting = z.infer<typeof ModuleSetting>;

/**
 * The modules switched on, one doc (`settings/modules`), shared by
 * devices. Its own doc, not a field of `settings/app`: the theme writes
 * that doc whole. One field per module the app knows (MODULES).
 */
export const ModuleSettings = z.object({
  projects: ModuleSetting.optional(),
  kitchen: ModuleSetting.optional(),
  reader: ModuleSetting.optional(),
  podcasts: ModuleSetting.optional(),
  /** Habits (#324): its switch and `HabitsConfig` (habits.ts). */
  habits: ModuleSetting.optional(),
  updatedAt: Timestamp,
});
export type ModuleSettings = z.infer<typeof ModuleSettings>;

/** A note or reminder a Claude run touched, named as it was then. */
export const Touched = z.object({
  id: z.string().min(1),
  title: z.string(),
  /**
   * The run made this note, so putting it back archives it (#211,
   * 2026-11-09). Absent on a note it only changed, and on every record
   * from before.
   */
  made: z.boolean().optional(),
  /**
   * The value each field the run changed had before it, null where the
   * field was absent, so putting the run back restores them (#206,
   * 2026-11-09). Only filing (`refile`), `finish_queued` and a reroute
   * (#235) keep it, since History keeps text, not these fields, and a
   * put back of one keeps the values it replaced. Never the text
   * itself, which History
   * keeps: where the run rewrote it (filing as a project adds the
   * project sections), `body` holds the `textHash` of the text before,
   * the key History and the replaced texts are kept by.
   */
  before: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])).optional(),
});
export type Touched = z.infer<typeof Touched>;
/** A field's value before a run, as `Touched.before` keeps it (#206). */
export type FieldBefore = NonNullable<Touched['before']>[string];

/**
 * One Claude tool run that changed something, under `activity`
 * (function-only), shown in the app as What assistants changed (#34).
 */
export const Activity = z.object({
  at: Timestamp,
  /** The MCP tool, e.g. 'merge_notes'. */
  tool: z.string().min(1),
  /** One line saying what changed, for the gardener. */
  summary: z.string().min(1),
  notes: z.array(Touched),
  reminders: z.array(Touched),
  /** Which assistant made the change (#142); absent before, when it was Claude. */
  agent: AgentName.optional(),
  /**
   * The migration run that made the change (`migrateKitchen`, #392 stage
   * 2c, 2026-12-05), its agent `migration`: every entry of one run names
   * it, so the run's writes can be found and undone together.
   */
  migration: z.string().min(1).max(64).optional(),
});
export type Activity = z.infer<typeof Activity>;

export const ProposalKind = z.enum(['link', 'merge', 'refile']);
export type ProposalKind = z.infer<typeof ProposalKind>;

/**
 * open: waiting for the gardener. accepted and dismissed are the only
 * changes the app may make; applying, applied and failed are the
 * trigger's, as it runs the matching organize tool.
 */
export const ProposalStatus = z.enum([
  'open',
  'accepted',
  'dismissed',
  'applying',
  'applied',
  'failed',
]);
export type ProposalStatus = z.infer<typeof ProposalStatus>;

/**
 * A change the nightly organize run suggests (#35), under `proposals`.
 * Nothing changes until the gardener accepts it.
 */
export const Proposal = z.object({
  kind: ProposalKind,
  /** Why, in a sentence, for the gardener. */
  reason: z.string().min(1),
  /**
   * link: the note, then the notes it would link. merge: the notes, in
   * order. refile: the concept. Named as they were when proposed.
   */
  notes: z.array(Touched).min(1),
  /** merge: the merged note's title, if not the first note's. */
  title: z.string().optional(),
  /** refile: the concept's new type. */
  conceptType: ConceptType.optional(),
  /** refile: other names to add. */
  synonyms: z.array(z.string()).optional(),
  /** The same change proposed again has the same key, so it is not. */
  key: z.string().min(1),
  status: ProposalStatus,
  /** What applying it did, or why it could not. */
  outcome: z.string().optional(),
  createdAt: Timestamp,
  decidedAt: Timestamp.optional(),
  /** When the trigger began applying it; a stale claim is swept. */
  claimedAt: Timestamp.optional(),
});
export type Proposal = z.infer<typeof Proposal>;

/** What an attachment is (#43). */
export const AttachmentKind = z.enum(['image', 'pdf', 'link', 'drive']);
export type AttachmentKind = z.infer<typeof AttachmentKind>;

/** The largest file the app stores (Eric, 2026-10-06); storage.rules too. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** File types the app stores; storage.rules checks the same list. */
export const ATTACHMENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'application/pdf',
] as const;

/**
 * A file or link kept in the garden (#43), under `attachments`. Images
 * and PDFs live in Storage at `path` (users/{uid}/attachments/{id}/...);
 * links and Drive files are a URL. A note embeds one as
 * `![caption](attachment:<id>)`; one saved to read later need not be in
 * a note.
 */
export const Attachment = z.object({
  kind: AttachmentKind,
  /** The file's name, or the link's title. */
  name: z.string(),
  /** The note it belongs to, if any. */
  noteId: z.string().optional(),
  /** Images and PDFs: where the file is in Storage. */
  path: z.string().optional(),
  /** Links: the page. Drive files: where they open. */
  url: z.string().optional(),
  /** Drive files: the id Claude's Drive connector opens. */
  driveFileId: z.string().optional(),
  contentType: z.string().optional(),
  /** Bytes, for files. */
  size: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  /** A smaller image a function makes on upload (#44). */
  thumbPath: z.string().optional(),
  /**
   * PDFs and imported links: their text, extracted by a function into a
   * file beside the attachment (#45, server only), and a PDF's pages.
   */
  textPath: z.string().optional(),
  pages: z.number().optional(),
  /** Links: why the page could not be imported, if it could not (#48). */
  importError: z.string().optional(),
  /**
   * Transcription (#47): the app asks with 'requested'; a function
   * claims it ('working'), then writes a note of Claude's transcription
   * ('done', `transcriptNoteId`) or says why not ('failed').
   */
  transcribe: z.enum(['requested', 'working', 'done', 'failed']).optional(),
  transcriptNoteId: z.string().optional(),
  /** When the function claimed it: one stuck 'working' long can be asked again. */
  transcribeStartedAt: Timestamp.optional(),
  transcribeError: z.string().optional(),
  /** The reading queue: saved to read later (#48), and whether it was. */
  toRead: z.boolean(),
  read: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  createdBy: Author,
  agent: AgentName.optional(),
});
export type Attachment = z.infer<typeof Attachment>;

/** A web link, http or https only (#178), for what a feed points at. */
const WebUrl = z.string().regex(/^https?:\/\//i);

/**
 * A feed the gardener follows (#159, Reader module), under `feeds`.
 * Its id is derived from its URL (`feedId`), so an OPML import works
 * offline and importing twice is once. The app writes the first block
 * and `kind` and `autoQueue`; the fetcher (a function) keeps the rest,
 * and the app leaves it be.
 */
export const Feed = z.object({
  /** The feed itself (RSS, Atom or JSON Feed). */
  url: z.string(),
  title: z.string(),
  /** The site the feed is for, when known. */
  site: z.string().optional(),
  /** Folder names; none means Uncategorized. A feed can be in several. */
  folders: z.array(z.string()),
  addedAt: Timestamp,
  updatedAt: Timestamp,
  /** When the fetcher should look next; the app sets it to now on adding. */
  nextFetchAt: Timestamp.optional(),
  // The fetcher's own (#161): conditional-request tokens, when it last
  // looked, its adaptive interval in minutes, errors and their count,
  // the newest item seen, and whether it has given the feed up.
  etag: z.string().optional(),
  lastModified: z.string().optional(),
  fetchedAt: Timestamp.optional(),
  claimedAt: Timestamp.optional(),
  interval: z.number().optional(),
  errorCount: z.number().optional(),
  error: z.string().optional(),
  lastItemAt: Timestamp.optional(),
  dead: z.boolean().optional(),
  /**
   * The gardener's (#245, 2026-11-10): a podcast, followed in the
   * Podcasts module, set where the feed was added (Add a podcast) or
   * moved (Move to Podcasts), cleared by Move to the Reader. The
   * fetcher set it from #178 until 2026-11-10 and never sets it now.
   */
  kind: z.enum(['podcast']).optional(),
  /**
   * New episodes join the queue (#245, Eric 2026-11-10): the switch on
   * Add a podcast, off by default; since #249 the fetcher appends each
   * new episode, first stored after the feed's first look, to the
   * listening queue.
   */
  autoQueue: z.boolean().optional(),
  /**
   * The feed's own artwork (#246, 2026-11-10), the fetcher's: the
   * channel's image as the feed names it (`itunes:image`, RSS
   * `<image>`, Atom `logo` or `icon`, JSON Feed `icon` or `favicon`),
   * a web link only, updated when it changes. Content from the web:
   * the app shows it, nothing fetches it for a model.
   */
  image: WebUrl.optional(),
});
export type Feed = z.infer<typeof Feed>;

/**
 * An item's audio (#178): a podcast episode's file, as the feed gave
 * it. `bytes` is the feed's stated length, `seconds` its duration.
 */
export const Enclosure = z.object({
  url: WebUrl,
  type: z.string(),
  bytes: z.number().int().nonnegative().optional(),
  seconds: z.number().int().nonnegative().optional(),
});
export type Enclosure = z.infer<typeof Enclosure>;

/** Reader mode on an item (#163): asked, claimed, kept, or why not. */
export const ReaderState = z.enum(['requested', 'working', 'done', 'failed']);
export type ReaderState = z.infer<typeof ReaderState>;

/**
 * One article from a feed (#159), under `feedItems`, written by the
 * fetcher; its id is derived from the feed and the item's guid or link,
 * so a refresh never duplicates. The app may change only `read`,
 * `readAt`, `saved`, `attachmentId`, `noteId` and `updatedAt`
 * (firestore.rules), the last two when it saves or files one (#163).
 * Content is kept
 * on the document, as the app's markdown, so an article once loaded
 * reads offline.
 */
export const FeedItem = z.object({
  feedId: z.string(),
  title: z.string(),
  link: z.string(),
  author: z.string().optional(),
  published: Timestamp,
  /** The first lines, plain text, for the compact list. */
  summary: z.string(),
  /** What the feed gave, as markdown, capped. */
  content: z.string(),
  read: z.boolean(),
  readAt: Timestamp.optional(),
  saved: z.boolean(),
  /** The reading-queue record made by Save for later (#163). */
  attachmentId: z.string().optional(),
  /** The clipping made by File in the garden (#163). */
  noteId: z.string().optional(),
  readerState: ReaderState.optional(),
  readerContent: z.string().optional(),
  readerError: z.string().optional(),
  /**
   * When a TTL policy removes it (#171): set by the fetcher from the
   * gardener's keep-for months; the app may only clear it (saving or
   * filing keeps an article).
   */
  expireAt: Timestamp.optional(),
  /**
   * A podcast episode's audio, its artwork and its number (#178),
   * written by the fetcher; an item with an enclosure is an episode.
   */
  enclosure: Enclosure.optional(),
  image: WebUrl.optional(),
  episode: z.number().int().positive().optional(),
  /**
   * The owner's listening marks (#179): where the episode was left, in
   * seconds, when, and whether it was heard to the end. Written by the
   * player; the newest playedAt is the one other devices offer.
   * playedAt is the writing device's clock at the write, not the
   * server's at the sync (Eric, 2026-11-07), and never more than a
   * minute behind the stored one, nor more than a minute ahead of the
   * server: the rules refuse either (#190).
   */
  position: z.number().nonnegative().optional(),
  playedAt: Timestamp.optional(),
  played: z.boolean().optional(),
  /**
   * Its place in the listening queue (#249): a finite number, the
   * queue ascending, absent when not queued. Written by the owner
   * (add, Play next, a move, heard) and by the fetcher, which appends
   * a new episode of a show whose `autoQueue` is on
   * (`listening-queue.ts` holds the arithmetic).
   */
  queue: z.number().gt(-1e15).lt(1e15).optional(),
  /**
   * The word index (#175): up to 200 distinct stemmed lowercase words
   * of the title and text (`termsOf` in the functions' reader), which
   * search asks for with `array-contains`. Written by the fetcher, and
   * again when reader mode keeps the page's text; never the app's.
   */
  terms: z.array(z.string().max(40)).max(200).optional(),
  /**
   * Labels the server gives an article (#176): a Feedly board it was
   * on becomes a tag (Eric, 2026-11-07). Written by the import, never
   * by the app; the owner's update rule leaves it out.
   */
  tags: z.array(z.string().min(1).max(60)).max(20).optional(),
  /**
   * Which module owns it (#248, Eric 2026-11-11: a module owns its
   * records): true for an item of a show in Podcasts, false for the
   * Reader's, from its feed's `kind`. The server's alone: the fetcher
   * and the Feedly import stamp it on every item they write, a trigger
   * restamps a feed's items when the feed moves, and a backfill stamped
   * those stored before it. The owner's update rule leaves it out.
   * Absent only on items stored before the backfill reached them.
   */
  podcast: z.boolean().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type FeedItem = z.infer<typeof FeedItem>;

/**
 * The server's own note to the app about the Reader (#248), one doc,
 * `settings/readerServer`: the owner reads it, and no rule lets the
 * owner write or remove it. `podcastStampedAt` is set once every item
 * stored carries `podcast`, so the app's queries may filter on it
 * (`where('podcast', '==', false)` matches no item without the field).
 */
export const ReaderServerState = z.object({
  podcastStampedAt: Timestamp.optional(),
});
export type ReaderServerState = z.infer<typeof ReaderServerState>;

/** The Reader's own settings (#159), one doc, `settings/reader`. */
export const ReaderSettings = z.object({
  /** Folder names in the order the gardener wants them; the rest follow, sorted. */
  folderOrder: z.array(z.string()),
  /** Whether articles show their images. */
  images: z.boolean(),
  /**
   * Months to keep an article neither saved nor filed (#171); unset
   * keeps everything. The fetcher writes `expireAt` from it and a TTL
   * policy removes what expires.
   */
  keepMonths: z.number().int().min(1).max(120).optional(),
  /** Mark articles read as they scroll past in the list (#172). */
  readOnScroll: z.boolean().optional(),
  /** When each folder's list was last opened, folder name to time (#173). */
  seenAt: z.object({}).passthrough().optional(),
  updatedAt: Timestamp,
});
export type ReaderSettings = z.infer<typeof ReaderSettings>;

/**
 * The assistant's own switches (#214), one doc, `settings/assistant`,
 * written by the app; the functions read it. Its own doc, as the
 * modules', since `settings/keys` is the functions' alone.
 */
export const AssistantSettings = z.object({
  /**
   * Garden new notes on arrival (#214, step 1 of #155): a plain text
   * note of the gardener's, once it first settles, is sent to the
   * garden's agent with no ask and done at once on the Anthropic key.
   * Off when absent.
   */
  gardenOnArrival: z.boolean().optional(),
  /**
   * Never gardened on arrival (#229): notes made from these templates
   * (ids) and notes carrying these tags are left alone. None when
   * absent.
   */
  arrivalSkip: z
    .object({
      templates: z.array(z.string()),
      tags: z.array(z.string()),
    })
    .optional(),
  /**
   * The daily digest by push (#237, step 4 of #154, 2026-11-09):
   * yesterday's line from What assistants changed, pushed at `hour`
   * (0 to 23) on the clock in `timeZone`, the device's IANA zone when
   * the switch was set (UTC when absent). Off when absent.
   */
  digest: z
    .object({
      push: z.boolean(),
      hour: z.number().int().min(0).max(23),
      timeZone: z.string().min(1).optional(),
    })
    .optional(),
  /**
   * Read by nothing since 2026-11-15 (always sealed: note text is sealed
   * whatever this says). It was the gardener's switch that turned
   * sealing on, the same day. Kept so a document that holds it still
   * validates: the rules' generated `isValidAssistantSettings` allows
   * only the fields named here, and Eric's settings/assistant holds
   * `sealNotes: true`, so taking it out would refuse that document's
   * next write. An app still running a cached copy from before reads it
   * to seal its writes, so it is not removed either.
   */
  sealNotes: z.boolean().optional(),
  updatedAt: Timestamp,
});
export type AssistantSettings = z.infer<typeof AssistantSettings>;

// Habits (#324, Eric 2026-11-21; DESIGN.md, Habits). A habit is its own
// document, not a reminder; its check-ins are one document per habit
// per month. The pure logic (what is due, streaks, the week strip) is
// in `habits.ts`.

/** A habit's name, plain (never sealed, so a push can name it): 1 to this. */
export const HABIT_NAME_MAX = 80;
/** A choice habit's list (a mood): this many choices at least and at most. */
export const HABIT_CHOICES_MIN = 2;
export const HABIT_CHOICES_MAX = 12;
/** One choice, plain, 1 to this many characters. */
export const HABIT_CHOICE_MAX = 40;
/**
 * A text answer, one line of plain text, at most this many characters,
 * cut so by its writer before it is sealed.
 */
export const HABIT_TEXT_MAX = 500;
/**
 * A stored answer, always sealed, at most this many characters: a sealed
 * value is longer than its text (HABIT_TEXT_MAX characters of UTF-8 seal
 * to under 2,800).
 */
export const HABIT_ANSWER_STORED_MAX = 4000;
/**
 * A weekly habit's target (Eric, 2026-11-23, "N per week"): done on this
 * many days of the week, 2 at least and 7 at most; absent, once.
 */
export const HABIT_TIMES_MIN = 2;
export const HABIT_TIMES_MAX = 7;
/** A habit's id: generated (`autoId`) or derived, never an underscore. */
export const HABIT_ID = /^[A-Za-z0-9-]{1,64}$/;

/** How often (#324): every day, once a week, or once a month. */
export const HabitSchedule = z.enum(['daily', 'weekly', 'monthly']);
export type HabitSchedule = z.infer<typeof HabitSchedule>;

/**
 * What a check-in holds (#324, four and no more): done; one of the
 * habit's `choices` (a mood); one line of text; or a note opened from
 * the habit's `template` (an entry).
 */
export const HabitAnswer = z.enum(['done', 'choice', 'text', 'note']);
export type HabitAnswer = z.infer<typeof HabitAnswer>;

export const Habit = z
  .object({
    name: z.string().min(1).max(HABIT_NAME_MAX),
    schedule: HabitSchedule,
    /**
     * Only on `weekly` (2026-11-23): how many days of the week it is for,
     * "write 3 times a week", on no set day; HABIT_TIMES_MIN to
     * HABIT_TIMES_MAX. Absent: once a week.
     */
    times: z.number().int().min(HABIT_TIMES_MIN).max(HABIT_TIMES_MAX).optional(),
    /**
     * Only on `weekly`, never with `times` (Eric, 2026-11-25, "Take out
     * the garbage every Wednesday"): the day of the week it is for, due
     * and nudged on that day only. Absent: any day of the week.
     */
    weekday: z.enum(WEEKDAYS).optional(),
    /**
     * Local time of day, "HH:MM", the habit is for ("around 11am"): the
     * nudge's time, and an order for the day's list. None: any time.
     */
    time: Recurrence.shape.time.optional(),
    /**
     * IANA time zone `time` is in: the device's when the habit was made
     * or its time last set, as a recurrence's `tz`. Read by the server
     * (nudges, the assistant's tools); the app reads its own zone.
     */
    tz: z.string().min(1).max(64),
    answer: HabitAnswer,
    /** Only on `choice`: the choices in order, plain, each once. */
    choices: z
      .array(z.string().min(1).max(HABIT_CHOICE_MAX))
      .min(HABIT_CHOICES_MIN)
      .max(HABIT_CHOICES_MAX)
      .optional(),
    /** Only on `note`: the id of the template a check-in opens a note from. */
    template: z.string().min(1).optional(),
    /** One push at `time` on a day not yet logged (step 4 of #324). */
    nudge: z.boolean(),
    /** Off the lists and never due; its history stays visible. */
    archived: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    createdBy: Author,
    agent: AgentName.optional(),
  })
  .superRefine((h, ctx) => {
    const problem = (message: string) => ctx.addIssue({ code: 'custom', message });
    if ((h.answer === 'choice') !== (h.choices !== undefined)) {
      problem('choices go with, and only with, a choice answer');
    }
    if (h.choices && new Set(h.choices).size !== h.choices.length) {
      problem('each choice once');
    }
    if ((h.answer === 'note') !== (h.template !== undefined)) {
      problem('a template goes with, and only with, a note answer');
    }
    if (h.nudge && h.time === undefined) problem('a nudge needs a time');
    if (h.times !== undefined && h.schedule !== 'weekly') problem('times only on a weekly habit');
    if (h.weekday !== undefined && h.schedule !== 'weekly') {
      problem('a weekday only on a weekly habit');
    }
    if (h.weekday !== undefined && h.times !== undefined) {
      problem('a weekday or times a week, not both');
    }
  });
export type Habit = z.infer<typeof Habit>;

/** The days of a month as a log keys them: "01" to "31". */
export const HABIT_DAY_KEYS: readonly string[] = Array.from({ length: 31 }, (_, i) =>
  String(i + 1).padStart(2, '0'),
);
const HabitDayKey = z.string().regex(/^(0[1-9]|[12]\d|3[01])$/);

/**
 * One day's check-in. `done` or `skipped` (a deliberate skip, which
 * never breaks a streak); `at` is when it was logged, on the writing
 * device's clock, so yesterday logged today says so. A done check-in
 * of a `choice` or `text` habit holds its `answer`, always sealed
 * (`habitAnswerAadFor`); of a `note` habit, the id of the note it made.
 */
export const HabitEntry = z
  .object({
    state: z.enum(['done', 'skipped']),
    at: Timestamp,
    answer: z
      .string()
      .max(HABIT_ANSWER_STORED_MAX)
      .refine((v) => isSealed(v), 'an answer is stored sealed')
      .optional(),
    noteId: z.string().min(1).optional(),
  })
  .superRefine((e, ctx) => {
    if (e.answer !== undefined && e.noteId !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'an answer or a note, not both' });
    }
    if (e.state === 'skipped' && (e.answer !== undefined || e.noteId !== undefined)) {
      ctx.addIssue({ code: 'custom', message: 'a skip holds no answer' });
    }
  });
export type HabitEntry = z.infer<typeof HabitEntry>;

/**
 * A habit's check-ins for one calendar month, at the derived id
 * `{habit}_{month}` (`habitLogId`), so a tick made offline on two
 * devices is the same document and merges day by day. `days` is keyed
 * by the day of the month, "01" to "31", a key only for a day the
 * month has. A weekly or monthly habit's check-in is under the day it
 * was done; its period is derived.
 */
export const HabitLog = z
  .object({
    habit: z.string().regex(HABIT_ID),
    /** YYYY-MM. */
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    days: z.partialRecord(HabitDayKey, HabitEntry),
    updatedAt: Timestamp,
  })
  .superRefine((log, ctx) => {
    const [y, m] = log.month.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    for (const key of Object.keys(log.days)) {
      if (Number(key) > last) {
        ctx.addIssue({ code: 'custom', message: `${log.month} has no day ${key}` });
      }
    }
  });
export type HabitLog = z.infer<typeof HabitLog>;

/** Firestore paths, all under the owner's uid. */
export const paths = {
  user: (uid: string) => `users/${uid}`,
  notes: (uid: string) => `users/${uid}/notes`,
  note: (uid: string, id: string) => `users/${uid}/notes/${id}`,
  history: (uid: string, id: string) => `users/${uid}/notes/${id}/history`,
  reminders: (uid: string) => `users/${uid}/reminders`,
  devices: (uid: string) => `users/${uid}/devices`,
  settings: (uid: string) => `users/${uid}/settings/app`,
  modules: (uid: string) => `users/${uid}/settings/modules`,
  activity: (uid: string) => `users/${uid}/activity`,
  /** The garden's own agent runs (#144 step 3), function-written. */
  runs: (uid: string) => `users/${uid}/runs`,
  run: (uid: string, id: string) => `users/${uid}/runs/${id}`,
  proposals: (uid: string) => `users/${uid}/proposals`,
  attachments: (uid: string) => `users/${uid}/attachments`,
  /** The Reader (#159): the feeds followed, their articles, its settings. */
  feeds: (uid: string) => `users/${uid}/feeds`,
  feed: (uid: string, id: string) => `users/${uid}/feeds/${id}`,
  feedItems: (uid: string) => `users/${uid}/feedItems`,
  feedItem: (uid: string, id: string) => `users/${uid}/feedItems/${id}`,
  reader: (uid: string) => `users/${uid}/settings/reader`,
  /** The server's note to the app on the Reader (#248), function-written, owner-read. */
  readerServer: (uid: string) => `users/${uid}/settings/readerServer`,
  /** The assistant's switches (#214), e.g. garden on arrival. */
  assistant: (uid: string) => `users/${uid}/settings/assistant`,
  /** The gardener's masked provider keys (#144), read by the app. */
  keys: (uid: string) => `users/${uid}/settings/keys`,
  /** Server only: the gardener's encrypted provider keys (#144). */
  secrets: (uid: string) => `secrets/${uid}`,
  /** Habits (#324): the habits, and each one's check-ins by month. */
  habits: (uid: string) => `users/${uid}/habits`,
  habit: (uid: string, id: string) => `users/${uid}/habits/${id}`,
  habitLogs: (uid: string) => `users/${uid}/habitLogs`,
  habitLog: (uid: string, id: string) => `users/${uid}/habitLogs/${id}`,
  /** Server only: a day's metered calls, e.g. transcriptions (#47). */
  usage: (uid: string, day: string) => `users/${uid}/usage/${day}`,
  /** Server only: the texts recent writes replaced, for merges. */
  replaced: (uid: string, noteId: string) => `users/${uid}/notes/${noteId}/replaced`,
  /** A note's public copy (2026-11-26): top level, owner-only, shown by publicShare. */
  share: (shareId: string) => `shares/${shareId}`,
  /** Storage: an attachment's files, under its id. */
  attachmentFiles: (uid: string, id: string) => `users/${uid}/attachments/${id}`,
};
