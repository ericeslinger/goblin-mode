// The collections the client writes directly, and so the ones that get
// generated shape validators in firestore.rules. Function-only
// collections (history, activity, oauth) are `allow write: if false`
// and need none. See the write-path table in model.ts.
//
// Since 2026-12-05 (#392) a module's records come from the records
// registry (records/registry.ts) and are not listed here by hand: each
// gets its validator in the same place and order as before, its map
// entries' validators in NESTED, and its match block in the records
// region (rules/records.ts).
import {
  AssistantSettings,
  Attachment,
  Device,
  Feed,
  ModuleSettings,
  Note,
  ReaderSettings,
  Reminder,
  Settings,
  Share,
  Timestamp,
} from '../model';
import { RECORDS } from '../records/registry';
import { isCollectionHome } from '../records/def';
import { generatedBlock, type ValidatedCollection } from './generate';
import { recordsBlock } from './records';

/** The registered collection records, each a validated collection. */
const RECORD_COLLECTIONS: ValidatedCollection[] = RECORDS.filter((d) =>
  isCollectionHome(d.home),
).map((d) => ({ name: d.name, schema: d.schema }));

export const CLIENT_WRITTEN: ValidatedCollection[] = [
  { name: 'Note', schema: Note },
  { name: 'Reminder', schema: Reminder },
  { name: 'Device', schema: Device },
  { name: 'Settings', schema: Settings },
  { name: 'ModuleSettings', schema: ModuleSettings },
  { name: 'Attachment', schema: Attachment },
  { name: 'Feed', schema: Feed },
  { name: 'ReaderSettings', schema: ReaderSettings },
  { name: 'AssistantSettings', schema: AssistantSettings },
  ...RECORD_COLLECTIONS,
  { name: 'Share', schema: Share },
];

/**
 * Shapes stored inside a client-written document, as a map value the
 * generated validator only types as `map`, that the rules check one by
 * one with their own generated validator (2026-11-21, review of #327):
 * a habit log's day entries, `isHabitEntry`. Since 2026-12-05 they are
 * the registry's checked map entries (`RecordMapDef.entry`). A public
 * copy's files (2026-12-02, #374) are not here: twenty generated
 * validators pass the rules' 1,000 expressions, so `isShareFile` is
 * written by hand and share-rules.spec.ts holds it to `ShareFile`.
 */
export const NESTED: ValidatedCollection[] = RECORDS.flatMap((d) =>
  Object.values(d.maps).flatMap((m) =>
    m.entry ? [{ name: m.entry.name, schema: m.entry.schema }] : [],
  ),
);

/** The generated validators block for firestore.rules, plus any warnings. */
export function renderRulesBlock(): { block: string; warnings: string[] } {
  const warnings: string[] = [];
  const block = generatedBlock([...CLIENT_WRITTEN, ...NESTED], Timestamp, (w) => warnings.push(w));
  return { block, warnings };
}

/** The generated records region for firestore.rules, plus any problems. */
export function renderRecordsBlock(): { block: string; warnings: string[] } {
  const { block, problems } = recordsBlock(RECORDS, Object.keys(Note.shape));
  return { block, warnings: problems };
}
