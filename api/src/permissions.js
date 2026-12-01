// Permission system. Replaces the old fixed roles (citizen / clerk / admin): a citizen holds individual permissions,
// each one mirroring a function of the game's apps, so the portal grants exactly what the same player has in the game.
//
// SOURCE OF TRUTH = the game's positions (framework Positions, permissions `gov.*`), exported in the city snapshot as
// `govPositions` and kept in meta `game_positions`. A catalogue entry with `game: 'gov.x'` is held by exactly the players whose
// position grants gov.x. While nobody in the game holds gov.x (the game leaves such a permission open) the portal does not open
// it to everybody: it falls back to the manually granted entry (the converted old roles) so nobody is locked out during the
// switch. Entries without `game` (metro.edit, plot.destructive, portal.*) exist only in the portal and are always manual.
//
//   PAL    citizen self-service app   - every signed-in citizen, nothing to grant (not stored)
//   CIVIC  official app (gov_clerk)   - civic.*
//   PLOT   land registry (gov_land_clerk) - plot.*
//   (portal-only functions)           - metro.*, portal.*
//
// `live` marks what the portal can already do. The others can be granted (and are stored) so that rights can be set up
// ahead of time, but nothing in the portal enforces or offers them until the matching feature exists.

export const PERMISSIONS = [
    // PLOT - menus of LandClerkApp
    { key: 'plot.plots', game: 'gov.land', app: 'PLOT', live: true, label: 'Rejestr działek', description: 'Dodawanie i edycja działek (menu „Ewidencja działek”).' },
    { key: 'plot.owner', game: 'gov.land', app: 'PLOT', live: true, label: 'Zmiana właściciela', description: 'Przekazanie własności działki i zlecenie płatności.' },
    { key: 'plot.streets', game: 'gov.land', app: 'PLOT', live: true, label: 'Rejestr ulic', description: 'Dodawanie i edycja ulic.' },
    { key: 'plot.units', game: 'gov.land', app: 'PLOT', live: true, label: 'Rejestr lokali', description: 'Lokale na działkach i ich najemcy.' },
    { key: 'plot.lottery', game: 'gov.land', app: 'PLOT', live: true, label: 'Loteria działkowa', description: 'Losowanie działek i podgląd kwot loterii.' },
    { key: 'plot.ownership', game: 'gov.land', app: 'PLOT', live: true, label: 'Historia własności', description: 'Wgląd w wartości transakcji i statusy płatności.' },
    { key: 'plot.merges', game: 'gov.land', app: 'PLOT', live: true, label: 'Łączenie działek', description: 'Łączenie działek (kolejka połączeń).' },
    { key: 'plot.settings', game: 'gov.land', app: 'PLOT', live: true, label: 'Ustawienia ewidencji', description: 'Dzielnice, sektory, typy zagospodarowania, loteria.' },
    { key: 'plot.destructive', app: 'PLOT', live: true, label: 'Usuwanie i rozłączanie', description: 'Usuwanie działek, ulic i dzielnic, rozłączanie działek, ignorowanie kolizji.' },
    // CIVIC - menus of GovClerkApp
    { key: 'civic.citizenship', game: 'gov.citizens', app: 'CIVIC', live: true, label: 'Wnioski o obywatelstwo', description: 'Kolejka wniosków: zatwierdzanie i odrzucanie.' },
    { key: 'civic.citizens', game: 'gov.citizens', app: 'CIVIC', live: true, label: 'Rejestr obywateli', description: 'Edycja profili obywateli (zdjęcie, zawód). Dodawanie ręczne tylko w grze.' },
    { key: 'civic.company_queue', game: 'gov.citizens', app: 'CIVIC', live: true, label: 'Wnioski o rejestrację firm', description: 'Kolejka rejestracji firm.' },
    { key: 'civic.companies', game: 'gov.citizens', app: 'CIVIC', live: true, label: 'Rejestr firm', description: 'Forma prawna, członkowie, usuwanie firm.' },
    { key: 'civic.documents', game: 'gov.documents', app: 'CIVIC', live: true, label: 'Dokumenty', description: 'Rejestr podpisanych dokumentów (paszporty, prawa jazdy, zaświadczenia) i ich unieważnianie. Podpisanie i weryfikacja wymagają dokumentu fizycznie w ręku w grze.' },
    { key: 'civic.council', game: 'gov.council', app: 'CIVIC', live: true, label: 'Role w Radzie', description: 'Przewodniczący i radni.' },
    { key: 'civic.codex', game: 'gov.council', app: 'CIVIC', live: true, label: 'Kodeksy', description: 'Kodeksy i historia wniosków Rady.' },
    { key: 'civic.announcements', game: 'gov.psa', app: 'CIVIC', live: false, label: 'Ogłoszenia (PSA)', description: 'Zarządzanie ogłoszeniami miejskimi.' },
    // Portal-only functions
    { key: 'metro.edit', app: 'PORTAL', live: true, label: 'Edycja metra', description: 'Parametry linii i nazwy stacji.' },
    { key: 'portal.audit', app: 'PORTAL', live: true, label: 'Dziennik zmian', description: 'Podgląd historii zmian w portalu.' },
    { key: 'portal.maintenance', app: 'PORTAL', live: true, label: 'Obsługa portalu', description: 'Jednorazowe operacje (np. mapowanie starych firm).' },
    { key: 'portal.permissions', app: 'PORTAL', live: true, label: 'Nadawanie uprawnień', description: 'Przyznawanie i odbieranie uprawnień innym graczom.' }
];

export const ALL_PERMISSIONS = PERMISSIONS.map(p => p.key);
const KNOWN = new Set(ALL_PERMISSIONS);

/** What the old roles meant, used once to convert existing accounts (see ensureMigrated). */
const LEGACY = {
    admin: ALL_PERMISSIONS,
    clerk: ['plot.plots', 'plot.owner', 'plot.streets', 'plot.lottery', 'plot.ownership', 'plot.merges', 'plot.settings', 'portal.audit']
};

let migrated = false;

/** One-time conversion of the old `citizens.role` column into permissions. Idempotent and guarded by a meta flag, so a
 *  permission revoked later is never granted again. */
export async function ensureMigrated(db) {
    if (migrated) return;
    const done = await db.prepare("SELECT value FROM meta WHERE key = 'permissions_migrated'").first();
    if (!done) {
        const holders = (await db.prepare("SELECT number, role FROM citizens WHERE role IN ('clerk', 'admin')").all()).results;
        const stmts = holders.flatMap(c => (LEGACY[c.role] ?? []).map(key =>
            db.prepare('INSERT OR IGNORE INTO citizen_permissions (citizen_number, permission) VALUES (?1, ?2)').bind(c.number, key)));
        stmts.push(db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('permissions_migrated', '1')"));
        await db.batch(stmts);
    }
    migrated = true;
}

/** Same wildcard rules as the game's Positions.grants: exact, `gov.*` families and `*`. */
const grants = (position, permission) => (position.permissions ?? []).some(g => g === permission || g === '*' || (g.endsWith('.*') && permission.startsWith(g.slice(0, -1))));

export async function loadGamePositions(db) {
    try {
        const row = await db.prepare("SELECT value FROM meta WHERE key = 'game_positions'").first();
        const list = row ? JSON.parse(row.value) : [];
        return Array.isArray(list) ? list : [];
    } catch { return []; }
}

/** gov permission -> { holders: number[], restricted: boolean } for every game permission the catalogue maps to. */
export function gameState(positions) {
    const out = {};
    for (const gov of new Set(PERMISSIONS.map(p => p.game).filter(Boolean))) {
        const holders = [...new Set(positions.filter(p => grants(p, gov)).flatMap(p => p.holders ?? []))];
        out[gov] = { holders, restricted: holders.length > 0 };
    }
    return out;
}

/** Effective permissions: game-controlled ones follow the game's positions; the rest (and unrestricted game ones) the manual grants. */
export function effectivePermissions(manual, identityNumber, state) {
    return PERMISSIONS.filter(p => {
        const g = p.game && state[p.game];
        if (g?.restricted) return identityNumber != null && g.holders.includes(identityNumber);
        return manual.includes(p.key);
    }).map(p => p.key);
}

export async function loadManualPermissions(db, citizenNumber) {
    const rows = (await db.prepare('SELECT permission FROM citizen_permissions WHERE citizen_number = ?1').bind(citizenNumber).all()).results;
    return rows.map(r => r.permission).filter(k => KNOWN.has(k));
}

export async function loadPermissions(db, citizenNumber, identityNumber = null) {
    const [manual, positions] = await Promise.all([loadManualPermissions(db, citizenNumber), loadGamePositions(db)]);
    return effectivePermissions(manual, identityNumber, gameState(positions));
}

export const can = (viewer, key) => !!viewer && Array.isArray(viewer.permissions) && viewer.permissions.includes(key);
export const canAny = (viewer, keys) => keys.some(k => can(viewer, k));
/** True when the viewer holds any official permission (shown as a badge on their profile). */
export const isOfficial = viewer => !!viewer && Array.isArray(viewer.permissions) && viewer.permissions.some(k => !k.startsWith('pal.'));

// ─── management routes ───────────────────────────────────────────────────────────

const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

async function list(env, viewer) {
    if (!can(viewer, 'portal.permissions')) return fail(viewer ? 403 : 401, viewer ? 'forbidden' : 'unauthorized');
    const [citizens, grantRows, positions] = await Promise.all([
        env.DB.prepare('SELECT number, identity_number, name FROM citizens ORDER BY name COLLATE NOCASE').all(),
        env.DB.prepare('SELECT citizen_number, permission FROM citizen_permissions').all(),
        loadGamePositions(env.DB)
    ]);
    const state = gameState(positions);
    const manual = new Map();
    for (const g of grantRows.results) {
        if (!KNOWN.has(g.permission)) continue;
        if (!manual.has(g.citizen_number)) manual.set(g.citizen_number, []);
        manual.get(g.citizen_number).push(g.permission);
    }
    return {
        status: 200,
        body: {
            catalog: PERMISSIONS.map(p => ({ ...p, controlledByGame: !!(p.game && state[p.game]?.restricted) })),
            positions: positions.map(p => ({ id: p.id, name: p.name ?? null, permissions: p.permissions ?? [], holders: p.holders ?? [] })),
            citizens: citizens.results.map(c => {
                const own = manual.get(c.number) ?? [];
                return {
                    number: c.number, identityNumber: c.identity_number, name: c.name, manual: own,
                    permissions: effectivePermissions(own, c.identity_number, state),
                    positions: positions.filter(p => c.identity_number != null && (p.holders ?? []).includes(c.identity_number)).map(p => p.name ?? p.id)
                };
            })
        }
    };
}

async function put(env, viewer, number, body) {
    if (!can(viewer, 'portal.permissions')) return fail(viewer ? 403 : 401, viewer ? 'forbidden' : 'unauthorized');
    const target = await env.DB.prepare('SELECT number, name, identity_number FROM citizens WHERE number = ?1').bind(number).first();
    if (!target) return fail(404, 'not_found');
    if (!Array.isArray(body?.permissions) || body.permissions.some(k => !KNOWN.has(k))) return fail(400, 'invalid_field', { field: 'permissions' });
    const next = [...new Set(body.permissions)];
    const before = await loadManualPermissions(env.DB, number);

    // Permissions the game controls are changed in the game (positions), not here.
    const state = gameState(await loadGamePositions(env.DB));
    const changed = PERMISSIONS.filter(p => p.game && state[p.game]?.restricted && before.includes(p.key) !== next.includes(p.key)).map(p => p.key);
    if (changed.length) return fail(409, 'controlled_by_game', { keys: changed });

    // Somebody must always be able to hand out permissions, or they could never be changed again.
    if (!next.includes('portal.permissions')) {
        const others = await env.DB.prepare("SELECT COUNT(*) AS n FROM citizen_permissions WHERE permission = 'portal.permissions' AND citizen_number != ?1").bind(number).first();
        if ((others?.n ?? 0) === 0) return fail(409, 'last_permission_manager');
    }

    await env.DB.batch([
        env.DB.prepare('DELETE FROM citizen_permissions WHERE citizen_number = ?1').bind(number),
        ...next.map(k => env.DB.prepare('INSERT INTO citizen_permissions (citizen_number, permission, granted_by) VALUES (?1, ?2, ?3)').bind(number, k, viewer.number)),
        env.DB.prepare(`INSERT INTO audit_log (actor, entity, entity_id, action, diff) VALUES (?1, 'permissions', ?2, 'update', ?3)`)
            .bind(viewer.number, number, JSON.stringify({ before, after: next }))
    ]);
    return { status: 200, body: { number, manual: next, permissions: effectivePermissions(next, target.identity_number, state) } };
}

/** Returns { status, body } for a permissions route, or null. */
export async function handlePermissions(env, viewer, method, url, body) {
    if (method === 'GET' && url.pathname === '/api/admin/permissions') return list(env, viewer);
    const m = method === 'PUT' ? /^\/api\/admin\/permissions\/(\d+)$/.exec(url.pathname) : null;
    if (m) return put(env, viewer, Number(m[1]), body);
    return null;
}
