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
import { type RecordDef, isCollectionHome } from '../records/def';
import { generatedBlock, spliceGenerated, type ValidatedCollection } from './generate';
import { RECORDS_BEGIN, RECORDS_END, missingChecks, recordsBlock } from './records';

/** A registered collection record as a validated collection. */
export const recordCollection = (d: RecordDef): ValidatedCollection => ({
  name: d.name,
  schema: d.schema,
  ...(d.version >= 1 ? { version: d.version } : {}),
});

/** The collections the client writes, the records of `records` in their place. */
export function clientWritten(records: readonly RecordDef[] = RECORDS): ValidatedCollection[] {
  return [
    { name: 'Note', schema: Note },
    { name: 'Reminder', schema: Reminder },
    { name: 'Device', schema: Device },
    { name: 'Settings', schema: Settings },
    { name: 'ModuleSettings', schema: ModuleSettings },
    { name: 'Attachment', schema: Attachment },
    { name: 'Feed', schema: Feed },
    { name: 'ReaderSettings', schema: ReaderSettings },
    { name: 'AssistantSettings', schema: AssistantSettings },
    ...records.filter((d) => isCollectionHome(d.home)).map(recordCollection),
    { name: 'Share', schema: Share },
  ];
}

export const CLIENT_WRITTEN: ValidatedCollection[] = clientWritten();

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
export function nested(records: readonly RecordDef[] = RECORDS): ValidatedCollection[] {
  return records.flatMap((d) =>
    Object.values(d.maps).flatMap((m) =>
      m.entry ? [{ name: m.entry.name, schema: m.entry.schema }] : [],
    ),
  );
}

export const NESTED: ValidatedCollection[] = nested();

/** The generated validators block for firestore.rules, plus any warnings. */
export function renderRulesBlock(records: readonly RecordDef[] = RECORDS): {
  block: string;
  warnings: string[];
} {
  const warnings: string[] = [];
  const block = generatedBlock([...clientWritten(records), ...nested(records)], Timestamp, (w) =>
    warnings.push(w),
  );
  return { block, warnings };
}

/** The generated records region for firestore.rules, plus any problems. */
export function renderRecordsBlock(records: readonly RecordDef[] = RECORDS): {
  block: string;
  warnings: string[];
} {
  const { block, problems } = recordsBlock(records, Object.keys(Note.shape));
  return { block, warnings: problems };
}

/**
 * `rules` (firestore.rules as it is) with both generated regions made
 * from `records`: what `rules-gen` writes, and, given a test-only record
 * as well, what the rules tests load to exercise one that is not
 * registered (review of #395). `warnings` are the generators' and
 * `missing` the hand-written checks the records call that the rules do
 * not define where the records region can call them.
 */
export function rulesFor(
  rules: string,
  records: readonly RecordDef[] = RECORDS,
): { rules: string; warnings: string[]; missing: string[] } {
  const validators = renderRulesBlock(records);
  const region = renderRecordsBlock(records);
  const next = spliceGenerated(
    spliceGenerated(rules, validators.block),
    region.block,
    RECORDS_BEGIN,
    RECORDS_END,
  );
  return {
    rules: next,
    warnings: [...validators.warnings, ...region.warnings],
    missing: missingChecks(records, next),
  };
}
