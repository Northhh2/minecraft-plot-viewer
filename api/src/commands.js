// Portal -> game commands: the portal-side twin of what players do in the game's PAL (citizen) and CIVIC (official) apps.
//
//   POST /api/commands             queue a command (permission per kind, see COMMANDS)
//   GET  /api/commands             my commands; holders of civic.* permissions see everyone's recent ones
//   GET  /api/sync/commands        (agent) queued commands, as one batch
//   POST /api/sync/commands-sent   (agent) { ids } the batch reached the game
//   POST /api/sync/command-results (agent) { id, results: [{ id, ok, message? }] } the game's answers
//
// The game executes a command with the same checks as the app (the portal is not trusted to decide) and answers per command.
// A command the game does not answer within SENT_TIMEOUT_MIN minutes becomes `expired` and is never re-sent (several
// commands are not idempotent). Protocol for the game side: see the "Commands" section of api/README.md.

import { can, canAny } from './permissions.js';
import { readAnnouncements } from './sync.js';

export const LEGAL_FORMS = ['SOLE_PROPRIETORSHIP', 'PARTNERSHIP', 'FOUNDATION', 'RELIGIOUS_INSTITUTION', 'PUBLIC_INSTITUTION', 'OTHER'];
const SENT_TIMEOUT_MIN = 10;
const MAX_OPEN_PER_ACTOR = 10;
const UNSAFE = /[<>&"'`\\\u0000-\u001f]/;

const bad = field => Object.assign(new Error('invalid_field'), { status: 400, body: { error: 'invalid_field', field } });
const int = (v, field) => { if (!Number.isInteger(v) || v < 1 || v > 1e9) throw bad(field); return v; };
const bool = (v, field) => { if (typeof v !== 'boolean') throw bad(field); return v; };
const text = (v, field, max, required = true) => {
    if (v === undefined || v === null || v === '') { if (required) throw bad(field); return undefined; }
    if (typeof v !== 'string' || v.trim().length === 0 || v.length > max || UNSAFE.test(v)) throw bad(field);
    return v.trim();
};
export const CODEX_CODES = ['civil', 'criminal', 'construction'];
/** Optional profile string: undefined = leave unchanged, '' = clear. */
const profileText = (v, field, max) => { if (v === undefined || v === null) return undefined; if (typeof v !== 'string' || v.length > max || UNSAFE.test(v)) throw bad(field); return v.trim(); };
const profileUrl = (v, field) => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string' || v.length > 256 || /[\s<>"'`\\\u0000-\u001f]/.test(v) || (v !== '' && !/^https?:\/\/[^/]+/i.test(v))) throw bad(field);
    return v;
};
const oneOf = (v, list, field) => { if (!list.includes(v)) throw bad(field); return v; };

/** PSA announcement fields (limits of the game's clerk app: title 100, body 500; quotes and line breaks are fine, they travel as JSON). */
const CONTROL = /[\u0000-\u0009\u000b-\u001f]/;
function psaPayload(p) {
    const str = (v, field, max) => { if (typeof v !== 'string' || v.trim().length === 0 || v.length > max || CONTROL.test(v)) throw bad(field); return v.trim(); };
    const list = (v, field, max, one) => { if (v === undefined || v === null) return []; if (!Array.isArray(v) || v.length > max) throw bad(field); return v.map(one); };
    const days = p.expiresAfterDays;
    if (days !== null && days !== undefined && (!Number.isInteger(days) || days < 0 || days > 3650)) throw bad('expiresAfterDays');
    return {
        title: str(p.title, 'title', 100), body: str(p.body, 'body', 500),
        tags: list(p.tags, 'tags', 10, t => str(t, 'tags', 32)),
        targetIdentityNumbers: list(p.targetIdentityNumbers, 'targetIdentityNumbers', 50, n => int(n, 'targetIdentityNumbers')),
        expiresAfterDays: days ?? null
    };
}

/** kind -> { perm: permission key or null (any citizen), self: acts for the signed-in citizen, label, clean(payload) } */
export const COMMANDS = {
    'citizenship.apply': { perm: null, self: true, label: 'Wniosek o obywatelstwo', clean: () => ({}) },
    'company.found': { perm: null, self: true, label: 'Wniosek o rejestrację firmy', clean: p => ({ name: text(p.name, 'name', 48), legalForm: oneOf(p.legalForm, LEGAL_FORMS, 'legalForm') }) },
    'citizenship.decide': { perm: 'civic.citizenship', label: 'Decyzja w sprawie obywatelstwa', clean: p => ({ identityNumber: int(p.identityNumber, 'identityNumber'), approve: bool(p.approve, 'approve'), reason: text(p.reason, 'reason', 120, false) }) },
    'company.decide': { perm: 'civic.company_queue', label: 'Decyzja w sprawie rejestracji firmy', clean: p => ({ queueId: int(p.queueId, 'queueId'), approve: bool(p.approve, 'approve'), reason: text(p.reason, 'reason', 120, false) }) },
    'company.update': { perm: 'civic.companies', label: 'Zmiana formy prawnej firmy', clean: p => ({ number: int(p.number, 'number'), legalForm: oneOf(p.legalForm, LEGAL_FORMS, 'legalForm') }) },
    'company.delete': { perm: 'civic.companies', label: 'Usunięcie firmy', clean: p => ({ number: int(p.number, 'number') }) },
    'company.member': { perm: 'civic.companies', label: 'Członek firmy', clean: p => ({ number: int(p.number, 'number'), identityNumber: int(p.identityNumber, 'identityNumber'), role: oneOf(p.role, ['owner', 'employee', 'remove'], 'role') }) },
    'codex.edit': { perm: 'civic.codex', label: 'Edycja kodeksu', clean: p => {
        const action = oneOf(p.action, ['add', 'modify', 'repeal'], 'action');
        const out = { code: oneOf(p.code, CODEX_CODES, 'code'), action };
        if (action !== 'add') out.id = text(p.id, 'id', 12);
        if (action !== 'repeal') out.content = text(p.content, 'content', 1000);
        return out;
    } },
    'citizen.update': { perm: 'civic.citizens', label: 'Edycja profilu obywatela', clean: p => {
        const out = { identityNumber: int(p.identityNumber, 'identityNumber'), photoUrl: profileUrl(p.photoUrl, 'photoUrl'), profession: profileText(p.profession, 'profession', 64) };
        if (out.photoUrl === undefined && out.profession === undefined) throw bad('photoUrl');
        return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
    } },
    'document.revoke': { perm: 'civic.documents', label: 'Unieważnienie dokumentu', clean: p => {
        if (typeof p.id !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(p.id)) throw bad('id');
        return { id: p.id, reason: text(p.reason, 'reason', 120, false) };
    } },
    'psa.create': { perm: 'civic.announcements', label: 'Nowe ogłoszenie (PSA)', clean: p => psaPayload(p) },
    'psa.update': { perm: 'civic.announcements', label: 'Zmiana ogłoszenia (PSA)', clean: p => ({ id: int(p.id, 'id'), ...psaPayload(p) }) },
    'psa.delete': { perm: 'civic.announcements', label: 'Usunięcie ogłoszenia (PSA)', clean: p => ({ id: int(p.id, 'id') }) },
    'council.role': { perm: 'civic.council', label: 'Rola w Radzie', clean: p => ({ identityNumber: int(p.identityNumber, 'identityNumber'), role: oneOf(p.role, ['chairman', 'radny', 'none'], 'role') }) }
};

const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });
const out = r => ({ id: r.id, kind: r.kind, label: COMMANDS[r.kind]?.label ?? r.kind, payload: JSON.parse(r.payload), status: r.status, message: r.message, createdAt: r.created_at, doneAt: r.done_at, actor: r.actor_name ?? null });

async function expireStale(db) {
    await db.prepare(`UPDATE game_commands SET status = 'expired', message = 'Gra nie odpowiedziała na polecenie.', done_at = datetime('now')
                      WHERE status = 'sent' AND sent_at < datetime('now', ?1)`).bind(`-${SENT_TIMEOUT_MIN} minutes`).run();
}

async function create(env, viewer, body) {
    if (!viewer) return fail(401, 'unauthorized');
    const spec = COMMANDS[body?.kind];
    if (!spec) return fail(400, 'unknown_command');
    if (spec.perm && !can(viewer, spec.perm)) return fail(403, 'forbidden', { missing: [spec.perm] });
    if (!viewer.identityNumber) return fail(409, 'no_game_identity');
    let payload;
    try { payload = spec.clean(body.payload ?? {}); } catch (err) { if (err.status) return { status: err.status, body: err.body }; throw err; }
    const json = JSON.stringify(payload);

    await expireStale(env.DB);
    const open = await env.DB.prepare(`SELECT kind, payload FROM game_commands WHERE actor = ?1 AND status IN ('queued', 'sent')`).bind(viewer.number).all();
    if (open.results.some(r => r.kind === body.kind && r.payload === json)) return fail(409, 'already_queued');
    if (open.results.length >= MAX_OPEN_PER_ACTOR) return fail(429, 'too_many_open_commands');

    const res = await env.DB.prepare(`INSERT INTO game_commands (kind, payload, actor, actor_identity) VALUES (?1, ?2, ?3, ?4)`)
        .bind(body.kind, json, viewer.number, viewer.identityNumber).run();
    await env.DB.prepare(`INSERT INTO audit_log (actor, entity, entity_id, action, diff) VALUES (?1, 'command', ?2, ?3, ?4)`)
        .bind(viewer.number, res.meta.last_row_id, body.kind, json).run();
    return { status: 201, body: { id: res.meta.last_row_id, status: 'queued' } };
}

async function list(env, viewer) {
    if (!viewer) return fail(401, 'unauthorized');
    await expireStale(env.DB);
    const official = canAny(viewer, Object.values(COMMANDS).map(c => c.perm).filter(Boolean));
    const rows = (await env.DB.prepare(
        `SELECT g.*, c.name AS actor_name FROM game_commands g LEFT JOIN citizens c ON c.number = g.actor
         WHERE (?1 = 1 OR g.actor = ?2) ORDER BY g.id DESC LIMIT 60`).bind(official ? 1 : 0, viewer.number).all()).results;
    return { status: 200, body: { commands: rows.map(out) } };
}

/** Returns { status, body } for a command route that needs a signed-in viewer, or null. */
export async function handleCommands(env, viewer, method, url, body) {
    if (url.pathname === '/api/announcements' && method === 'GET') {
        if (!viewer) return fail(401, 'unauthorized');
        if (!can(viewer, 'civic.announcements')) return fail(403, 'forbidden', { missing: ['civic.announcements'] });
        return { status: 200, body: await readAnnouncements(env.DB) };
    }
    if (url.pathname !== '/api/commands') return null;
    if (method === 'POST') return create(env, viewer, body);
    if (method === 'GET') return list(env, viewer);
    return null;
}

// ─── sync agent side ─────────────────────────────────────────────────────────────

export async function commandsOutbox(db) {
    await expireStale(db);
    const rows = (await db.prepare(`SELECT id, kind, payload, actor_identity FROM game_commands WHERE status = 'queued' ORDER BY id LIMIT 50`).all()).results;
    return { status: 200, body: { commands: rows.map(r => ({ id: r.id, kind: r.kind, payload: JSON.parse(r.payload), actorIdentity: r.actor_identity })) } };
}

export async function commandsSent(db, body) {
    const ids = Array.isArray(body?.ids) ? body.ids.filter(Number.isInteger) : null;
    if (!ids) return fail(400, 'invalid_request');
    if (ids.length) await db.prepare(`UPDATE game_commands SET status = 'sent', sent_at = datetime('now') WHERE status = 'queued' AND id IN (${ids.map(() => '?').join(',')})`).bind(...ids).run();
    return { status: 200, body: { ok: true } };
}

export async function commandResults(db, body) {
    const results = Array.isArray(body?.results) ? body.results : null;
    if (!results) return fail(400, 'invalid_request');
    let n = 0;
    for (const r of results.slice(0, 200)) {
        if (!Number.isInteger(r?.id)) continue;
        const message = typeof r.message === 'string' ? r.message.slice(0, 200) : null;
        const res = await db.prepare(`UPDATE game_commands SET status = ?1, message = ?2, done_at = datetime('now') WHERE id = ?3 AND status IN ('sent', 'queued', 'expired')`)
            .bind(r.ok === true ? 'done' : 'rejected', message, r.id).run();
        n += res.meta.changes ?? 0;
    }
    return { status: 200, body: { ok: true, updated: n } };
}
