// Free helpers the tools in mcp/tools.ts and its modules under
// mcp/tools/ share (#349 pass 4, 2026-12-01), moved from tools.ts as
// they were. Nothing here reads or writes Firestore.
import { autoId, millisOf as millis, normalizeName } from '@mossgoblin/schema';
import { FieldValue } from 'firebase-admin/firestore';
import { randomFillSync } from 'node:crypto';
import { ToolError } from '../tool-error';

export const iso = (v: unknown) => {
  const ms = millis(v);
  return ms === undefined ? undefined : new Date(ms).toISOString();
};

export function parseTime(value: string, field: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ToolError(`${field} must be an ISO 8601 time with an offset`);
  return ms;
}

export type Data = Record<string, unknown>;

/**
 * In Trash (#217): Eric deleted it, and the sweep removes it for good
 * 30 days on. To every tool it is a note that is not there, but for
 * get_note and a write naming it, which say it is in Trash; no tool
 * deletes, or takes a note out of Trash.
 */
export const inTrash = (d: Data | undefined) => d?.['deletedAt'] !== undefined;

export const newId = () => autoId((bytes) => void randomFillSync(bytes));

/** A project's stages or item tags: trimmed, each once, none empty (2026-10-17). */
export function nameList(list: string[]): string[] {
  const out = unique(list.map((n) => n.trim()).filter(Boolean));
  if (out.length > MAX_NAMES) throw new ToolError(`at most ${MAX_NAMES} stages or tags`);
  if (out.some((n) => n.length > MAX_NAME))
    throw new ToolError(`a stage or tag is at most ${MAX_NAME} characters`);
  return out;
}

/** Drops FieldValue.delete() entries, to validate the document as it will be. */
export function withoutDeletes(d: Data): Data {
  return Object.fromEntries(Object.entries(d).filter(([, v]) => !(v instanceof FieldValue)));
}

/** The longest concept name, and the most other names or tags, create_concept takes. */
export const MAX_NAME = 120;
export const MAX_NAMES = 20;

/** Trimmed, non-empty, each once (by its normalized form). */
export function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values
    .map((v) => v.trim())
    .filter((v) => {
      const key = normalizeName(v);
      if (!v || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
