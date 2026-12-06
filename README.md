# Mossgoblin

A goblin in the woods who keeps the notes you leave in his garden. A
single-user, offline-first notes PWA with Claude as an editor through
MCP. Lives at mossgoblin.garden.

Start with CLAUDE.md (rules), DESIGN.md (how it is built) and
QUESTIONS.md (what is open).

## Run it locally

Needs Node 22.22.3 or later and Java 21 (for the Firestore emulator).

```
npm ci
npm run emulators            # terminal 1: auth, firestore, functions
npm start -w packages/frontend   # terminal 2: http://localhost:4200
```

On localhost the app always talks to the emulators. Sign in at
`/dev-sign-in` with any email and password you created in the Auth
emulator, or with the Google button (emulated). `npm run emulators`
also starts a stand-in for the Worker's note key service on port 5099,
which `ng serve` sends `/api/note-key` to: note text is always sealed,
so without it nothing typed on the dev server is saved. It derives
keys from a fixed, public development master, never a deployment's.

## Run your own

Fork the repo, then create a Firebase project (Blaze, for functions),
add a web app to it, and put the domain on Cloudflare. Everything about
your deployment is set as GitHub repository settings (Settings, Secrets
and variables, Actions); nothing in the code names a deployment.

| Name | Kind | Value |
| --- | --- | --- |
| `FIREBASE_PROJECT_ID` | variable | The Firebase project id; the Worker also checks podcast downloads' ID tokens against it |
| `FIREBASE_WEB_CONFIG` | variable | The web app's config as JSON (Project settings, Your apps) |
| `APP_DOMAIN` | variable | The domain to serve, on your Cloudflare account; the functions also reach the Worker's note key service there |
| `CLOUDFLARE_ACCOUNT_ID` | variable | Your Cloudflare account id |
| `CLOUDFLARE_API_TOKEN` | secret | Token that can deploy Workers and set custom domains |
| `FIREBASE_SERVICE_ACCOUNT` | secret | JSON key of the deploy service account |
| `WEB_PUSH_PUBLIC_KEY` | variable, optional | Cloud Messaging Web Push public key; notifications |
| `OWNER_UID` | variable, optional | Your Firebase Auth uid; the MCP server's one account, and the only one the Worker's podcast download proxy serves (off without it) |
| `ANTHROPIC_FEDERATION_RULE_ID` | variable, optional | Claude titles (DESIGN.md, Titles) |
| `ANTHROPIC_ORGANIZATION_ID` | variable, optional | Claude titles |
| `ANTHROPIC_SERVICE_ACCOUNT_ID` | variable, optional | Claude titles |
| `ANTHROPIC_WORKSPACE_ID` | variable, optional | Only if the federation rule covers several workspaces |
| `STORAGE_REGION` | variable, optional | The default Storage bucket's region, e.g. `us-east1` (`gcloud storage buckets describe gs://<bucket> --format='value(location)'`, lower case); default `us-central1` |
| `NOTE_KEY_CALLERS` | variable, optional | The service accounts the Worker's note key service answers, comma-separated; leave unset to derive them (below). The list itself is required |

Also create a Google service account named `goblin-titles` in the
project, with `roles/datastore.user`, and let the deploy service
account act as it (`roles/iam.serviceAccountUser` on it): `noteTitle`
always runs as that account, even with titles off. DESIGN.md, Titles,
covers the Claude side.

For gardeners' own provider keys (#144, DESIGN.md, Gardener keys),
create a Cloud KMS key ring `mossgoblin` in `us-central1` with a
symmetric key `gardener-keys` rotating every 90 days, and a service
account `goblin-keys` that may only encrypt with it. First make sure
`gcloud` points at this project, since a key ring cannot be deleted
once made in the wrong one:

```sh
gcloud config set project <project>
gcloud config get-value project
gcloud services enable cloudkms.googleapis.com
gcloud kms keyrings create mossgoblin --location=us-central1
gcloud kms keys create gardener-keys --location=us-central1 \
  --keyring=mossgoblin --purpose=encryption --rotation-period=90d \
  --next-rotation-time=$(date -u -d "+90 days" +%Y-%m-%dT%H:%M:%SZ)
gcloud iam service-accounts create goblin-keys
gcloud kms keys add-iam-policy-binding gardener-keys \
  --location=us-central1 --keyring=mossgoblin \
  --member=serviceAccount:goblin-keys@<project>.iam.gserviceaccount.com \
  --role=roles/cloudkms.cryptoKeyEncrypter
```

Also give `goblin-keys` `roles/datastore.user`, and let the deploy
service account act as it, like `goblin-titles`:

```sh
gcloud projects add-iam-policy-binding <project> \
  --member=serviceAccount:goblin-keys@<project>.iam.gserviceaccount.com \
  --role=roles/datastore.user
gcloud iam service-accounts add-iam-policy-binding \
  goblin-keys@<project>.iam.gserviceaccount.com \
  --member=serviceAccount:<deploy account> \
  --role=roles/iam.serviceAccountUser
```

`<deploy account>` is the service account whose JSON key is
`FIREBASE_SERVICE_ACCOUNT` above. `saveKey` and `removeKey` always run
as `goblin-keys`. Without the key ring, saving a key fails and Settings
says so; nothing else is affected.

Whatever uses a gardener's key runs as a second account,
`goblin-runner`, which may decrypt and nothing else: today
`attachmentTranscribe` (#47), which also reads the photo or PDF from
the default bucket (`gcloud storage buckets list`), and `agentRun`
(Do it now and items assigned with `@goblin`, #144 steps 3 and 4).

```sh
gcloud iam service-accounts create goblin-runner
gcloud kms keys add-iam-policy-binding gardener-keys \
  --location=us-central1 --keyring=mossgoblin \
  --member=serviceAccount:goblin-runner@<project>.iam.gserviceaccount.com \
  --role=roles/cloudkms.cryptoKeyDecrypter
gcloud projects add-iam-policy-binding <project> \
  --member=serviceAccount:goblin-runner@<project>.iam.gserviceaccount.com \
  --role=roles/datastore.user
gcloud storage buckets add-iam-policy-binding gs://<bucket> \
  --member=serviceAccount:goblin-runner@<project>.iam.gserviceaccount.com \
  --role=roles/storage.objectViewer
gcloud iam service-accounts add-iam-policy-binding \
  goblin-runner@<project>.iam.gserviceaccount.com \
  --member=serviceAccount:<deploy account> \
  --role=roles/iam.serviceAccountUser
```

As a trigger's account it also needs the `run.invoker` and
`eventarc.eventReceiver` grants below.

The deploy account cannot change project IAM, so the first deploy of
the Firestore-triggered functions stops and asks a project owner to
grant, once (with `<number>` your project number):

- `roles/iam.serviceAccountTokenCreator` to
  `service-<number>@gcp-sa-pubsub.iam.gserviceaccount.com`;
- `roles/run.invoker` and `roles/eventarc.eventReceiver` to
  `<number>-compute@developer.gserviceaccount.com`, to
  `goblin-titles@<project>.iam.gserviceaccount.com` and to
  `goblin-runner@<project>.iam.gserviceaccount.com`.

If the next deploy then reports "Permission denied while using the
Eventarc Service Agent", wait a few minutes and re-run it; if it
persists, grant `roles/eventarc.serviceAgent` to
`service-<number>@gcp-sa-eventarc.iam.gserviceaccount.com`.

Reminder pushes are woken by Cloud Tasks (`reminderWake`). Once,
a project owner enables the Cloud Tasks API, grants the deploy service
account `roles/cloudtasks.queueAdmin` (the deploy creates the queue),
and grants `<number>-compute@developer.gserviceaccount.com`
`roles/cloudtasks.enqueuer` and `roles/iam.serviceAccountUser` on
itself (functions queue wakes as it). Without the API or
`queueAdmin` the deploy fails at the functions step (rules and indexes
already shipped); without the last two it deploys, and pushes still
go, up to an hour late, from the hourly `sendDuePush`.

On an Android phone a push can be held back while the phone sits idle
(2026-11-25: Eric's 13:00 nudge was sent on time and never shown).
Give the installed app, or Chrome, unrestricted battery use in the
phone's settings; with that the nudges arrive on time.

The photo checker and thumbnailer (`attachmentUploaded`) is a Cloud
Storage trigger. Once, a project owner grants the Cloud Storage service
agent `roles/pubsub.publisher`:

```bash
gcloud projects add-iam-policy-binding <project> \
  --member=serviceAccount:service-<number>@gs-project-accounts.iam.gserviceaccount.com \
  --role=roles/pubsub.publisher
```

Photos (#44) are downloaded by the app with the owner's credentials, so
the Storage bucket must allow your domain. Once, as a project owner,
with `<bucket>` from `gcloud storage buckets list`:

```bash
echo '[{"origin": ["https://<APP_DOMAIN>"], "method": ["GET"], "responseHeader": ["Authorization", "Content-Type"], "maxAgeSeconds": 3600}]' > cors.json
gcloud storage buckets update gs://<bucket> --cors-file=cors.json
```

Without it a photo shows only on the device that took it, until that
device's copy is gone; elsewhere its caption shows instead. To check:
a photo taken on the phone shows in a browser tab on another device.

A shared link's page, its photos and (since 2026-12-03) its PDFs
(`publicShare`, DESIGN.md, Sharing a public copy) are answered on a
route anyone can call, with no sign-in: the link is the key. A PDF is
shared as it is, author and all, and is always a download. The
function runs as the project's
default compute account (`<number>-compute@developer.gserviceaccount.com`)
and reads, as that account, Firestore `shares/` and, since 2026-12-02,
the photo and PDF copies under Storage `shares/` in the default bucket
(one listing a page, one read a file). A visitor never chooses the
path: the id and the file's number are checked before anything is
read.
A new project usually gives that account the Editor role, which
reads both (unless an organization policy turns that grant off); if
it does not have it, give it `roles/datastore.viewer` and, on the
bucket, `roles/storage.objectViewer`. Without the Storage read a page
shows each photo as its caption and the photo's address says to try
again later; without the Firestore read every link does.
Shares are shown only for `OWNER_UID`.

Note text is always sealed (encrypted at rest) with a key for each
gardener that the Worker derives from one master secret (DESIGN.md,
Note encryption; always, with no switch, since 2026-11-15). **The
master is required, and must be set before the app is first used:**
without it the note key service answers 503, the app keeps everything
typed on the device and saves nothing, and says that the garden's note
key service is not set up. It is set once by hand, never through
GitHub or the deploy; the deploy checks that it is there, and fails at
its end, after the Worker is up, until it is. With Cloudflare
credentials for `wrangler` (`npx wrangler login`, or
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`), before the first
deploy (wrangler offers to make the Worker) or straight after it:

```sh
# The master: base64 of 32 random bytes.
openssl rand -base64 32 | tr -d '\n' > note-keys-master.txt
# Save note-keys-master.txt in your password manager now (see below).
npx wrangler secret put NOTE_KEYS_MASTER --config infra/worker/wrangler.toml < note-keys-master.txt
rm note-keys-master.txt
```

**The master secret is the only way to read your notes.** Cloudflare
never shows a secret again once it is set, and Firestore and its
backups hold only ciphertext, so save the master somewhere safe, apart
from both, before you write a note. Losing it loses every note, for
good. Never replace the master outside a key rotation (DESIGN.md, Note
encryption): every gardener's key would change, and their notes would
no longer open. To check the master is set: the app's request to
`/api/note-key` answers 200, not 503.

The functions need no secret to ask the Worker for keys: each presents
a Google-signed identity token for its own service account, and the
Worker answers only the accounts in its allowlist, `NOTE_KEY_CALLERS`.
The deploy works that list out for itself from `FIREBASE_PROJECT_ID`
and the project number in `FIREBASE_WEB_CONFIG`:
`<number>-compute@developer.gserviceaccount.com`,
`goblin-titles@<project>.iam.gserviceaccount.com` and
`goblin-runner@<project>.iam.gserviceaccount.com`, the accounts the
functions that read notes run as. Set the `NOTE_KEY_CALLERS` variable
only to replace that list (exact emails, comma-separated). The list is
required too: the deploy stops before building when it can neither
read the project number nor find the variable. With a wrong list the
Worker refuses the functions, and they leave notes as they are (and
write none) until it is right. Since Settings no longer checks the key
(2026-11-15), a wrong list is easy to miss: the app reads and writes
as usual, because its own route does not use the list, but the
assistant and the MCP tools report notes as sealed, auto titles stop,
and a note an out-of-date app wrote plain is not sealed on the server.
To check, look in the functions' logs for `note key not available,
sealed notes left closed (NoteKeyServiceError: the note key service
answered 403)`: a 403 means the Worker refused the account, though
neither side logs which one, so compare the list with the accounts
above. Attachments, the links pages came from and reminder text are
not sealed.

To connect Claude, add a custom connector in claude.ai with the URL
your app's Settings shows (`https://<APP_DOMAIN>/mcp`); only
`OWNER_UID` can approve it. For nightly suggestions, add the routine
in `routines/nightly-suggestions.md` to your claude.ai account.

A push to `main` deploys. The deploy stops before building when a
required value is missing; an optional one left out turns its feature
off. DESIGN.md, Deploy configuration, has the details.

## Checks

```
npm run gate   # before every commit
npm run e2e    # before every PR
```

Two reports sit beside them (2026-12-01, #349), for finding what to
test and what to remove; neither runs in a gate, and no number in
them fails anything:

```
npm run coverage   # unit-test coverage, by package and file, to coverage/
npm run unused     # files no entry point reaches, exports nothing imports
```

`npm run coverage` runs the same unit suites as the gate (vitest's
schema, editor, functions, worker and scripts projects, then `ng
test`) with v8 coverage, and writes `coverage/summary.txt` and
`coverage/summary.json` (git-ignored). It does not count the rules
tests, the functions' emulator specs or the journeys, which run only
in `npm run e2e`, so a Firestore adapter, a trigger or an emulator
stand-in shows low or at nothing here without being untested: look for
its emulator spec before adding tests or deleting it. If a suite fails
under coverage, the report's first line says INCOMPLETE. `npm run
unused` reads every import with the TypeScript parser; `--all` also
lists exports that only specs or their own file use, and `--json`
prints the lists for a script. An export counts as used when any
non-test file imports it, even one nothing reaches, so a chain of dead
files lists only its head: run it again after each deletion.

### What is stored plain

A third report, run against a deployment rather than the code
(2026-12-02, #349 pass 2): `npm run count:plain` counts what in a
garden's Firestore is still stored plain, where every writer now seals
(DESIGN.md, Note encryption, Cleanup pass 2). It prints counts, and
with `--ids` document paths and field names, never text and never a
hash. It reads every note (archived and in Trash too), its History
versions and replaced texts, and the suggestions, runs, activity
entries and habit logs of every user. No index is needed. It takes one
read per document: a garden of a few hundred notes is a few thousand
reads, a minute or two.

The script makes no write call. Every handle it holds is also behind a
tripwire that throws when a write is called by name (`set`, `update`,
`delete`, `batch`, `runTransaction`, `settings`, `terminate` and the
rest); that is a tripwire, not a sandbox. What actually stops a write
is an account that can only read. Run it as yourself if you like; to
be sure, run it as a service account that holds only
`roles/datastore.viewer`. This is optional, and these commands have not
been tried here:

```sh
gcloud iam service-accounts create goblin-census --project=<project>
gcloud projects add-iam-policy-binding <project> \
  --member=serviceAccount:goblin-census@<project>.iam.gserviceaccount.com \
  --role=roles/datastore.viewer
gcloud iam service-accounts add-iam-policy-binding \
  goblin-census@<project>.iam.gserviceaccount.com --project=<project> \
  --member=user:<your Google account> --role=roles/iam.serviceAccountTokenCreator
gcloud auth application-default login \
  --impersonate-service-account=goblin-census@<project>.iam.gserviceaccount.com
```

It needs this repository with `npm ci` (Node 22, as Run it locally),
and `gcloud`, which Run your own already uses. Cloud Shell has both
Node and `gcloud`. Then:

```sh
gcloud auth application-default login   # or the read-only login above
gcloud auth application-default set-quota-project <project>
npm run count:plain -- --project <project>
# only if something is plain or not understood: which documents, which fields
npm run count:plain -- --project <project> --ids
```

`--uid <uid>` reads one user. `--emulator` reads the local emulator
(`FIRESTORE_EMULATOR_HOST`, or `127.0.0.1:8080`), with `--project` the
emulator's project; with `FIRESTORE_EMULATOR_HOST` set and no
`--emulator` it refuses to run, so a variable left in the shell never
stands in for the project.

The output is a table, one row per kind of document: how many it
read; how many hold sealed text (or keyed hashes, or name notes only
as "Sealed note") and nothing plain; how many hold anything plain; how
many hold a value of a type it does not expect where text goes and
nothing plain (not understood); and how many hold no text at all (a
run with no outcome yet, a habit log of ticks). Under it, for each kind, the fields and
how many documents hold each plain (`''` counted apart) or not
understood; for runs, those still under a plain item id, by status.
Since 2026-12-05 (#392) it also reads every collection the records
registry declares (DESIGN.md, Records and note meta), habits among
them, and under `records by version:` counts each record by the
version it is stored at (`v`, absent as 0): `current`, `old` (an
upgrade step still reads it: keep that step), or newer than the
census or not a version at all (not understood). With `--ids` it
names those not current by path, never a value but `v`. When no
document of a version is left, the step that reads it can go, in a
change of its own.
Then `Read N documents for M users.`: check that it is about the size
of the garden before believing the last line. It ends:

- `Nothing stored plain.`, exit 0;
- `Stored plain: N documents in K kinds.` and/or `Not understood: ...`,
  or a record at an old or unknown version, exit 1;
- `Read nothing: ...`, exit 2, when no user or no document was found
  (a wrong project, a mistyped `--uid`, an empty emulator), or on an
  error.

What it does not establish. "Sealed" means the stored value has the
sealed shape (`isSealed`): the census holds no key and opens nothing,
so it does not show that a sealed value opens, or that it is the
note's own. A suggestion's outcome counts as labelled only when it is
exactly one of the wordings its writers use, and an activity entry's
summary is taken by the notes the entry names (labelled when it names
them only as "Sealed note", which since the 2026-11-15 migration means
its summary was written or rewritten with labels; plain when it names
one in the clear). The summary of an entry that names no note (about
reminders) is not read, and is counted under "Not checked".

Not read, plain on purpose or holding no note text (DESIGN.md, Note
encryption, What stays plain and Left plain on purpose; Habits,
Sealing): reminders and their text; attachments and their extracted
text; a note's `source.url`; shares (`shares/`, the public copies);
the Reader's and Podcasts' feeds and items; habits' names, choices,
schedule and time; tags, kinds, links, dates, archived, project fields
and every id, a concept's id (`c-<slug>`, made from its name) among
them; a run's `error` and steps; a suggestion's kind and status;
devices (a push token), usage counts and the masked provider keys; and
settings. Settings include Kitchen's configuration, whose `wrote`
holds the grocery lines a planned dinner put on the list, copied from
its recipe, and `sections` the ingredient names it learned: plain, as
settings are, though the recipe they came from is sealed.

To report back, send the whole output of the first command: counts are
safe to share. The `--ids` output names notes by id, and a concept's
id spells its name (as an item run's path carries its note's id), so
it is for your eyes, or this chat, only; the script says so on its
second line.

Two read-only checks go with it. The server seals a note an
out-of-date app wrote plain, and logs each seal, and each note it had
to leave as stored, by note id and reason (`notes/seal-plain.ts`). The
functions log structured JSON, so the message is in
`jsonPayload.message`; logs are kept 30 days unless the log bucket
says otherwise, so this reaches back to 2026-11-15 only until
mid-December:

```sh
gcloud logging read \
  'timestamp>="2026-11-15T00:00:00Z" AND
   (jsonPayload.message="noteHistory sealed a note written plain" OR
    jsonPayload.message:"noteHistory left a note written plain as stored")' \
  --project=<project> --freshness=60d \
  --format='table(timestamp,jsonPayload.message,jsonPayload.noteId,jsonPayload.reason)'
```

Nothing listed means no out-of-date app has written a note plain since
the migration, as far back as the logs reach. A reason of
`TooLargeToSeal` names a note too large to seal, which stays plain
until it is split. If the same command finds nothing even for a
message the functions log often (`jsonPayload.message="feedsRefresh"`,
the Reader's scheduled refresh), try it with `textPayload` in place of
`jsonPayload.message`. And the backups, to see whether one made before
the migration (2026-11-15), which holds plain text, could still be
restored:

```sh
gcloud firestore backups list --project=<project> \
  --format='table(name,snapshotTime,expireTime)'
```

### Moving Kitchen to its new data

Kitchen's recipes are tied to its ingredients once, from the app
(2026-12-05, #392 stage 2c; DESIGN.md, Kitchen, Moving Kitchen to its
new data), and since stage 3 (2026-12-06) the same press then moves On
hand from its note to the ingredients' stock (DESIGN.md, On hand as
stock), since stage 4a (2026-12-06) makes the grocery list worked out
from the plan (DESIGN.md, The computed list), and since stage 4b
(2026-12-06) moves the meal plan onto Kitchen's weeks (DESIGN.md, The
week as a record). A second census,
`npm run count:kitchen`, counts what is to move and what moved, with the
same tripwire, the same login (the read-only one above works) and the
same `--uid`, `--ids` and `--emulator` as `count:plain`. It prints
counts only: recipes (those in Trash apart) by their meta's version and
how many the move marked done, ingredients by version, the pantry, meal
plan and shopping list notes, pantries moved and not, grocery lists
and meal plans moved and not, a pantry note left live after its move,
and how many keys
Kitchen's settings hold in `wrote` and `sections`. With `--ids` it names
the recipes not done, by id (for your eyes only, as above). It exits 0
when every recipe is done, every ingredient current, every pantry,
grocery list and meal plan moved, and no pantry note live after its
move, 1 when one
is not or a version is not understood, and 2 when it read nothing or
failed.

The steps:

1. Census before: `npm run count:kitchen -- --project <project>`.
   Exit 1 is expected here: no recipe is done and no pantry or list
   moved yet.
   Keep the output.
2. Dry run: in the app, Settings, Modules, Kitchen, press Move Kitchen
   to its new data. It counts on the server what the move would do
   (recipes to move, lines it would tie, ingredients it would add,
   lines left for you to check; and for On hand, items to move, those
   matching an ingredient Kitchen has, new ingredients, items left in
   the note, and lines that are not items, by kind; and for the
   grocery list note, items ticked that stay bought, items of yours
   that carry over, staples made every week and those it cannot tell
   for sure, and lines left in the note; and for the meal plan, weeks
   moved whole, earlier weeks kept as what was made, links to no
   recipe kept as words, and what stays only in the old notes or is
   carried in another form: words cut short, ratios past x100 kept as
   words, notes too long or past the third, and other lines) and
   writes nothing.
3. Run: press Move it. Each recipe is moved in a write of its own, so
   a move cut short loses nothing; if it says it stopped for time,
   press again and it goes on from the recipes not done. It names, by
   title, any recipe it could not read (one that does not open on the
   server, or does not read as a recipe), and leaves those as they are.
   Once every recipe is done, On hand moves in one write: each item
   becomes its ingredient's stock, and the On hand note is archived,
   its text as it was. If it says On hand waits, press again. Then
   the grocery list is made worked out from the plan, in one write of
   its own: what the list note had ticked that surely is an
   ingredient stays bought on the week Shopping shows, your own items
   carry over, and each staple (★) becomes an ingredient on every
   week's list; a staple Kitchen cannot tell for sure stays as your
   own item this week, said not to be every week yet. The list note
   is left as it is, read only, and points to Shopping. Then the meal
   plan moves onto Kitchen's weeks, in one write: last week and later
   whole, earlier weeks as what was made, and the old plan notes are
   left as they are, read only, each pointing to its week. Kitchen's
   section order is kept, and the settings it no longer needs
   (`wrote`, `sections`, the list note's id) are deleted.
4. Census after: the same command. Exit 0 means every recipe is done
   and On hand, the grocery list and the meal plan are moved. A recipe
   still not done is one the move could not read: run with `--ids` to
   find it.

Pressing again later is safe: a recipe done is skipped, and On hand
moved is never moved again, nor is a list or a plan. Lines left to
check are
under Ingredients to check on each recipe. To see On hand as a note
again, Settings, Modules, Kitchen, Write On hand out as a note makes
one; it moves nothing back. On Meals, Write the week out as a plan
note does the same for a week.

## Layout

```
packages/schema       zod contract and pure logic
packages/editor       note grammar and CodeMirror editor (no Angular)
packages/frontend     Angular PWA
packages/functions    Cloud Functions
packages/e2e          Playwright journeys
packages/rules-tests  Firestore rules allow/deny suites
infra/worker          Cloudflare Worker (static assets + proxy)
scripts/              gate, e2e, deploy, reports
```
