// Automated sync with GovernmentBP, driven by tools/sync-agent.mjs (SYNC_TOKEN, no user session):
//   POST /api/sync/land   game -> portal: a land export document ([gov_land_export]); replaces the land dataset
//   POST /api/sync/city   game -> portal: a city export document ([gov_city_export]); stored as a read-only snapshot
//   POST /api/sync/metro  game -> portal: a metro snapshot ([trn_metro_export]); refused (409) while portal edits are pending
//   GET/POST /api/sync/land-delta, POST /api/sync/land-result   the automatic delta exchange (see delta.js); the routes above for land are the manual full ones
//   GET  /api/sync/export portal -> game: the current land export document (what nb:land_pull_chunk receives)
//   GET  /api/sync/metro-export  portal -> game: the metro updates document (what nb:metro_pull_chunk receives)
//   POST /api/sync/network  game -> portal: Magenta network coverage ([net_coverage_export]); GET /api/network is the public read
//   GET  /api/city        public: the stored city snapshot
// Unchanged documents (same hash, ignoring exportedAt) are skipped.
import { sha256Hex, timingSafeEqual } from './auth.js';
import { buildExport, importDoc } from './exchange.js';
import { buildOutbox, receiveGameDelta, receiveResult, resetDelta } from './delta.js';
import { buildUpdates, importMetroSnapshot } from './metro.js';
import { can } from './permissions.js';

async function authorized(env, request) {
    const given = (request.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
    return !!env.SYNC_TOKEN && timingSafeEqual(await sha256Hex(given), await sha256Hex(env.SYNC_TOKEN));
}

const DENIED = { status: 401, body: { error: 'unauthorized' } };

/** null when the request carries the sync token, otherwise the 401 reply. */
export async function syncGuard(env, request) { return (await authorized(env, request)) ? null : DENIED; }

async function hashDoc(doc) {
    return sha256Hex(JSON.stringify({ ...doc, exportedAt: undefined }));
}

async function getMeta(db, key) {
    return (await db.prepare('SELECT value FROM meta WHERE key = ?1').bind(key).first())?.value ?? null;
}
const setMeta = (db, key, value) =>
    db.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();

export async function syncLand(env, request, body) {
    if (!(await authorized(env, request))) return DENIED;
    const doc = body?.doc ?? body;
    if (doc === null || typeof doc !== 'object') return { status: 400, body: { error: 'invalid_request' } };

    const hash = await hashDoc(doc);
    if (await getMeta(env.DB, 'sync_land_hash') === hash) return { status: 200, body: { ok: true, unchanged: true } };

    // viewer.number is only used for the audit log; null marks the sync agent.
    const result = await importDoc(env, { number: null }, doc, { dryRun: false })
        .catch(err => err?.status ? { status: err.status, body: err.body } : Promise.reject(err));
    if (result.status === 200) {
        await setMeta(env.DB, 'sync_land_hash', hash);
        await resetDelta(env.DB);   // a full import replaces everything: the delta exchange starts over with the next game delta
    }
    return result;
}

/** GET: the portal's changes for the game. */
export async function syncLandDeltaOut(env, request) {
    if (!(await authorized(env, request))) return DENIED;
    return { status: 200, body: await buildOutbox(env.DB) };
}

/** POST: the game's changes for the portal. */
export async function syncLandDeltaIn(env, request, body) {
    if (!(await authorized(env, request))) return DENIED;
    return receiveGameDelta(env.DB, body);
}

/** POST: the game's answer to a delta from syncLandDeltaOut. */
export async function syncLandResult(env, request, body) {
    if (!(await authorized(env, request))) return DENIED;
    return receiveResult(env.DB, body);
}

export async function syncCity(env, request, body) {
    if (!(await authorized(env, request))) return DENIED;
    let doc = body?.doc ?? body;
    if (doc === null || typeof doc !== 'object') return { status: 400, body: { error: 'invalid_document' } };
    // A partial export carries only the sections that changed in the game (`partial: true`); merge them into the stored snapshot.
    if (doc.partial === true) {
        const row = await env.DB.prepare('SELECT doc FROM city_snapshot WHERE id = 1').first();
        let base = null;
        try { base = row?.doc ? JSON.parse(row.doc) : null; } catch {}
        if (!base || !Array.isArray(base.citizens)) return { status: 409, body: { error: 'need_full' } };
        const { partial, ...sections } = doc;
        doc = { ...base, ...sections };
    }
    if (!Array.isArray(doc.citizens) || !Array.isArray(doc.companies)) {
        return { status: 400, body: { error: 'invalid_document' } };
    }
    const hash = await hashDoc(doc);
    const current = await env.DB.prepare('SELECT hash FROM city_snapshot WHERE id = 1').first();
    if (current?.hash === hash) return { status: 200, body: { ok: true, unchanged: true } };

    // The game's permission positions drive the portal's permissions (see permissions.js); kept apart so a login does not parse the whole city document.
    if (Array.isArray(doc.govPositions)) await setMeta(env.DB, 'game_positions', JSON.stringify(doc.govPositions));
    // Signed documents (passports, licences, ...) are personal data: stored apart from the public snapshot, served only through readMyDocuments.
    if (Array.isArray(doc.documents)) await setMeta(env.DB, 'game_documents', JSON.stringify(cleanDocuments(doc.documents)));
    await env.DB.prepare(`INSERT INTO city_snapshot (id, hash, doc, received_at) VALUES (1, ?1, ?2, datetime('now'))
                          ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, doc = excluded.doc, received_at = excluded.received_at`)
        .bind(hash, JSON.stringify(doc)).run();
    return { status: 200, body: { ok: true, citizens: doc.citizens.length, companies: doc.companies.length } };
}

/** Company applications waiting in the game ({ companyQueue: [{ id, name, legalForm, applicant }] }), exported separately from the city snapshot. */
export async function syncCompanyQueue(env, request, body) {
    if (!(await authorized(env, request))) return DENIED;
    const doc = body?.doc ?? body;
    if (!Array.isArray(doc?.companyQueue)) return { status: 400, body: { error: 'invalid_document' } };
    const clean = doc.companyQueue.slice(0, 200)
        .filter(q => Number.isInteger(q?.id) && Number.isInteger(q?.applicant) && typeof q?.name === 'string')
        .map(q => ({ id: q.id, name: q.name.slice(0, 64), legalForm: String(q.legalForm ?? 'OTHER').slice(0, 32), applicant: q.applicant }));
    await setMeta(env.DB, 'company_queue', JSON.stringify(clean));
    return { status: 200, body: { ok: true, entries: clean.length } };
}

export async function syncMetro(env, request, body) {
    if (!(await authorized(env, request))) return DENIED;
    const doc = body?.doc ?? body;
    if (doc === null || typeof doc !== 'object') return { status: 400, body: { error: 'invalid_request' } };

    const hash = await hashDoc(doc);
    if (await getMeta(env.DB, 'sync_metro_hash') === hash) return { status: 200, body: { ok: true, unchanged: true } };

    const result = await importMetroSnapshot(env, { number: null }, doc, { dryRun: false, refuseOverwrite: true })
        .catch(err => err?.status ? { status: err.status, body: err.body } : Promise.reject(err));
    if (result.status === 200) await setMeta(env.DB, 'sync_metro_hash', hash);
    return result;
}

/** Game -> portal: the Magenta network coverage ([net_coverage_export], NetworkingBP). Kept as one JSON document in `meta`. */
export async function syncNetwork(env, request, body) {
    if (!(await authorized(env, request))) return DENIED;
    const doc = body?.doc ?? body;
    if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.towers)) return { status: 400, body: { error: 'invalid_document' } };

    const num = v => (Number.isFinite(v) ? Math.round(v) : null);
    const clean = {
        operator: String(doc.operator ?? 'Magenta').slice(0, 40),
        rangeMin: num(doc.rangeMin) ?? 60,
        rangeMax: num(doc.rangeMax) ?? 100,
        towers: doc.towers.slice(0, 2000)
            .map(t => ({ x: num(t?.x), z: num(t?.z), type: t?.type === 'antenna' ? 'antenna' : 'tower', active: t?.active === true }))
            .filter(t => t.x !== null && t.z !== null)
    };
    const json = JSON.stringify(clean);
    if (await getMeta(env.DB, 'network_coverage') === json) return { status: 200, body: { ok: true, unchanged: true } };
    await setMeta(env.DB, 'network_coverage', json);
    return { status: 200, body: { ok: true, towers: clean.towers.length } };
}

/** Public: the stored coverage (no towers until the game has exported once). */
export async function readNetwork(db) {
    try { return JSON.parse(await getMeta(db, 'network_coverage')) ?? { towers: [] }; } catch { return { towers: [] }; }
}

export async function syncMetroExport(env, request) {
    if (!(await authorized(env, request))) return DENIED;
    const doc = await buildUpdates(env.DB);
    return { status: 200, body: { doc, hash: await hashDoc(doc) } };
}

export async function syncExport(env, request) {
    if (!(await authorized(env, request))) return DENIED;
    const result = await buildExport(env.DB, { allowUnlinked: true });
    return { status: 200, body: { doc: result.doc, warnings: result.warnings, hash: await hashDoc(result.doc) } };
}

/** The stored snapshot. The public view never contains allowance data (config, history or per-citizen amounts). */
async function readCitySnapshot(db) {
    const row = await db.prepare('SELECT received_at, doc FROM city_snapshot WHERE id = 1').first();
    return row ? { doc: JSON.parse(row.doc), receivedAt: row.received_at } : null;
}

export async function readCity(db) {
    const row = await readCitySnapshot(db);
    if (!row) return { snapshot: null };
    const { allowance, govPositions, documents, announcements: _psa, ...doc } = row.doc;   // announcements: only via readAnnouncements (civic.announcements)
    if (!Array.isArray(doc.companyQueue)) {
        try { const q = JSON.parse(await getMeta(db, 'company_queue')); if (Array.isArray(q)) doc.companyQueue = q; } catch { /* not exported yet */ }
    }
    doc.citizens = (doc.citizens ?? []).map(({ allowance: _a, driversLicense: _l, ...c }) => c);
    // City variables are public, except the allowance parameters (like the rest of the allowance config).
    if (doc.variables) {
        const open = d => d.group !== 'allowance';
        const keys = new Set((doc.variables.definitions ?? []).filter(open).map(d => d.key));
        doc.variables = {
            definitions: (doc.variables.definitions ?? []).filter(open),
            scheduled: (doc.variables.scheduled ?? []).filter(s => keys.has(s.key)),
            history: (doc.variables.history ?? []).filter(h => keys.has(h.key))
        };
    }
    if (doc.council?.motions) {
        doc.council.motions = doc.council.motions.map(m => m.variableVote?.key?.startsWith('allowance.')
            ? { ...m, variableVote: null, title: 'Głosowanie nad parametrem dodatku', description: '' } : m);
    }
    return { snapshot: doc, receivedAt: row.receivedAt };
}

/** PSA announcements from the last city export (GET /api/announcements, needs civic.announcements). `active` mirrors the game's expiry rule. */
export async function readAnnouncements(db) {
    const row = await readCitySnapshot(db);
    const day = row?.doc.day;
    const list = (Array.isArray(row?.doc.announcements) ? row.doc.announcements : []).map(a => ({
        ...a, active: a.expiresAfterDays === null || a.expiresAfterDays === undefined || typeof day !== 'number' || day - a.createdDay <= a.expiresAfterDays
    }));
    return { announcements: list, exported: Array.isArray(row?.doc.announcements), day: day ?? null, receivedAt: row?.receivedAt ?? null };
}

/** What the signed-in citizen really earns per day per source (never the parameter values). */
/** Game document registry rows ({ id, docType, subject, issuedDay, expiresDay, revoked }) -> sanitised list. */
function cleanDocuments(list) {
    return list.slice(0, 2000)
        .filter(d => typeof d?.id === 'string' && /^[A-Za-z0-9]{1,64}$/.test(d.id) && Number.isInteger(d.subject))
        .map(d => ({
            id: d.id, docType: String(d.docType ?? '').slice(0, 40), subject: d.subject,
            issuedDay: Number.isInteger(d.issuedDay) ? d.issuedDay : 0,
            expiresDay: Number.isInteger(d.expiresDay) ? d.expiresDay : null,
            revoked: d.revoked === true
        }));
}

/** The signed documents the viewer may see: their own, or every one for holders of civic.documents. */
export async function readMyDocuments(db, viewer) {
    const raw = await getMeta(db, 'game_documents');
    let list = [];
    try { list = JSON.parse(raw) ?? []; } catch { /* not exported yet */ }
    const all = can(viewer, 'civic.documents');
    const row = await readCitySnapshot(db);
    return { documents: all ? list : list.filter(d => d.subject === viewer.identityNumber), all, day: row?.doc.day ?? null, exported: raw !== null && raw !== undefined };
}

export async function readMyAllowance(db, viewer) {
    const row = await readCitySnapshot(db);
    const c = row?.doc.citizens?.find(x => x.identityNumber === viewer.identityNumber);
    if (!c?.allowance) return { allowance: null };
    const { earnings, daily, balance, paidTotal, functions } = c.allowance;
    return { allowance: { earnings, daily, balance, paidTotal, functions }, receivedAt: row.receivedAt };
}

/** Driver's licences (citizen.driversLicense in the city export): `own` for the signed-in citizen, `all` (every holder) only with civic.documents.
 *  Never part of the public snapshot. */
export async function readLicenses(db, viewer) {
    const row = await readCitySnapshot(db);
    const holders = (row?.doc.citizens ?? []).filter(c => c.driversLicense);
    const pick = c => ({ identityNumber: c.identityNumber, name: c.name, driversLicense: c.driversLicense });
    const own = holders.find(c => c.identityNumber === viewer.identityNumber);
    return { own: own ? pick(own).driversLicense : null, all: viewer.permissions?.includes('civic.documents') ? holders.map(pick) : null, receivedAt: row?.receivedAt ?? null };
}
