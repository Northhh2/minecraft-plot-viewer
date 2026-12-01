import { SCHEMA_VERSION, buildSnapshot } from './snapshot.js';
import { authenticate, login, logout, syncPins } from './auth.js';
import { handleEdit } from './edit.js';
import { handleMetro, readMetro } from './metro.js';
import { handlePermissions } from './permissions.js';
import { handleCommands, commandsOutbox, commandsSent, commandResults } from './commands.js';
import { bumpLandRev } from './delta.js';
import { syncGuard, syncLand, syncLandDeltaOut, syncLandDeltaIn, syncLandResult, syncCity, syncMetro, syncCompanyQueue, syncNetwork, readNetwork, syncExport, syncMetroExport, readCity, readMyAllowance, readLicenses, readMyDocuments } from './sync.js';

// The front end lives on another origin and authenticates with a bearer token (no cookies),
// so a wildcard origin is fine: browsers never attach credentials automatically.
const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

const json = (body, status = 200, extra = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra }
    });

const reply = ({ status, body }) => json(body, status, { 'Cache-Control': 'no-store' });

async function readBody(request) {
    try { return await request.json(); } catch { return null; }
}

export default {
    async fetch(request, env) {
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

        const { pathname } = new URL(request.url);
        const route = `${request.method} ${pathname}`;
        try {
            switch (route) {
                case 'GET /api/health':
                    return json({ ok: true, schemaVersion: SCHEMA_VERSION });

                case 'GET /api/snapshot': {
                    const viewer = await authenticate(env, request);
                    return json(await buildSnapshot(env.DB, viewer), 200, {
                        // Anonymous snapshots are shareable; per-user ones must never be cached.
                        'Cache-Control': viewer ? 'private, no-store' : 'public, max-age=30',
                        'Vary': 'Authorization'
                    });
                }

                case 'GET /api/metro':
                    return json(await readMetro(env.DB), 200, { 'Cache-Control': 'public, max-age=30' });

                case 'GET /api/network':
                    return json(await readNetwork(env.DB), 200, { 'Cache-Control': 'public, max-age=30' });

                case 'POST /api/login':
                    return reply(await login(env, request, await readBody(request)));

                case 'GET /api/me': {
                    const viewer = await authenticate(env, request);
                    if (!viewer) return json({ error: 'unauthorized' }, 401, { 'Cache-Control': 'no-store' });
                    const { raw, ...user } = viewer;
                    return json({ user }, 200, { 'Cache-Control': 'no-store' });
                }

                case 'POST /api/logout':
                    await logout(env, request);
                    return json({ ok: true }, 200, { 'Cache-Control': 'no-store' });

                case 'POST /api/sync/pins':
                    return reply(await syncPins(env, request, await readBody(request)));

                case 'POST /api/sync/land':
                    return reply(await syncLand(env, request, await readBody(request)));

                case 'GET /api/sync/land-delta':
                    return reply(await syncLandDeltaOut(env, request));

                case 'POST /api/sync/land-delta':
                    return reply(await syncLandDeltaIn(env, request, await readBody(request)));

                case 'POST /api/sync/land-result':
                    return reply(await syncLandResult(env, request, await readBody(request)));

                case 'POST /api/sync/city':
                    return reply(await syncCity(env, request, await readBody(request)));

                case 'POST /api/sync/metro':
                    return reply(await syncMetro(env, request, await readBody(request)));

                case 'GET /api/sync/commands':
                    return reply(await syncGuard(env, request) ?? await commandsOutbox(env.DB));

                case 'POST /api/sync/commands-sent':
                    return reply(await syncGuard(env, request) ?? await commandsSent(env.DB, await readBody(request)));

                case 'POST /api/sync/command-results':
                    return reply(await syncGuard(env, request) ?? await commandResults(env.DB, await readBody(request)));

                case 'POST /api/sync/company-queue':
                    return reply(await syncCompanyQueue(env, request, await readBody(request)));

                case 'POST /api/sync/network':
                    return reply(await syncNetwork(env, request, await readBody(request)));

                case 'GET /api/sync/export':
                    return reply(await syncExport(env, request));

                case 'GET /api/sync/metro-export':
                    return reply(await syncMetroExport(env, request));

                case 'GET /api/me/allowance': {
                    const viewer = await authenticate(env, request);
                    if (!viewer) return json({ error: 'unauthorized' }, 401, { 'Cache-Control': 'no-store' });
                    return json(await readMyAllowance(env.DB, viewer), 200, { 'Cache-Control': 'private, no-store' });
                }

                case 'GET /api/me/licenses': {
                    const viewer = await authenticate(env, request);
                    if (!viewer) return json({ error: 'unauthorized' }, 401, { 'Cache-Control': 'no-store' });
                    return json(await readLicenses(env.DB, viewer), 200, { 'Cache-Control': 'private, no-store' });
                }

                case 'GET /api/me/documents': {
                    const viewer = await authenticate(env, request);
                    if (!viewer) return json({ error: 'unauthorized' }, 401, { 'Cache-Control': 'no-store' });
                    return json(await readMyDocuments(env.DB, viewer), 200, { 'Cache-Control': 'private, no-store' });
                }

                case 'GET /api/city':
                    return json(await readCity(env.DB), 200, { 'Cache-Control': 'public, max-age=30' });

                default: {
                    if (!pathname.startsWith('/api/') || request.method === 'GET' && pathname !== '/api/audit' && pathname !== '/api/admin/company-mapping' && pathname !== '/api/admin/permissions' && pathname !== '/api/commands' && pathname !== '/api/announcements') {
                        return json({ error: 'not_found' }, 404);
                    }
                    const viewer = await authenticate(env, request);
                    const body = request.method === 'GET' || request.method === 'DELETE' ? null : await readBody(request);
                    const url = new URL(request.url);
                    const result = await handlePermissions(env, viewer, request.method, url, body)
                        ?? await handleCommands(env, viewer, request.method, url, body)
                        ?? await handleEdit(env, viewer, request.method, url, body)
                        ?? await handleMetro(env, viewer, request.method, url, body);
                    if (!result) return json({ error: 'not_found' }, 404);
                    // Any successful edit may have changed land data: the next sync pass has to look for it.
                    if (request.method !== 'GET' && result.status < 300 && !url.pathname.startsWith('/api/commands') && !url.pathname.startsWith('/api/admin/permissions')) await bumpLandRev(env.DB);
                    if (result.raw !== undefined) {
                        return new Response(result.raw, {
                            status: result.status,
                            headers: { 'Content-Type': result.contentType, 'Content-Disposition': `attachment; filename="${result.filename}"`, 'Cache-Control': 'no-store', ...CORS }
                        });
                    }
                    return reply(result);
                }
            }
        } catch (err) {
            console.error(err);
            return json({ error: 'internal_error' }, 500);
        }
    }
};
