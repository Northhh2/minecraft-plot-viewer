// PAL (citizen) and CIVIC (official) functions inside the Ratusz modal. Nothing here decides anything: every action is
// a command queued through POST /api/commands; the game executes it with the same checks as its apps and the answer
// shows up in the command list (the city snapshot follows with the game's next export).
import { API_BASE } from './config.js';
import { state } from './state.js';
import { authHeaders, getToken } from './auth.js';

export const LEGAL_FORMS = { SOLE_PROPRIETORSHIP: 'Działalność jednoosobowa', PARTNERSHIP: 'Spółka osobowa', FOUNDATION: 'Fundacja', RELIGIOUS_INSTITUTION: 'Instytucja religijna', PUBLIC_INSTITUTION: 'Instytucja publiczna', OTHER: 'Inne' };
const STATUS = { queued: ['Oczekuje na grę', '#fbbf24'], sent: ['Wysłane do gry', '#38bdf8'], done: ['Wykonane', '#34d399'], rejected: ['Odrzucone przez grę', '#f87171'], expired: ['Brak odpowiedzi gry', '#94a3b8'] };
const ERRORS = {
    no_game_identity: 'Twoje konto nie jest jeszcze powiązane z tożsamością z gry.',
    already_queued: 'To polecenie już czeka na wykonanie.',
    too_many_open_commands: 'Masz zbyt wiele poleceń oczekujących na grę.',
    forbidden: 'Brak uprawnień do tej czynności.',
    invalid_field: 'Nieprawidłowe dane.'
};

export const hasPerm = key => !!state.currentUser?.permissions?.includes(key);
const OFFICIAL = ['civic.citizenship', 'civic.company_queue', 'civic.companies', 'civic.council', 'civic.announcements'];
export const isOfficial = () => OFFICIAL.some(hasPerm);
export const myIdentity = () => Number(state.currentUser?.identifier ?? NaN);

function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
}
const BTN = 'text-xs py-1 px-2 rounded-md border border-gray-600 bg-gray-700 hover:bg-gray-600 text-white';
const BTN_OK = 'text-xs py-1 px-2 rounded-md bg-green-700 hover:bg-green-600 text-white';
const BTN_BAD = 'text-xs py-1 px-2 rounded-md border border-red-700 text-red-300 bg-gray-700 hover:bg-red-900';
const INPUT = 'bg-gray-700 border border-gray-600 rounded-md py-1 px-2 text-sm text-white';
const section = (title, ...kids) => el('div', { class: 'mb-6' }, el('h3', { class: 'text-lg font-semibold mb-2' }, title), kids);
const empty = text => el('p', { class: 'text-gray-400 text-sm py-1' }, text);

async function api(method, path, body) {
    const res = await fetch(`${API_BASE}${path}`, { method, headers: { 'Content-Type': 'application/json', ...authHeaders(getToken()) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? 'error'), { data });
    return data;
}

let refresh = () => {};
const flash = el('p', { class: 'text-sm mb-3 hidden' });
function say(text, ok = true) {
    flash.textContent = text;
    flash.className = `text-sm mb-3 ${ok ? 'text-green-300' : 'text-red-300'}`;
}

/** Queues a command and refreshes the command list. */
async function send(kind, payload, done = 'Polecenie wysłane. Gra wykona je w ciągu około minuty.') {
    try { await api('POST', '/api/commands', { kind, payload }); say(done); refresh(); }
    catch (err) { say(ERRORS[err.data?.error] ?? `Nie udało się: ${err.data?.error ?? err.message}`, false); }
}

/** Small form dialog: fields [{ name, label, type: 'text'|'select', options?, value? }] -> object, or null when cancelled. */
function ask(title, fields) {
    return new Promise(resolve => {
        const inputs = fields.map(f => f.type === 'select'
            ? el('select', { class: INPUT + ' w-full' }, f.options.map(([v, l]) => el('option', { value: v }, l)))
            : el('input', { class: INPUT + ' w-full', type: 'text', maxlength: String(f.max ?? 120), value: f.value ?? '' }));
        const close = v => { overlay.remove(); resolve(v); };
        const form = el('form', { class: 'space-y-3' }, el('h3', { class: 'text-lg font-bold' }, title),
            fields.map((f, i) => el('label', { class: 'block text-sm text-gray-300' }, f.label, inputs[i])),
            el('div', { class: 'flex justify-end gap-2 pt-2' }, el('button', { type: 'button', class: BTN, onclick: () => close(null) }, 'Anuluj'), el('button', { type: 'submit', class: BTN_OK }, 'Wyślij')));
        form.addEventListener('submit', e => { e.preventDefault(); close(Object.fromEntries(fields.map((f, i) => [f.name, inputs[i].value.trim()]))); });
        const overlay = el('div', { class: 'fixed inset-0 bg-gray-900 bg-opacity-80 flex items-center justify-center z-[60] p-4' },
            el('div', { class: 'bg-gray-800 p-5 rounded-lg shadow-2xl border border-gray-600 w-full max-w-sm' }, form));
        document.body.append(overlay);
    });
}

const confirmAsk = text => ask(text, []).then(v => v !== null);

// ─── command list ────────────────────────────────────────────────────────────────

function describe(c) {
    const p = c.payload;
    switch (c.kind) {
        case 'citizenship.decide': return `${p.approve ? 'Zatwierdzenie' : 'Odrzucenie'} wniosku obywatela #${p.identityNumber}`;
        case 'company.decide': return `${p.approve ? 'Rejestracja' : 'Odrzucenie'} wniosku firmy #${p.queueId}`;
        case 'company.found': return `Rejestracja firmy „${p.name}” (${LEGAL_FORMS[p.legalForm] ?? p.legalForm})`;
        case 'company.update': return `Firma #${p.number}: forma → ${LEGAL_FORMS[p.legalForm] ?? p.legalForm}`;
        case 'company.delete': return `Usunięcie firmy #${p.number}`;
        case 'company.member': return `Firma #${p.number}: ${{ owner: 'właściciel', employee: 'pracownik', remove: 'usunięcie członka' }[p.role]} — obywatel #${p.identityNumber}`;
        case 'council.role': return `Rada: obywatel #${p.identityNumber} → ${{ chairman: 'przewodniczący', radny: 'radny', none: 'bez roli' }[p.role]}`;
        case 'psa.create': return `Nowe ogłoszenie: „${p.title}”`;
        case 'psa.update': return `Zmiana ogłoszenia #${p.id}: „${p.title}”`;
        case 'psa.delete': return `Usunięcie ogłoszenia #${p.id}`;
        default: return c.label;
    }
}

function commandList(box) {
    const draw = async () => {
        try {
            const { commands } = await api('GET', '/api/commands');
            box.replaceChildren(commands.length === 0 ? empty('Brak poleceń.') : el('div', { class: 'space-y-1' }, commands.map(c => {
                const [label, color] = STATUS[c.status] ?? [c.status, '#9ca3af'];
                return el('div', { class: 'bg-gray-700 rounded-md px-3 py-2 text-sm' },
                    el('div', { class: 'flex items-center gap-2' }, el('span', { class: 'status-dot', tabindex: '0', title: label, 'data-label': label, style: `--dot:${color}` }), el('span', {}, describe(c))),
                    el('div', { class: 'text-xs text-gray-400 ml-5' }, `${c.createdAt} UTC${c.actor ? ` · ${c.actor}` : ''}${c.message ? ` · ${c.message}` : ''}`));
            })));
        } catch { box.replaceChildren(empty('Nie udało się pobrać poleceń.')); }
    };
    draw();
    return draw;
}

function commandsSection() {
    const box = el('div');
    const draw = commandList(box);
    refresh = () => setTimeout(draw, 300);
    return section('Polecenia do gry', el('div', { class: 'flex justify-end mb-1' }, el('button', { class: BTN, onclick: draw }, 'Odśwież')), box);
}

// ─── PAL: my affairs ─────────────────────────────────────────────────────────────

const CITIZEN_STATUS = ['brak', 'wniosek złożony', 'obywatel', 'wniosek odrzucony'];

export function renderMine(doc) {
    if (!state.currentUser) return empty('Zaloguj się, aby załatwiać sprawy (odpowiednik aplikacji PAL).');
    const me = (doc.citizens ?? []).find(c => c.identityNumber === myIdentity());
    const myCompanies = (doc.companies ?? []).filter(c => (c.members ?? []).some(m => m.identityNumber === myIdentity()));
    const status = me?.status ?? 0;
    const names = Object.entries(LEGAL_FORMS);

    const citizenship = section('Obywatelstwo',
        el('p', { class: 'text-sm mb-2' }, `Status: `, el('b', {}, CITIZEN_STATUS[status] ?? status)),
        status === 0 || status === 3 ? el('button', { class: BTN_OK, onclick: () => send('citizenship.apply', {}) }, status === 3 ? 'Złóż wniosek ponownie' : 'Złóż wniosek o obywatelstwo') : null);

    const companies = section('Moje firmy',
        myCompanies.length ? el('ul', { class: 'text-sm mb-2 list-disc ml-5' }, myCompanies.map(c => el('li', {}, `${c.name} — ${LEGAL_FORMS[c.legalForm] ?? c.legalForm ?? '—'}`))) : empty('Nie należysz do żadnej firmy.'),
        el('button', { class: BTN_OK, onclick: async () => {
            const v = await ask('Załóż firmę', [{ name: 'name', label: 'Nazwa (max 48 znaków)', type: 'text', max: 48 }, { name: 'legalForm', label: 'Forma prawna', type: 'select', options: names }]);
            if (v?.name) send('company.found', v, 'Wniosek wysłany. Urzędnik rozpatrzy go w grze.');
        } }, 'Załóż firmę'));
    return [flash, citizenship, companies, commandsSection()];
}

// ─── CIVIC: official ─────────────────────────────────────────────────────────────

export function renderCivic(doc) {
    const parts = [flash];
    const citizens = doc.citizens ?? [];
    const nameOf = id => citizens.find(c => c.identityNumber === id)?.name ?? `#${id}`;

    if (hasPerm('civic.citizenship')) {
        const pending = citizens.filter(c => c.status === 1);
        parts.push(section(`Wnioski o obywatelstwo (${pending.length})`, pending.length === 0 ? empty('Brak oczekujących wniosków.') :
            pending.map(c => el('div', { class: 'flex items-center justify-between bg-gray-700 rounded-md px-3 py-2 mb-1 text-sm' }, `${c.name} (#${c.identityNumber})`,
                el('span', { class: 'flex gap-2' },
                    el('button', { class: BTN_OK, onclick: () => send('citizenship.decide', { identityNumber: c.identityNumber, approve: true }) }, 'Zatwierdź'),
                    el('button', { class: BTN_BAD, onclick: async () => { const v = await ask(`Odrzuć wniosek: ${c.name}`, [{ name: 'reason', label: 'Powód (opcjonalnie)', type: 'text' }]); if (v) send('citizenship.decide', { identityNumber: c.identityNumber, approve: false, reason: v.reason || undefined }); } }, 'Odrzuć'))))));
    }

    if (hasPerm('civic.company_queue')) {
        const queue = doc.companyQueue;
        parts.push(section(`Wnioski o rejestrację firm${Array.isArray(queue) ? ` (${queue.length})` : ''}`,
            !Array.isArray(queue) ? empty('Gra jeszcze nie eksportuje kolejki firm — po jej dodaniu do eksportu miasta pojawi się tutaj.') :
                queue.length === 0 ? empty('Brak oczekujących wniosków.') :
                    queue.map(q => el('div', { class: 'flex items-center justify-between bg-gray-700 rounded-md px-3 py-2 mb-1 text-sm' }, `${q.name} — ${LEGAL_FORMS[q.legalForm] ?? q.legalForm ?? '—'} (wnioskodawca: ${nameOf(q.applicant)})`,
                        el('span', { class: 'flex gap-2' },
                            el('button', { class: BTN_OK, onclick: () => send('company.decide', { queueId: q.id, approve: true }) }, 'Zarejestruj'),
                            el('button', { class: BTN_BAD, onclick: () => send('company.decide', { queueId: q.id, approve: false }) }, 'Odrzuć'))))));
    }

    if (hasPerm('civic.companies')) {
        const names = Object.entries(LEGAL_FORMS);
        parts.push(section('Rejestr firm', (doc.companies ?? []).filter(c => c.legalForm !== 'CITY_TREASURY').map(c => el('div', { class: 'bg-gray-700 rounded-md px-3 py-2 mb-1 text-sm' },
            el('div', { class: 'font-semibold' }, `#${c.number} ${c.name}`, el('span', { class: 'font-normal text-gray-400' }, ` — ${LEGAL_FORMS[c.legalForm] ?? c.legalForm ?? '—'}`)),
            el('div', { class: 'text-xs text-gray-400' }, (c.members ?? []).map(m => `${nameOf(m.identityNumber)}${m.role ? ` (${m.role})` : ''}`).join(', ') || 'Brak członków'),
            el('div', { class: 'flex flex-wrap gap-2 mt-2' },
                el('button', { class: BTN, onclick: async () => { const v = await ask(`Forma prawna: ${c.name}`, [{ name: 'legalForm', label: 'Forma prawna', type: 'select', options: names }]); if (v) send('company.update', { number: c.number, legalForm: v.legalForm }); } }, 'Zmień formę'),
                el('button', { class: BTN, onclick: async () => {
                    const v = await ask(`Członek firmy ${c.name}`, [{ name: 'identityNumber', label: 'Numer obywatela', type: 'text', max: 9 }, { name: 'role', label: 'Rola', type: 'select', options: [['owner', 'Właściciel'], ['employee', 'Pracownik'], ['remove', 'Usuń z firmy']] }]);
                    const n = Number(v?.identityNumber); if (v && Number.isInteger(n) && n > 0) send('company.member', { number: c.number, identityNumber: n, role: v.role }); else if (v) say('Podaj numer obywatela (liczba).', false);
                } }, 'Członkowie'),
                el('button', { class: BTN_BAD, onclick: async () => { if (await confirmAsk(`Usunąć firmę ${c.name}?`)) send('company.delete', { number: c.number }); } }, 'Usuń'))))));
    }

    if (hasPerm('civic.council')) {
        const roles = [['none', 'Bez roli'], ['radny', 'Radny'], ['chairman', 'Przewodniczący']];
        const ROLE = ['—', 'Radny', 'Przewodniczący'];
        parts.push(section('Role w Radzie', citizens.filter(c => c.status === 2).map(c => el('div', { class: 'flex items-center justify-between bg-gray-700 rounded-md px-3 py-1 mb-1 text-sm' },
            `${c.name} — ${ROLE[c.councilRole] ?? '—'}`,
            el('button', { class: BTN, onclick: async () => { const v = await ask(`Rola w Radzie: ${c.name}`, [{ name: 'role', label: 'Rola', type: 'select', options: roles }]); if (v) send('council.role', { identityNumber: c.identityNumber, role: v.role }); } }, 'Zmień')))));
    }

    if (hasPerm('civic.announcements')) parts.push(announcementsSection());

    parts.push(commandsSection());
    return parts;
}

// ─── CIVIC: public announcements (PSA) ───────────────────────────────────────────

const psaFields = (a = {}) => [
    { name: 'title', label: 'Tytuł (max 100)', type: 'text', max: 100, value: a.title ?? '' },
    { name: 'body', label: 'Treść (max 500)', type: 'text', max: 500, value: a.body ?? '' },
    { name: 'tags', label: 'Tagi, po przecinku (puste = wszyscy)', type: 'text', max: 200, value: (a.tags ?? []).join(', ') },
    { name: 'targets', label: 'Numery obywateli, po przecinku (puste = wszyscy)', type: 'text', max: 300, value: (a.targetIdentityNumbers ?? []).join(', ') },
    { name: 'days', label: 'Ważne przez (dni; puste = bez końca)', type: 'text', max: 5, value: a.expiresAfterDays ?? '' }
];

/** Form values -> command payload, or null (and a message) when something is not valid. */
function psaPayload(v) {
    const targets = v.targets.split(',').map(s => s.trim()).filter(Boolean).map(Number);
    if (targets.some(n => !Number.isInteger(n) || n < 1)) { say('Numery obywateli muszą być liczbami całkowitymi.', false); return null; }
    if (v.days !== '' && !/^\d{1,4}$/.test(v.days)) { say('Czas ważności to liczba dni.', false); return null; }
    return { title: v.title, body: v.body, tags: v.tags.split(',').map(s => s.trim()).filter(Boolean), targetIdentityNumbers: targets, expiresAfterDays: v.days === '' ? null : Number(v.days) };
}

function announcementsSection() {
    const box = el('div');
    const draw = async () => {
        try {
            const { announcements, exported, day } = await api('GET', '/api/announcements');
            box.replaceChildren(!exported ? empty('Gra jeszcze nie eksportuje ogłoszeń — pojawią się po następnym eksporcie miasta.') :
                announcements.length === 0 ? empty('Brak ogłoszeń.') : announcements.map(a => el('div', { class: 'bg-gray-700 rounded-md px-3 py-2 mb-1 text-sm' },
                    el('div', { class: 'font-semibold' }, a.title, a.active ? null : el('span', { class: 'font-normal text-gray-400' }, ' — wygasłe')),
                    el('div', { class: 'whitespace-pre-line mt-1' }, a.body),
                    el('div', { class: 'text-xs text-gray-400 mt-1' }, `#${a.id} · dodał(a): ${a.createdBy} · dzień ${a.createdDay + 1} · tagi: ${a.tags.join(', ') || 'wszyscy'} · adresaci: ${a.targetIdentityNumbers.join(', ') || 'wszyscy'} · ważne: ${a.expiresAfterDays === null ? 'bez końca' : `${a.expiresAfterDays} dni${typeof day === 'number' ? ` (jeszcze ${Math.max(0, a.createdDay + a.expiresAfterDays - day)})` : ''}`}`),
                    el('div', { class: 'flex gap-2 mt-2' },
                        el('button', { class: BTN, onclick: async () => { const v = await ask(`Edytuj ogłoszenie #${a.id}`, psaFields(a)); const p = v && psaPayload(v); if (p) send('psa.update', { id: a.id, ...p }); } }, 'Edytuj'),
                        el('button', { class: BTN_BAD, onclick: async () => { if (await confirmAsk(`Usunąć ogłoszenie „${a.title}”?`)) send('psa.delete', { id: a.id }); } }, 'Usuń')))));
        } catch { box.replaceChildren(empty('Nie udało się pobrać ogłoszeń.')); }
    };
    draw();
    return section('Ogłoszenia (PSA)',
        el('div', { class: 'flex justify-end gap-2 mb-1' },
            el('button', { class: BTN, onclick: draw }, 'Odśwież'),
            el('button', { class: BTN_OK, onclick: async () => { const v = await ask('Nowe ogłoszenie', psaFields()); const p = v && psaPayload(v); if (p) send('psa.create', p, 'Ogłoszenie wysłane do gry. Pojawi się tu po następnym eksporcie miasta.'); } }, 'Nowe ogłoszenie')),
        box);
}
