// Wiring only: initialize, configure, re-export. Every export deploys, and
// the export names are frozen (see boundary.spec.ts). Emulator-only code
// must never be imported from here.
import { initializeApp } from 'firebase-admin/app';
import { configureFunctions } from './region';

initializeApp();
configureFunctions();

export { health } from './health/health';
export { mcp } from './mcp/http';
export { oauth } from './oauth/http';
export { removeKey, saveKey } from './keys/callables';
export { startRun } from './agent/callables';
export { agentRun, itemAssigned, noteArrived } from './agent/triggers';
export { noteHistory, noteTitle, shareDeleted, trashSweep } from './notes/triggers';
export { recipeImport } from './kitchen/triggers';
export { publicShare } from './shares/http';
export { shareWritten } from './shares/triggers';
export { importPastedRecipe, migrateKitchen } from './kitchen/callables';
export {
  applyRetentionNow,
  discoverFeeds,
  feedKindChanged,
  feedRemoved,
  feedsRefresh,
  fetchArticle,
  indexArticles,
  importFeedlySaves,
  refreshFeeds,
  searchArticles,
  stampFeedItems,
  sweepArticles,
} from './reader/functions';
export { proposalAccepted } from './organize/triggers';
export { rerouteRun, revertRun } from './putback/callable';
export { sendDuePush } from './push/send-due-push';
export { digestPush } from './push/digest-push';
export { reminderScheduled, reminderWake } from './push/reminder-wake';
export { habitNudgePush, habitNudgeScheduled, habitNudgeWake } from './push/habit-nudge-push';
export {
  attachmentCreated,
  attachmentDeleted,
  attachmentTranscribe,
  attachmentUploaded,
} from './attachments/triggers';
