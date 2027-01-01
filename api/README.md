# Plot portal API (Cloudflare Worker + D1)

## Setup (once)
```
cd api
npx wrangler d1 create plot-portal            # paste database_id into wrangler.toml
npx wrangler d1 execute plot-portal --remote --file=schema.sql
npx wrangler secret put PEPPER                # long random string; never change it later (invalidates all PINs)
npx wrangler secret put SYNC_TOKEN            # long random string used by the PIN sync call below
npx wrangler deploy
```
Then set `API_BASE` in `js/config.js` to the Worker URL.

`schema.sql` uses `IF NOT EXISTS`, so re-running it after an update only adds new tables.

## Planned plots and streets (City Council)
A new plot or street is *planned* until the City Council accepts it in the game (a rejected one is removed there and here). The portal only creates and
shows the state: `planned` on plots and streets, `proposedName` on an accepted street whose new name waits (the old one stays in force). A planned plot can
be edited and deleted; transfers and merges answer 409 `plot_planned`.

Existing deployments: run `migrate-planned.sql` **once, before** deploying the Worker (everything already stored counts as accepted):
```
npx wrangler d1 execute plot-portal --remote --file=migrate-planned.sql
npx wrangler deploy
```

## Local development (no Cloudflare account)
```
cd tools && node dev-server.mjs                      # http://localhost:8787, dev login: identifier 1, PIN 12345678
                                                     # (seeds the in-memory database from api/seed.sql)
```
Serves the portal and runs the Worker on SQLite (Node 22+). The database is in memory and resets on restart;
set `DB_FILE=dev.sqlite` to keep edits.

## Permissions (replaces the old citizen / clerk / admin roles)
**The game decides.** GovernmentBP has positions (framework `Positions`, `/scriptevent nb:position`) that grant permissions such as `gov.land`,
`gov.citizens`, `gov.council`, `gov.documents`, `gov.psa`. The city export carries them as `govPositions`; the Worker keeps them (meta `game_positions`)
and a player has a portal permission exactly when one of their positions grants the matching `gov.*` (same wildcard rules as the game). Mapping
(`api/src/permissions.js`): `gov.land` -> `plot.plots/owner/streets/units/lottery/ownership/merges/settings`; `gov.citizens` -> `civic.citizenship/citizens/company_queue/companies`;
`gov.council` -> `civic.council/codex`; `gov.documents` -> `civic.documents`; `gov.psa` -> `civic.announcements`. PAL is open to every signed-in citizen.
The game leaves a permission nobody holds open; the portal never opens it to everybody: until someone holds it in the game, manually granted entries (the converted
old roles) keep working, and from the first assignment in the game only the holders have it. Permissions the game does not have (`plot.destructive`, `metro.edit`,
`portal.audit`, `portal.maintenance`, `portal.permissions`) are portal-only and granted by holders of `portal.permissions` (*Uprawnienia* in the editor toolbar;
`GET /api/admin/permissions`, `PUT /api/admin/permissions/:citizen`, audited; game-controlled entries cannot be changed there, the last manager cannot lose the right).
Routes check the permission they need (transfer = `plot.owner`, deleting additionally `plot.destructive`); transaction values need `plot.ownership`, lottery amounts `plot.lottery`.

Existing deployments: run `schema.sql` once (adds `citizen_permissions`). On the first login the old `citizens.role` is converted once into manual entries
(`admin` -> everything, `clerk` -> the land-registry ones without `plot.destructive`); the column is ignored afterwards.

First manager on a fresh database (after the citizen exists):
```
npx wrangler d1 execute plot-portal --remote --file=admin.sql
```

## Getting PINs from the game
1. In game: Citizen app -> Citizen affairs -> *Portal PIN* -> generate. The player gets their identifier and an 8-digit PIN once.
2. Operator runs `/scriptevent nb:gov_pin_export`. The content log gets a line `[gov_pin_export] {"records":[...]}` (salted hashes only).
3. POST that JSON object to the Worker:
```
curl -X POST $API_BASE/api/sync/pins -H "Authorization: Bearer $SYNC_TOKEN" -H "Content-Type: application/json" -d @pins.json
```
Records are matched to portal citizens by identity number, or (first time) by case-insensitive name, which then links
`citizens.identity_number`. The response lists `unmatched` records; link those by hand:
`UPDATE citizens SET identity_number = <n> WHERE number = <portal number>` and sync again.

## PIN hash spec
Shared with GovernmentBP `src/registry/PinHash.ts` (`PIN_ROUNDS` must match `api/src/auth.js`). The Worker additionally
stores `HMAC-SHA256(PEPPER, hash)`, so a leaked database cannot be brute-forced without the secret.

## Exchange with GovernmentBP (automatic)
All game data moves through the sync agent (`tools/sync-agent.mjs`, run from cron on the VPS; see `tools/sync-agent.env.example`
and `tools/run-sync-agent.sh`). There are no manual file imports. The land format is `api/src/LandExchange.ts`, a verbatim copy
of `GovernmentBP/src/registry/land/LandExchange.ts` (the canonical one; keep them identical). Ids are preserved, money is numeric
(zone prices may be fractional, they are rounded only at the end of a value calculation), and an owner is `{kind, number}` where a
citizen's number is their GovBP identity number and a company's number is its GovBP company number.

**Land: automatic two-way delta sync** (agent run from cron **every minute**; only changed records move). Code: `api/src/delta.js`,
`GovernmentBP/src/registry/land/LandDelta.ts`, `tools/sync-agent.mjs`.
- Each side remembers, per record, the hash of its own representation at the last confirmed sync (portal: table `sync_base`; game:
  `gov_land_base_<set>`). A record whose hash differs is changed and goes into the next delta; nothing else is sent. The portal only
  scans when something was edited (`meta.land_rev`), so an idle portal costs nothing.
- **Game -> portal**: the game logs `[gov_land_delta]` chunks once a minute (only when something changed); the agent POSTs them to
  `/api/sync/land-delta` and then acknowledges them to the game (`nb:land_delta_ack`). Upserts are idempotent, an unacknowledged delta is
  logged again after ~2.5 minutes.
- **Portal -> game**: the agent GETs `/api/sync/land-delta` and sends it as `nb:land_delta_chunk`; the game applies it **at once**
  (validated as a whole with the normal import validation, so a bad record cannot damage anything) and logs `[gov_land_result]`,
  which the agent POSTs to `/api/sync/land-result`. The portal may change plots, streets, districts and ownership history,
  and edit EXISTING units (`PATCH /api/units/:id`, `plot.units`: number, stairwell, floor, beds, workplaces, tenant; geometry stays the game's, units are never
  created or deleted from the portal; existing units are taken as already in sync once, meta `extra_p2g_seeded`). Zoning types can be created and edited
  (`POST /api/zoning-types`, `PATCH /api/zoning-types/:id`, `plot.settings`; the game assigns the real id; deleting is game-only; changing a price does not
  recompute existing plot values), and an existing lottery entry's amount and paid flag can be corrected (`PATCH /api/lottery/:id`, `plot.lottery`;
  marking paid issues no cheque). Entries whose winner has no game identity are left out of the exchange. Merges are authored in the game only, sectors only here.
- **Conflicts: the game wins.** The game accepts a portal change to a record only if it did not change that record since the last
  sync; otherwise the change is rejected as a `conflict` and the game's version overwrites the portal's with the next game delta.
  Changes to different records merge. Merging plots, deleting plots/ownership and transfers to the Treasury are rejected (game only);
  rejected records are listed in `meta.land_sync_issues`.
- **New records get no number in the portal.** A plot/street/district/transfer created here has a negative temporary id (the map
  shows "…", the plot "oczekuje na numer z gry"); the game assigns the real number during the sync and the result re-keys the row.
- The first game delta after a deploy (or after `nb:land_delta_reset` in the game) is the whole dataset: it **replaces** the
  portal's records, so make sure the last portal edits have been synced (or applied with the old `nb:land_pull_apply`) first.
- The whole-dataset routes (`POST /api/sync/land`, `GET /api/sync/export`, `nb:land_pull_*`) remain as an emergency tool only; the
  agent no longer uses them (`LAND_FULL=1` brings the push back, `LAND_DELTA=0` turns the delta exchange off). A full import resets
  the delta baseline.
- Existing deployments: run `schema.sql` once (it only adds the `sync_base` table).

**Other data** (city, metro): the game logs `[gov_city_export]` and `[trn_metro_export]` chunks and the agent POSTs the newest complete
one to `/api/sync/city` and `/api/sync/metro`. Portal metro data goes to the game with `--pull` as `nb:metro_pull_chunk`; applying it
stays a manual step (`nb:metro_pull_check`, `nb:metro_pull_apply`).

What the game cannot hold is skipped with a warning rather than invented: portal units have no geometry (game units stay as
they are), transfers to the Treasury and lottery entries without a winner are dropped, and merges need the surveyed areas
only the game has. Transaction days are raw `world.getDay()` on both sides; `Darowizna`/`Sprzedaż` map to `donation`/`sale`.

Existing deployments need `ALTER TABLE companies ADD COLUMN gov_number INTEGER;` (fresh installs get it from `schema.sql`).

## Commands: PAL and CIVIC actions from the portal (portal -> game)
Everything a player does in PAL (citizen app) or CIVIC (official app) can be requested in the portal: the Ratusz modal has *Moje sprawy (PAL)*
(any signed-in citizen with a linked game identity) and *Urząd (CIVIC)* (holders of `civic.*` permissions). The portal decides nothing: it queues a
command (`game_commands`, `api/src/commands.js`) and the **game executes it with the same checks as the app** and answers per command.
Statuses: `queued` -> `sent` -> `done` | `rejected` (with the game's message) | `expired` (no answer within 10 min; never re-sent).

Agent (`tools/sync-agent.mjs`, `PORTAL_COMMANDS=0` turns it off): `GET /api/sync/commands` -> `scriptevent nb:portal_command_chunk <batch> <i>/<n> <json>`
(json = `{"id": "<batch>", "commands": [{"id", "kind", "payload", "actorIdentity"}]}`, spaces escaped as ` `) -> `POST /api/sync/commands-sent {ids}`.
The game answers with chunks `[gov_command_result] <id> <i>/<n> <json>` where json = `{"id": "<batch>", "results": [{"id", "ok": true|false, "message"?}]}`;
the agent POSTs them to `/api/sync/command-results`. **Game side**: `GovernmentBP/src/registry/PortalCommands.ts` (wired in `interactions.ts`) reassembles the chunks, runs each command through the same registries as GovClerkApp/GovCitizenApp and logs the result. Authorisation in the game: CIVIC commands need `gov.citizens` (citizenship, companies) or `gov.council` (Council roles), checked with `Positions.can` like the apps do. The company application queue is `companyQueue` in the city export (`CityExport.ts`, filled by `PortalCommands.companyQueueForExport()`); entries are addressed by a stable id, not by queue index. (`POST /api/sync/company-queue` still exists as a fallback for a separate export.) Results are logged through `emitLogLines` (same as the other exports).

| kind | permission | payload | acts as |
|---|---|---|---|
| `citizenship.apply` | any citizen | `{}` | `actorIdentity` (the applicant) |
| `company.found` | any citizen | `{name, legalForm}` | `actorIdentity` (the applicant) |
| `citizenship.decide` | `civic.citizenship` | `{identityNumber, approve, reason?}` | the clerk `actorIdentity` |
| `company.decide` | `civic.company_queue` | `{queueId, approve, reason?}` | the clerk |
| `company.update` | `civic.companies` | `{number, legalForm}` | the clerk |
| `company.delete` | `civic.companies` | `{number}` | the clerk |
| `company.member` | `civic.companies` | `{number, identityNumber, role: owner\|employee\|remove}` | the clerk |
| `citizen.update` | `civic.citizens` | `{identityNumber, photoUrl?, profession?}` (omitted = unchanged, `""` = clear; `photoUrl` must be http(s), max 256; `profession` max 64) | the clerk (`gov.citizens`); target must be a citizen; notes/tags are game-only and untouched |
| `council.role` | `civic.council` | `{identityNumber, role: chairman\|radny\|none}` | the clerk |
| `codex.edit` | `civic.codex` | `{code: civil\|criminal\|construction, action: add\|modify\|repeal, id?, content?}` (`id` for modify/repeal, `content` ≤1000 chars for add/modify) | the council member; game checks `gov.council`. Writes straight into the effective codex (no session), bumps its version, `CodexRegistry.applyDirect` |
| `document.revoke` | `civic.documents` | `{id, reason?}` | the clerk (`gov.documents`) |
| `psa.create` | `civic.announcements` (game `gov.psa`) | `{title≤100, body≤500, tags[≤10], targetIdentityNumbers[≤50], expiresAfterDays\|null}` | the clerk; created like in GovClerkApp (and pushed to online players) |
| `psa.update` | `civic.announcements` | `{id, ...same fields}` | the clerk; players who already saw it do not see it again |
| `psa.delete` | `civic.announcements` | `{id}` | the clerk |

**PSA announcements** (CIVIC "Ogłoszenia"): `announcements: [{id, title, body, tags, targetIdentityNumbers, createdDay, expiresAfterDays, createdBy}]` is part of the
city export (`CityExport.ts`, from `PsaRegistry.getAll()`). The portal keeps it in the city snapshot but strips it from the public `GET /api/city`;
`GET /api/announcements` (needs `civic.announcements`) returns it with `active` (expiry rule of the game: `day - createdDay <= expiresAfterDays`).
An announcement matches a player when both filters pass (targets: identity numbers; tags: any shared tag; empty = no restriction).

`legalForm` is a `LegalForm` name of GovernmentBP (no `CITY_TREASURY`). The game should also re-check that `actorIdentity` really holds the clerk
rights (e.g. owns a licensed CIVIC install) if it wants the portal's permissions to be advisory only.
The codex is read from `council.codex` of the city export (public, shown in the city modal); editing is the `codex.edit` command above.

The city export's `citizens[]` carries `profession` and `photoUrl` (null when empty); the clerk-only `notes` and `tags` are deliberately not exported because `GET /api/city` is public.
Views read the normal city export: pending citizenship applications are citizens with `status: 1`; the company application queue is read from an
optional `companyQueue: [{id, name, legalForm, applicant}]` in the city export (until the game exports it the section says so).
Existing deployments: run `schema.sql` once (adds `game_commands`).

### Documents (`civic.documents`, PAL "Moje dokumenty")
Documents in the game are **printed books**. Each one carries a hidden marker; a clerk with `gov.documents` signs it ("Sign Document", the book must be in hand), which
creates a signature record in the `nb_docsig_*` scoreboards (type, subject identity, issued/expires day, revoked). The portal only sees that **registry**:
- game -> portal: the city export has `documents: [{id, docType, subject, issuedDay, expiresDay, revoked}]` (newest 500, built by `registry/sync/DocumentExport.ts`).
  `POST /api/sync/city` stores it in meta `game_documents` and it is stripped from the public `GET /api/city`. `GET /api/me/documents` (signed in) returns the
  viewer's own documents, or all of them for holders of `civic.documents` (`all: true`). `docType` is `passport`, `drivers_license` or `citizenship`.
- portal -> game: **`document.revoke`** (works remotely by signature id, same effect as the clerk app revoking a replaced passport).
- **Not possible from the portal** (needs the physical book in a player's hand in the game): signing a pending document, validating a book, printing/issuing a new one.
  Documents printed but not yet signed are not in the registry (they exist only as a marker inside the book). The UI says so.

## Metro (TransportationBP)
Tracks and platforms only exist in the game, so the portal shows the metro but never creates lines or stations. The format is
`api/src/MetroExchange.ts`, a verbatim copy of `TransportationBP/src/registry/metro/MetroExchange.ts` (the canonical one; keep
them identical), described in `schema/transportation.schema.json`.

**Game -> portal** (stations with the world position of their platforms, lines with colour, stops and the drawn route): the
game exports automatically and the agent posts it to `/api/sync/metro`. The import is **refused (409)** while admin edits made in the
portal have not been applied in the game yet, so they are never silently lost; it goes through once the game reports them.
Lines that do not compile are drawn as dashed straight links between their stops.

**Portal -> game** (admin edits in the portal: line colour, speed, dwell, trains, kind and stops, plus station names): `--pull`
delivers the `metro-updates` document (`GET /api/sync/metro-export`); in the game run `/scriptevent nb:metro_pull_check`, then
`/scriptevent nb:metro_pull_apply`. Only existing ids are updated; a running line whose stops or kind changed is stopped and has to be
compiled and started again from the controller. Line names stay as they are (the voice announcements only know M1-M12).

Rows edited in the portal are marked (`portal_edited`) until the game's next export replaces them.

## Building permits and city variables
Both arrive in the city snapshot (`permits`, `variables`; no schema change, served by `GET /api/city`). The Ratusz modal has
*Pozwolenia* (status tracker per permit, "mine" filter) and *Zmienne* (registry, scheduled values, history); a plot modal has a
*Zabudowa* section. A plot counts as built only when one of its permits is `completed`; plots with a permit in progress get an
orange dashed outline on the map. The allowance's variables (`allowance.*`) and Council motions about them are stripped from the
public response, like the rest of the allowance config.


## Driver's licences
The game's only citizen licence is the driver's licence (`DriversLicenseRegistry`; issued by printing + signing a document in CIVIC, no expiry, revoked only when reissued). `CityExport.ts` adds `driversLicense` to every citizen: `null` (never issued) or `{ status: 'valid' | 'revoked' | 'unknown', issuedDay, expiresDay }` (days 0-indexed). It is stripped from the public `GET /api/city`; `GET /api/me/licenses` (signed in) returns `{ own, all, receivedAt }` — `own` is the viewer's licence, `all` (every holder) only with `civic.documents`. The portal views are read-only: *Moje sprawy (PAL) → Licencje* and *Urząd (CIVIC) → Prawa jazdy obywateli*. There are no portal commands for licences, because the game offers none without the printer/scanner (issue, sign) and has no revoke action in the apps.
