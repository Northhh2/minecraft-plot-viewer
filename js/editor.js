import { state } from './state.js';
import { API_BASE } from './config.js';
import { authHeaders, getToken } from './auth.js';
import { pickRect, pickPlot, editRect, setViewBox } from './map.js';
import { openNewModal } from './ui.js';

// Editing UI for staff (clerk/admin), API mode only. Forms are built with DOM APIs (never innerHTML
// with data), and every write goes through the Worker, which re-validates and audits it.

let appData;

// Access follows the player's permissions, which mirror the functions of the game's apps (see api/src/permissions.js).
const can = key => !!API_BASE && !!state.currentUser?.permissions?.includes(key);
const EDIT_PERMISSIONS = ['plot.plots', 'plot.owner', 'plot.streets', 'plot.units', 'plot.lottery', 'plot.merges', 'plot.settings', 'metro.edit', 'portal.permissions'];
export const isEditor = () => EDIT_PERMISSIONS.some(can);
export const hasPermission = can;

const FIELD_LABELS = {
    name: 'Nazwa', zoningTypeId: 'Typ', districtId: 'Dzielnica', streetId: 'Ulica', buildingNumber: 'Numer budynku',
    x1: 'X1', z1: 'Z1', x2: 'X2', z2: 'Z2', version: 'Wersja', 'newOwner.number': 'Nowy właściciel',
    transactionDay: 'Dzień transakcji', transactionType: 'Typ transakcji', transactionValue: 'Wartość', checkNumber: 'Numer czeku'
};

// ─── small DOM helper ────────────────────────────────────────────────────────────

function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (v !== false && v !== null && v !== undefined) el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
}

const INPUT_CLASS = 'mt-1 block w-full bg-gray-700 border border-gray-600 rounded-md py-2 px-3 text-white focus:outline-none focus:ring-2 focus:ring-purple-500';
const BTN_PRIMARY = 'bg-purple-600 hover:bg-purple-700 text-white font-bold py-2 px-4 rounded-lg transition-colors disabled:opacity-50';
const BTN_SECONDARY = 'bg-gray-700 hover:bg-gray-600 text-white py-2 px-4 rounded-lg border border-gray-600 transition-colors';

// ─── API ─────────────────────────────────────────────────────────────────────────

async function request(method, path, body) {
    let res;
    try {
        res = await fetch(`${API_BASE}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', ...authHeaders(getToken()) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    } catch {
        throw Object.assign(new Error('network'), { data: { error: 'network' } });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? 'error'), { status: res.status, data });
    return data;
}

function describeError(err) {
    const d = err.data ?? {};
    switch (d.error) {
        case 'version_conflict': return 'Ktoś inny zmienił ten element w międzyczasie. Odśwież stronę i spróbuj ponownie.';
        case 'overlap': return `Nachodzi na inne działki: ${d.with.join(', ')}.${can('plot.destructive') ? ' Możesz zaznaczyć „Ignoruj kolizje”.' : ''}`;
        case 'plot_planned': return 'Ta działka czeka na decyzję Rady. Do tego czasu można ją tylko edytować lub usunąć.';
        case 'name_taken': return 'Ta nazwa jest już zajęta.';
        case 'invalid_field': return `Niepoprawna wartość pola: ${FIELD_LABELS[d.field] ?? d.field}. Teksty nie mogą zawierać znaków < > & " ' \``;
        case 'unknown_reference': return `Wybrana wartość nie istnieje: ${FIELD_LABELS[d.field] ?? d.field}.`;
        case 'in_use': return 'Nie można usunąć — element jest nadal używany (działki, historia lub lokale).';
        case 'invalid_line': return `Niepoprawne dane linii: ${(d.errors ?? []).join(' ')}`;
        case 'client': return d.message;
        case 'already_merged': return 'Jedna z tych działek jest już połączona (jako dołączana albo główna dla innych) — nie można utworzyć łańcucha scaleń.';
        case 'payment_pending': return 'Ta działka ma już nieopłaconą transakcję. Najpierw rozlicz poprzednie zlecenie.';
        case 'owner_not_linked': return 'Ten obywatel nie ma jeszcze powiązanego numeru tożsamości z gry — zlecenie nie dotarłoby do gry.';
        case 'game_day_unknown': return 'Portal nie zna jeszcze bieżącego dnia w grze (brak danych miasta z synchronizacji).';
        case 'game_data_missing': return 'Portal nie ma jeszcze danych miasta z gry (synchronizacja).';
        case 'forbidden': return 'Brak uprawnień do tej operacji.';
        case 'unauthorized': return 'Sesja wygasła. Zaloguj się ponownie.';
        case 'too_many_attempts': return 'Zbyt wiele prób. Spróbuj później.';
        case 'network': return 'Brak połączenia z serwerem.';
        default: return 'Operacja nie powiodła się.';
    }
}

/** Reload so the whole UI (map, search, modals) reflects the saved data; optionally reopen a plot. */
function reload(plotName = null, hash = null) {
    if (hash) location.hash = hash;
    else if (plotName) location.hash = `plot=${encodeURIComponent(plotName)}`;
    else history.replaceState(null, '', location.pathname + location.search);
    location.reload();
}

export function openFromHash() {
    const metroHash = /^#metro-(line|station)=(\d+)$/.exec(location.hash);
    if (metroHash && appData?.metro) {
        const id = Number(metroHash[2]);
        const known = metroHash[1] === 'line' ? appData.metro.lines.some(l => l.id === id) : appData.metro.stations.some(x => x.id === id);
        if (known) openNewModal({ type: metroHash[1] === 'line' ? 'metroLine' : 'metroStation', data: id });
        return;
    }
    const m = /^#plot=(.+)$/.exec(location.hash);
    if (!m || !appData) return;
    let name;
    try { name = decodeURIComponent(m[1]); } catch { return; }
    const plot = appData.allPlots.find(p => p.name === name);
    if (plot) openNewModal({ type: 'plot', data: plot });
}

// ─── generic form dialog ─────────────────────────────────────────────────────────

/**
 * fields: [{ name, label, type: 'text'|'number'|'select'|'checkbox', options?, value?, required?, hint? }]
 * pick:   { fields: ['x1','z1','x2','z2'] } adds a "select on map" button filling those number fields.
 * onSubmit(values) must throw on failure; its message is shown in the dialog.
 */
let dialogOverlay = null;

/** Hides the dialog and the info modal so the map is usable; returns a function that brings them back. */
function enterMap(...bannerKids) {
    const overlay = dialogOverlay;
    const modal = document.getElementById('modal');
    overlay?.classList.add('hidden');
    modal?.classList.add('pick-hide');
    const banner = h('div', { class: 'fixed top-4 left-1/2 -translate-x-1/2 z-50 bg-purple-700 text-white px-4 py-2 rounded-2xl shadow-lg text-sm flex flex-wrap items-center justify-center gap-2 max-w-[94vw]' }, ...bannerKids);
    document.body.append(banner);
    return () => { banner.remove(); overlay?.classList.remove('hidden'); modal?.classList.remove('pick-hide'); };
}

const bannerButton = (text, onclick) => h('button', { type: 'button', class: 'px-3 py-1 rounded-full bg-white bg-opacity-20 hover:bg-opacity-30 font-semibold', onclick }, text);

function openDialog({ title, fields, submitLabel = 'Zapisz', pick = null, preview = null, onSubmit }) {
    const inputs = {};
    const customs = {};
    const error = h('p', { class: 'hidden text-red-400 text-sm mt-3' });
    const previewEl = h('p', { class: 'text-xs text-gray-400 mt-2' });

    const rows = fields.map(f => {
        let input;
        if (f.type === 'custom') {
            const widget = f.build();
            customs[f.name] = widget;
            return h('div', { class: 'block text-sm font-medium text-gray-300' }, f.label, widget.el);
        }
        if (f.type === 'select') {
            input = h('select', { class: INPUT_CLASS, name: f.name },
                f.options.map(o => h('option', { value: o.value, selected: String(o.value) === String(f.value ?? '') }, o.label)));
        } else if (f.type === 'checkbox') {
            input = h('input', { type: 'checkbox', name: f.name, checked: !!f.value, class: 'mr-2 h-4 w-4' });
        } else {
            input = h('input', { type: f.type, name: f.name, value: f.value ?? '', required: !!f.required, class: INPUT_CLASS, step: f.type === 'number' ? '1' : undefined });
        }
        inputs[f.name] = input;
        input.addEventListener('input', refreshPreview);
        if (f.type === 'checkbox') {
            return h('label', { class: 'flex items-center text-sm text-gray-300' }, input, f.label);
        }
        return h('label', { class: 'block text-sm font-medium text-gray-300' }, f.label, input, f.hint ? h('span', { class: 'text-xs text-gray-500' }, f.hint) : '');
    });

    const read = () => {
        const out = {};
        for (const f of fields) {
            if (f.type === 'custom') { out[f.name] = customs[f.name].read(); continue; }
            const el = inputs[f.name];
            if (f.type === 'checkbox') out[f.name] = el.checked;
            else if (f.type === 'number') out[f.name] = el.value === '' ? null : Number(el.value);
            else if (f.type === 'select') out[f.name] = el.value === '' ? null : (f.numeric === false ? el.value : Number(el.value));
            else out[f.name] = el.value.trim() === '' ? null : el.value.trim();
        }
        return out;
    };
    const rowOf = {};
    fields.forEach((f, i) => { rowOf[f.name] = rows[i]; });
    function refreshPreview() {
        const v = read();
        previewEl.textContent = preview ? preview(v) : '';
        for (const f of fields) if (f.showIf) rowOf[f.name].classList.toggle('hidden', !f.showIf(v));
        if (typeof submitLabel === 'function') submit.textContent = submitLabel(v);
    }

    const submit = h('button', { type: 'submit', class: BTN_PRIMARY }, typeof submitLabel === 'function' ? '' : submitLabel);
    const cancel = h('button', { type: 'button', class: BTN_SECONDARY, onclick: () => overlay.remove() }, 'Anuluj');
    const pickBtn = pick ? h('button', {
        type: 'button', class: BTN_SECONDARY + ' mt-3 w-full',
        onclick: () => {
            const restore = enterMap(h('span', {}, 'Przeciągnij myszą po mapie, aby zaznaczyć obszar. Esc — anuluj.'));
            pickRect(result => {
                restore();
                if (!result) return;
                for (const n of pick.fields) inputs[n].value = result[n];
                refreshPreview();
            });
        }
    }, 'Zaznacz na mapie') : '';

    const resizeBtn = pick ? h('button', {
        type: 'button', class: BTN_SECONDARY + ' mt-2 w-full',
        onclick: () => {
            const raw = pick.fields.map(n => inputs[n].value);
            const vals = raw.map(Number);
            if (raw.some(v => v === '') || !vals.every(Number.isInteger)) {
                error.textContent = 'Najpierw wpisz współrzędne albo użyj „Zaznacz na mapie”.';
                error.classList.remove('hidden');
                return;
            }
            error.classList.add('hidden');
            const [x1, z1, x2, z2] = vals;
            const start = { x1: Math.min(x1, x2), z1: Math.min(z1, z2), x2: Math.max(x1, x2), z2: Math.max(z1, z2) };
            const info = h('span', { class: 'font-semibold' });
            const showInfo = r => { info.textContent = `(${r.x1}, ${r.z1}) → (${r.x2}, ${r.z2}) · ${r.x2 - r.x1 + 1}×${r.z2 - r.z1 + 1}`; };
            showInfo(start);
            const w = start.x2 - start.x1 + 1, hgt = start.z2 - start.z1 + 1, side = Math.max(w, hgt) * 2.4 + 30;
            setViewBox(start.x1 + w / 2 - side / 2, start.z1 + hgt / 2 - side / 2, side, side);
            const editor = editRect(start, showInfo);
            let restore = null;
            const end = apply => {
                const r = editor.get();
                editor.stop(); restore();
                if (!apply) return;
                [inputs[pick.fields[0]].value, inputs[pick.fields[1]].value, inputs[pick.fields[2]].value, inputs[pick.fields[3]].value] = [r.x1, r.z1, r.x2, r.z2];
                refreshPreview();
            };
            restore = enterMap(h('span', {}, 'Przeciągnij narożnik, aby zmienić rozmiar (ciało — przesunąć).'), info, bannerButton('Gotowe', () => end(true)), bannerButton('Anuluj', () => end(false)));
        }
    }, 'Zmień rozmiar na mapie') : '';

    const form = h('form', { class: 'space-y-3' }, rows, pickBtn, resizeBtn, previewEl, error,
        h('div', { class: 'flex justify-end gap-3 pt-2' }, cancel, submit));
    form.addEventListener('submit', async e => {
        e.preventDefault();
        submit.disabled = true;
        error.classList.add('hidden');
        try {
            await onSubmit(read());
        } catch (err) {
            error.textContent = describeError(err);
            error.classList.remove('hidden');
            submit.disabled = false;
        }
    });

    const overlay = h('div', { class: 'fixed inset-0 bg-gray-900 bg-opacity-80 flex items-center justify-center z-50 p-4' },
        h('div', { class: 'bg-gray-800 p-6 rounded-lg shadow-2xl border border-gray-600 w-full max-w-md max-h-full overflow-y-auto' },
            h('div', { class: 'flex justify-between items-center mb-4' },
                h('h2', { class: 'text-xl font-bold' }, title),
                h('button', { type: 'button', class: 'text-gray-400 hover:text-white text-2xl', onclick: () => overlay.remove() }, '×')),
            form));
    document.body.append(overlay);
    dialogOverlay = overlay;
    refreshPreview();
}

function showBanner(text) {
    const el = h('div', { class: 'fixed top-4 left-1/2 -translate-x-1/2 z-50 bg-purple-700 text-white px-4 py-2 rounded-lg shadow-lg text-sm' }, text);
    document.body.append(el);
    return el;
}

// ─── forms ───────────────────────────────────────────────────────────────────────

const areaPreview = v => {
    const ok = [v.x1, v.z1, v.x2, v.z2].every(Number.isInteger);
    if (!ok) return '';
    const sx = Math.abs(v.x2 - v.x1) + 1, sz = Math.abs(v.z2 - v.z1) + 1;
    return `Rozmiar: ${sx}×${sz} bloków, powierzchnia ${sx * sz}. Wartość zostanie przeliczona z typu działki.`;
};

const coordFields = r => ['x1', 'z1', 'x2', 'z2'].map(n => ({ name: n, label: n.toUpperCase(), type: 'number', required: true, value: r?.[n] }));

function firstStreetPerName() {
    const seen = new Map();
    for (const s of appData.streets) if (!seen.has(s.name)) seen.set(s.name, s.id);
    return [...seen].map(([name, id]) => ({ value: id, label: name }));
}

function openPlotForm(plot) {
    const none = { value: '', label: '— brak —' };
    openDialog({
        title: plot ? `Edytuj działkę: ${plot.name}` : 'Nowa działka',
        pick: { fields: ['x1', 'z1', 'x2', 'z2'] },
        preview: areaPreview,
        fields: [
            { name: 'name', label: 'Nazwa (max 32 znaki)', type: 'text', required: true, value: plot?.name },
            { name: 'zoningTypeId', label: 'Typ', type: 'select', value: plot?.zoningTypeId, options: [none, ...appData.zoningTypes.map(z => ({ value: z.id, label: z.name }))] },
            { name: 'districtId', label: 'Dzielnica', type: 'select', value: plot?.districtId, options: [none, ...appData.districts.map(d => ({ value: d.id, label: d.name }))] },
            { name: 'streetId', label: 'Ulica', type: 'select', value: plot?.streetId, options: [none, ...firstStreetPerName()] },
            { name: 'buildingNumber', label: 'Numer budynku', type: 'text', value: plot?.buildingNumber },
            ...coordFields(plot),
            ...(can('plot.destructive') ? [{ name: 'ignoreOverlap', label: 'Ignoruj kolizje z innymi działkami', type: 'checkbox' }] : [])
        ],
        onSubmit: async v => {
            const body = { ...v };
            if (!body.ignoreOverlap) delete body.ignoreOverlap;
            const res = plot
                ? await request('PATCH', `/api/plots/${plot.dbId}`, { ...body, version: plot.version })
                : await request('POST', '/api/plots', body);
            reload(res.plot.name);
        }
    });
}

/** A simple list overlay; `rows` are { text, onEdit } and `onAdd` (optional) adds a new entry. */
function openListDialog({ title, note, rows, addLabel, onAdd }) {
    const overlay = h('div', { class: 'fixed inset-0 bg-gray-900 bg-opacity-80 flex items-center justify-center z-50 p-4' },
        h('div', { class: 'bg-gray-800 p-6 rounded-lg shadow-2xl border border-gray-600 w-full max-w-xl max-h-full overflow-y-auto' },
            h('div', { class: 'flex justify-between items-center mb-3' }, h('h2', { class: 'text-xl font-bold' }, title),
                h('button', { type: 'button', class: 'text-gray-400 hover:text-white text-2xl', onclick: () => overlay.remove() }, '×')),
            note ? h('p', { class: 'text-sm text-gray-400 mb-3' }, note) : '',
            h('div', { class: 'space-y-1' }, rows.length ? rows.map(r => h('div', { class: 'flex items-center justify-between gap-2 bg-gray-700 rounded-md px-3 py-1.5 text-sm' },
                h('span', {}, r.text), h('button', { type: 'button', class: BTN_SECONDARY + ' !px-2 !py-0.5 text-xs', onclick: () => { overlay.remove(); r.onEdit(); } }, 'Edytuj')))
                : h('p', { class: 'text-sm text-gray-400' }, 'Brak wpisów.')),
            onAdd ? h('button', { type: 'button', class: BTN_PRIMARY + ' mt-3', onclick: () => { overlay.remove(); onAdd(); } }, addLabel) : ''));
    document.body.append(overlay);
}

function openZoningManager() {
    const list = appData.zoningTypes ?? [];
    openListDialog({
        title: 'Typy zagospodarowania',
        note: 'Zmiana ceny nie przelicza wartości istniejących działek; nowa cena obowiązuje przy kolejnej zmianie ich wymiarów lub typu. Usuwanie typów jest możliwe tylko w grze.',
        rows: list.map(z => ({ text: `${z.name} — ${z.pricePer100Blocks} / 100 bloków${z.countsForAllowance ? ' · liczy się do dodatku' : ''}`, onEdit: () => openZoningForm(z) })),
        addLabel: '+ Nowy typ', onAdd: () => openZoningForm(null)
    });
}

function openZoningForm(z) {
    openDialog({
        title: z ? `Typ zagospodarowania: ${z.name}` : 'Nowy typ zagospodarowania',
        fields: [
            { name: 'name', label: 'Nazwa (max 64 znaki)', type: 'text', required: true, value: z?.name ?? '' },
            { name: 'pricePer100Blocks', label: 'Cena za 100 bloków', type: 'number', required: true, value: z?.pricePer100Blocks ?? 0 },
            { name: 'countsForAllowance', label: 'Działki tego typu liczą się do dziennego dodatku', type: 'checkbox', value: !!z?.countsForAllowance }
        ],
        preview: () => 'Zmiany trafią do gry w ciągu minuty; jeśli typ zmieniono w tym czasie w grze, wygrywa gra.',
        onSubmit: async v => {
            if (z) await request('PATCH', `/api/zoning-types/${z.id}`, v); else await request('POST', '/api/zoning-types', v);
            reload();
        }
    });
}

function openLotteryManager() {
    const list = appData.lotteryHistory ?? [];
    openListDialog({
        title: 'Wpisy loterii działkowej',
        note: 'Losowanie i dopisywanie wpisów odbywa się w grze. Tutaj można poprawić kwotę i oznaczyć wpis jako opłacony.',
        rows: list.map(l => ({ text: `${l.plotName ?? '?'} — ${l.winner || 'brak zwycięzcy'} — ${l.amount === '' || l.amount == null ? 'brak kwoty' : l.amount}${l.paid ? ' · opłacona' : ' · nieopłacona'}`, onEdit: () => openLotteryForm(l) }))
    });
}

function openLotteryForm(l) {
    openDialog({
        title: `Loteria: ${l.plotName ?? ''}`,
        fields: [
            { name: 'amount', label: 'Kwota do zapłaty', type: 'number', required: true, value: parseInt(String(l.amount ?? '').replace(/[^\d-]/g, ''), 10) || 0 },
            { name: 'paid', label: 'Opłacona', type: 'checkbox', value: !!l.paid }
        ],
        preview: () => 'Oznaczenie jako opłacona nie wystawia ani nie sprawdza czeku — to ręczna decyzja urzędnika.',
        onSubmit: async v => { await request('PATCH', `/api/lottery/${l.id}`, { amount: v.amount, paid: v.paid }); reload(); }
    });
}

function openLocalForm(local) {
    const tenants = [{ value: '', label: 'Brak najemcy' },
        ...appData.allOwners.filter(isGameOwner).map(o => ({ value: `${o.ref.kind}:${o.ref.number}`, label: `${o.name} (${o.type})` }))];
    const cur = local.tenantRef ? `${local.tenantRef.kind}:${local.tenantRef.number}` : '';
    openDialog({
        title: `Edytuj lokal ${local.klatka ? local.klatka + '/' : ''}${local.localNum}`,
        fields: [
            { name: 'unitNumber', label: 'Numer lokalu', type: 'text', required: true, value: local.localNum },
            { name: 'stairwell', label: 'Klatka', type: 'text', value: local.klatka },
            { name: 'floor', label: 'Piętro', type: 'number', required: true, value: local.floor },
            { name: 'bedCount', label: 'Ilość łóżek', type: 'number', required: true, value: local.beds },
            { name: 'workplaceCount', label: 'Miejsca pracy', type: 'number', required: true, value: local.workplaces },
            { name: 'tenant', label: 'Najemca', type: 'select', numeric: false, value: cur, options: tenants }
        ],
        preview: () => 'Lokale rysuje się w grze (położenie i powierzchnia). Zmiany trafią do gry w ciągu minuty; jeśli lokal został w tym czasie zmieniony w grze, wygrywa gra.',
        onSubmit: async v => {
            let tenant = null;
            if (v.tenant) { const [kind, number] = v.tenant.split(':'); tenant = { kind, number: Number(number) }; }
            await request('PATCH', `/api/units/${local.dbId}`, { ...v, stairwell: v.stairwell ?? '', tenant });
            const plot = appData.allPlots.find(p => p.name === local.plotName);
            reload(plot ? plot.name : null);
        }
    });
}

function openTransferForm(plot) {
    const owners = [{ value: '', label: 'Skarb Miasta' },
        ...appData.allOwners.filter(isGameOwner).map(o => ({ value: `${o.ref.kind}:${o.ref.number}`, label: `${o.name} (${o.type})` }))];
    openDialog({
        title: `Przekaż własność: ${plot.name}`,
        submitLabel: v => (v.transactionType === 'Darowizna' ? 'Przekaż w darowiźnie' : 'Wyślij zlecenie płatności do gry'),
        fields: [
            { name: 'owner', label: 'Nowy właściciel', type: 'select', numeric: false, value: '', options: owners },
            { name: 'transactionType', label: 'Typ transakcji', type: 'select', numeric: false, value: 'Sprzedaż', options: [{ value: 'Sprzedaż', label: 'Sprzedaż' }, { value: 'Darowizna', label: 'Darowizna' }] },
            { name: 'transactionValue', label: 'Wartość transakcji (domyślnie wartość działki)', type: 'text', showIf: v => v.transactionType !== 'Darowizna' }
        ],
        preview: v => (v.transactionType === 'Darowizna' ? 'Darowizna: bez płatności, własność zmienia się od razu. Dzień transakcji to bieżący dzień w grze.' : 'Dzień transakcji to bieżący dzień w grze.'),
        onSubmit: async v => {
            let newOwner = null;
            if (v.owner) { const [kind, number] = v.owner.split(':'); newOwner = { kind, number: Number(number) }; }
            await request('POST', `/api/plots/${plot.dbId}/transfer`, {
                version: plot.version, newOwner, transactionType: v.transactionType,
                transactionValue: v.transactionValue
            });
            reload(plot.name);
        }
    });
}

// ─── search picker (replaces long <select> lists) ────────────────────────────────

const clientError = message => Object.assign(new Error('client'), { data: { error: 'client', message } });

/**
 * Type-ahead picker. items: [{ key, label, hint?, idText? }]. Typing a number matches idText exactly (and names
 * containing it); typing text matches labels. Enter or a click picks; read() returns the picked key or null.
 */
function searchPicker({ items, placeholder, initialKey = null, max = 8 }) {
    let selected = items.find(i => i.key === initialKey) ?? null;
    const input = h('input', { type: 'text', class: INPUT_CLASS, placeholder, autocomplete: 'off', value: selected?.label ?? '' });
    const results = h('div', { class: 'mt-1 border border-gray-600 rounded-md divide-y divide-gray-700 hidden max-h-48 overflow-y-auto' });
    const info = h('p', { class: 'text-xs text-green-400 mt-1' });
    const norm = s => String(s).toLowerCase();

    const matches = () => {
        const q = norm(input.value.trim());
        if (!q) return [];
        const exact = /^\d+$/.test(q) ? items.filter(i => i.idText === q) : [];
        const rest = items.filter(i => !exact.includes(i) && norm(i.label).includes(q));
        rest.sort((a, b) => (norm(a.label).startsWith(q) ? 0 : 1) - (norm(b.label).startsWith(q) ? 0 : 1));
        return [...exact, ...rest].slice(0, max);
    };
    const choose = item => {
        selected = item;
        input.value = item.label;
        results.classList.add('hidden');
        info.textContent = item.hint ? `✓ ${item.hint}` : '✓';
    };
    const refresh = () => {
        const list = matches();
        results.replaceChildren(...list.map(item => h('div', {
            class: 'px-3 py-2 text-sm cursor-pointer hover:bg-gray-600 bg-gray-700',
            onmousedown: e => { e.preventDefault(); choose(item); }
        }, item.label, item.hint ? h('span', { class: 'block text-xs text-gray-400' }, item.hint) : '')));
        results.classList.toggle('hidden', list.length === 0);
    };
    input.addEventListener('input', () => { selected = null; info.textContent = ''; refresh(); });
    input.addEventListener('focus', refresh);
    input.addEventListener('blur', () => setTimeout(() => results.classList.add('hidden'), 100));
    input.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        e.preventDefault();   // never submit the dialog from the search box
        const first = matches()[0];
        if (first) choose(first);
    });
    if (selected?.hint) info.textContent = `✓ ${selected.hint}`;
    const mapBtn = h('button', {
        type: 'button', class: 'mt-2 text-sm text-purple-300 hover:text-purple-200 underline',
        onclick: () => {
            let cancel = null;
            const restore = enterMap(h('span', {}, 'Kliknij działkę na mapie.'), bannerButton('Anuluj', () => { cancel(); restore(); }));
            cancel = pickPlot(plot => {
                restore();
                const item = items.find(i => i.key === plot.dbId);
                if (item) choose(item); else info.textContent = `✗ Działki ${plot.name} nie można tu wybrać.`;
            });
        }
    }, 'Wybierz na mapie');
    return { el: h('div', {}, input, results, info, mapBtn), read: () => selected?.key ?? null };
}

const plotItems = (exclude = []) => appData.allPlots.filter(p => !exclude.includes(p.dbId)).map(p => ({
    key: p.dbId, idText: String(p.dbId), label: `${p.name} (#${p.dbId})`,
    hint: [p.type, `${p.area} m²`, p.owner].filter(Boolean).join(' · ')
}));

// Companies without a game number are old portal-only records: they cannot take part in game transactions.
const isGameOwner = o => o.ref && (o.ref.kind === 'citizen' || o.ref.govNumber != null);

const ownerItems = () => appData.allOwners.filter(isGameOwner).map(o => ({
    key: `${o.ref.kind}:${o.ref.number}`, idText: String(o.ref.number), label: `${o.name} (${o.type} #${o.ref.number})`,
    hint: o.type === 'prawna' ? 'Firma' : 'Osoba'
}));

function openMergeForm(plot = null) {
    const records = appData.mergeRecords ?? [];
    const absorbed = new Set(records.map(m => m.mergingName));   // already merged into another plot
    const mains = new Set(records.map(m => m.mainName));
    const free = p => !absorbed.has(p.name) && !p.planned;
    const byName = new Map(appData.allPlots.map(p => [p.dbId, p]));
    const items = (pred, exclude = []) => plotItems(exclude).filter(i => pred(byName.get(i.key)));
    openDialog({
        title: plot ? `Połącz działkę: ${plot.name}` : 'Połącz działki',
        submitLabel: 'Połącz',
        fields: [
            { name: 'main', label: 'Działka główna (wpisz ID lub nazwę)', type: 'custom', build: () => searchPicker({ items: items(free), placeholder: 'np. 42 lub nazwa', initialKey: plot?.dbId }) },
            { name: 'merging', label: 'Działka dołączana (wpisz ID lub nazwę)', type: 'custom', build: () => searchPicker({ items: items(p => free(p) && !mains.has(p.name), plot ? [plot.dbId] : []), placeholder: 'np. 43 lub nazwa' }) }
        ],
        preview: () => 'Zapisuje scalenie w rejestrze; na mapie pojawi się obrys połączonych działek. Opłata za scalenie w grze rozliczana jest osobno.',
        onSubmit: async v => {
            if (v.main === null || v.merging === null) throw clientError('Wybierz obie działki z podpowiedzi (ID lub nazwa).');
            if (v.main === v.merging) throw clientError('Działka nie może być połączona sama ze sobą.');
            await request('POST', '/api/merges', { mainPlotId: v.main, mergingPlotId: v.merging });
            reload(appData.allPlots.find(p => p.dbId === v.main)?.name);
        }
    });
}

function openPaymentOrderForm(plot) {
    openDialog({
        title: `Zlecenie płatności: ${plot.name}`,
        submitLabel: 'Utwórz zlecenie',
        fields: [
            { name: 'owner', label: 'Płatnik / nabywca (wpisz numer lub nazwę)', type: 'custom', build: () => searchPicker({ items: ownerItems(), placeholder: 'np. Jan Kowalski' }) },
            { name: 'transactionValue', label: 'Kwota', type: 'text', value: plot.value, hint: ' Domyślnie wartość działki.' }
        ],
        preview: () => 'Zlecenie pozostaje nieopłacone — działka zmieni właściciela po jego opłaceniu.',
        onSubmit: async v => {
            if (!v.owner) throw clientError('Wybierz osobę lub firmę z podpowiedzi.');
            const [kind, number] = v.owner.split(':');
            await request('POST', `/api/plots/${plot.dbId}/transfer`, {
                version: plot.version, newOwner: { kind, number: Number(number) }, paymentOrder: true,
                transactionType: 'Sprzedaż', transactionValue: v.transactionValue
            });
            reload(plot.name);
        }
    });
}

function openStreetForm(segment) {
    const rect = segment && { x1: segment.x1, z1: segment.z1, x2: segment.x1 + segment.width - 1, z2: segment.z1 + segment.height - 1 };
    openDialog({
        title: segment ? `Edytuj odcinek ulicy: ${segment.name}` : 'Nowa ulica / odcinek',
        pick: { fields: ['x1', 'z1', 'x2', 'z2'] },
        preview: areaPreview,
        fields: [{ name: 'name', label: 'Nazwa (max 64 znaki)', type: 'text', required: true, value: segment?.proposedName ?? segment?.name, hint: segment && !segment.planned ? ' Nowa nazwa zacznie obowiązywać po decyzji Rady.' : '' }, ...coordFields(rect)],
        onSubmit: async v => {
            await (segment ? request('PATCH', `/api/streets/${segment.id}`, v) : request('POST', '/api/streets', v));
            reload();
        }
    });
}

function openDistrictForm(district) {
    openDialog({
        title: district ? `Zmień nazwę dzielnicy: ${district.name}` : 'Nowa dzielnica',
        fields: [{ name: 'name', label: 'Nazwa (max 64 znaki)', type: 'text', required: true, value: district?.name }],
        onSubmit: async v => {
            await (district ? request('PATCH', `/api/districts/${district.id}`, v) : request('POST', '/api/districts', v));
            reload();
        }
    });
}

async function confirmDelete(label, path) {
    if (!confirm(`Na pewno usunąć: ${label}? Tej operacji nie można cofnąć.`)) return;
    try {
        await request('DELETE', path);
        reload(null);
    } catch (err) {
        alert(describeError(err));
    }
}

// ─── modal integration ───────────────────────────────────────────────────────────

const btn = (action, id, text, danger = false) =>
    `<button data-edit="${action}" data-id="${id}" class="text-sm py-1.5 px-3 rounded-md border ${danger ? 'border-red-700 text-red-300 hover:bg-red-900' : 'border-gray-600 text-white hover:bg-gray-600'} bg-gray-700 transition-colors">${text}</button>`;

const escapeText = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** HTML for the editor buttons shown at the bottom of a modal; empty for non-editors. All interpolated values are numbers. */
export function editorButtonsHTML(kind, data) {
    if (!isEditor()) return '';
    let buttons = '';
    if (kind === 'plot') {
        buttons = (can('plot.plots') ? btn('plot-edit', data.dbId, 'Edytuj') : '')
            + (can('plot.owner') && !data.planned ? btn('plot-transfer', data.dbId, 'Przekaż własność') + btn('plot-order', data.dbId, 'Zlecenie płatności') : '')
            + (can('plot.merges') && !data.planned ? btn('plot-merge', data.dbId, 'Połącz z inną') : '')
            + (can('plot.plots') && can('plot.destructive') ? btn('plot-delete', data.dbId, 'Usuń', true) : '');
    } else if (kind === 'local') {
        if (can('plot.units')) buttons = btn('local-edit', data.dbId, 'Edytuj lokal');
    } else if (kind === 'street') {
        const segments = appData.streets.filter(s => s.name === data);
        buttons = !can('plot.streets') ? '' : segments.map((s, i) => btn('street-edit', s.id, segments.length > 1 ? `Edytuj odcinek ${i + 1}` : 'Edytuj')
            + (can('plot.destructive') ? btn('street-delete', s.id, segments.length > 1 ? `Usuń odcinek ${i + 1}` : 'Usuń', true) : '')).join('');
    } else if (kind === 'merged') {
        // data: array of merge records of the group; labels carry plot names, so they are escaped.
        if (can('plot.merges') && can('plot.destructive')) buttons = data.map(m => btn('unmerge', m.id, `Rozłącz: ${escapeText(m.mergingName)} od ${escapeText(m.mainName)}`, true)).join('');
    } else if (kind === 'metroLine') {
        if (can('metro.edit')) buttons = btn('metro-line-edit', data, 'Edytuj linię');
    } else if (kind === 'metroStation') {
        if (can('metro.edit')) buttons = btn('metro-station-edit', data, 'Zmień nazwę');
    } else if (kind === 'district') {
        const d = appData.districts.find(x => x.name === data);
        if (d && can('plot.settings')) buttons = btn('district-edit', d.id, 'Zmień nazwę') + (can('plot.destructive') ? btn('district-delete', d.id, 'Usuń', true) : '');
    }
    return buttons ? `<div class="border-t border-gray-700 pt-3 mt-3 flex flex-wrap gap-2" data-editor-buttons>${buttons}</div>` : '';
}

export function wireEditorButtons(root) {
    root.querySelectorAll('[data-edit]').forEach(el => el.addEventListener('click', () => {
        const id = Number(el.dataset.id);
        const plot = () => appData.allPlots.find(p => p.dbId === id);
        switch (el.dataset.edit) {
            case 'local-edit': return openLocalForm(appData.allLocals.find(l => l.dbId === id));
            case 'plot-edit': return openPlotForm(plot());
            case 'plot-transfer': return openTransferForm(plot());
            case 'plot-order': return openPaymentOrderForm(plot());
            case 'plot-merge': return openMergeForm(plot());
            case 'unmerge': return confirmDelete('scalenie działek (działki wrócą do osobnych)', `/api/merges/${id}`);
            case 'plot-delete': return confirmDelete(`działka ${plot().name}`, `/api/plots/${id}`);
            case 'street-edit': return openStreetForm(appData.streets.find(s => s.id === id));
            case 'street-delete': return confirmDelete('odcinek ulicy', `/api/streets/${id}`);
            case 'district-edit': return openDistrictForm(appData.districts.find(d => d.id === id));
            case 'metro-line-edit': return openMetroLineForm(appData.metro.lines.find(l => l.id === id));
            case 'metro-station-edit': return openMetroStationForm(appData.metro.stations.find(x => x.id === id));
            case 'district-delete': return confirmDelete('dzielnica', `/api/districts/${id}`);
        }
    }));
}

// ─── metro (admin) ───────────────────────────────────────────────────────────────

const COLOR_NAMES = {
    c: 'Czerwony', 9: 'Niebieski', a: 'Jasnozielony', e: 'Żółty', 6: 'Pomarańczowy', d: 'Różowy', b: 'Błękitny', f: 'Biały',
    5: 'Fioletowy', 2: 'Zielony', 3: 'Morski', 4: 'Ciemnoczerwony', 1: 'Granatowy', n: 'Miedziany', u: 'Ametystowy'
};
const SPEED_PRESETS = [4, 6, 8, 10, 12, 15, 20, 25, 30, 35, 40];

/** An ordered list of stops: pick a station per row, move rows up/down or remove them. */
function stopListWidget(selectedIds) {
    const options = appData.metro.stations.map(st => ({ value: st.id, label: st.name }));
    const list = h('div', { class: 'space-y-2 mt-1' });
    const addRow = id => {
        const select = h('select', { class: INPUT_CLASS + ' !mt-0 flex-1' },
            options.map(o => h('option', { value: o.value, selected: o.value === id }, o.label)));
        const row = h('div', { class: 'flex items-center gap-2' }, select,
            h('button', { type: 'button', class: BTN_SECONDARY + ' !px-2 !py-1', title: 'W górę', onclick: () => { if (row.previousElementSibling) list.insertBefore(row, row.previousElementSibling); } }, '↑'),
            h('button', { type: 'button', class: BTN_SECONDARY + ' !px-2 !py-1', title: 'W dół', onclick: () => { if (row.nextElementSibling) list.insertBefore(row.nextElementSibling, row); } }, '↓'),
            h('button', { type: 'button', class: BTN_SECONDARY + ' !px-2 !py-1', title: 'Usuń', onclick: () => row.remove() }, '×'));
        list.append(row);
    };
    selectedIds.forEach(addRow);
    const add = h('button', { type: 'button', class: BTN_SECONDARY + ' mt-2 w-full', onclick: () => addRow(options[0]?.value) }, '+ Dodaj przystanek');
    return { el: h('div', {}, list, add), read: () => [...list.querySelectorAll('select')].map(sel => Number(sel.value)) };
}

function openMetroLineForm(line) {
    const speeds = [...new Set([...SPEED_PRESETS, line.speed])].sort((a, b) => a - b);
    openDialog({
        title: `Edytuj linię ${line.name}`,
        fields: [
            { name: 'color', label: 'Kolor', type: 'select', numeric: false, value: line.color, options: appData.metro.palette.map(p => ({ value: p.code, label: `${COLOR_NAMES[p.code] ?? p.code} (${p.hex})` })) },
            { name: 'speed', label: 'Prędkość (m/s)', type: 'select', value: line.speed, options: speeds.map(v => ({ value: v, label: String(v) })) },
            { name: 'dwellSeconds', label: 'Postój na stacji (s)', type: 'number', required: true, value: line.dwellSeconds },
            { name: 'trainCount', label: 'Liczba pociągów', type: 'number', required: true, value: line.trainCount },
            { name: 'circular', label: 'Linia okrężna', type: 'checkbox', value: line.circular },
            { name: 'throughLoops', label: 'Przejazd przez pętle na końcach', type: 'checkbox', value: line.throughLoops },
            { name: 'shuttle', label: 'Wahadło', type: 'checkbox', value: line.shuttle },
            { name: 'stationIds', label: 'Przystanki (w kolejności)', type: 'custom', build: () => stopListWidget(line.stationIds) }
        ],
        preview: () => 'Zmiana przystanków lub rodzaju linii zatrzyma ją w grze, dopóki nie skompilujesz i nie uruchomisz trasy ponownie.',
        onSubmit: async v => {
            await request('PATCH', `/api/metro/lines/${line.id}`, v);
            reload(null, `metro-line=${line.id}`);
        }
    });
}

function openMetroStationForm(station) {
    openDialog({
        title: `Zmień nazwę stacji: ${station.name}`,
        fields: [{ name: 'name', label: 'Nazwa (max 64 znaki)', type: 'text', required: true, value: station.name }],
        onSubmit: async v => {
            await request('PATCH', `/api/metro/stations/${station.id}`, v);
            reload(null, `metro-station=${station.id}`);
        }
    });
}

// ─── permissions manager ─────────────────────────────────────────────────────────

const APP_TITLES = { PAL: 'PAL — aplikacja obywatela', CIVIC: 'CIVIC — aplikacja urzędnika', PLOT: 'PLOT — ewidencja gruntów', PORTAL: 'Portal' };

/** Grant or revoke permissions per player. The list mirrors the functions of the game's apps. */
async function openPermissionsManager() {
    let data;
    try { data = await request('GET', '/api/admin/permissions'); } catch (err) { alert(describeError(err)); return; }
    const { catalog } = data;
    const citizens = data.citizens;
    let current = null;

    const search = h('input', { type: 'text', placeholder: 'Szukaj gracza…', class: INPUT_CLASS });
    const list = h('div', { class: 'space-y-1 max-h-48 overflow-y-auto mt-2' });
    const editor = h('div', { class: 'mt-4' });
    const error = h('p', { class: 'hidden text-red-400 text-sm mt-3' });

    const overlay = h('div', { class: 'fixed inset-0 bg-gray-900 bg-opacity-80 flex items-center justify-center z-50 p-4' },
        h('div', { class: 'bg-gray-800 p-6 rounded-lg shadow-2xl border border-gray-600 w-full max-w-xl max-h-full overflow-y-auto' },
            h('div', { class: 'flex justify-between items-center mb-3' }, h('h2', { class: 'text-xl font-bold' }, 'Uprawnienia graczy'),
                h('button', { type: 'button', class: 'text-gray-400 hover:text-white text-2xl', onclick: () => overlay.remove() }, '×')),
            h('p', { class: 'text-sm text-gray-400' }, 'Uprawnienia z gry (CIVIC, PLOT) wynikają ze stanowisk nadawanych w grze (/scriptevent nb:position) i tutaj tylko je odzwierciedlamy. Gdy nikt w grze nie ma danego uprawnienia, można nadać je tymczasowo ręcznie. Uprawnienia portalu (metro, dziennik, nadawanie) nadaje się tylko tutaj.'),
            search, list, editor, error));
    document.body.append(overlay);

    const renderList = () => {
        const q = search.value.trim().toLowerCase();
        list.replaceChildren(...citizens.filter(c => !q || c.name.toLowerCase().includes(q) || String(c.identityNumber ?? '').includes(q)).slice(0, 60).map(c =>
            h('button', { type: 'button', class: `w-full text-left px-3 py-1.5 rounded-md text-sm ${current?.number === c.number ? 'bg-purple-600' : 'bg-gray-700 hover:bg-gray-600'}`, onclick: () => { current = c; renderList(); renderEditor(); } },
                `${c.name}${c.identityNumber != null ? ` (#${c.identityNumber})` : ''}`, c.permissions.length ? h('span', { class: 'text-xs text-gray-300 ml-2' }, `${c.permissions.length} upr.`) : '')));
    };

    const renderEditor = () => {
        error.classList.add('hidden');
        if (!current) { editor.replaceChildren(); return; }
        const boxes = new Map();
        const groups = ['PAL', 'CIVIC', 'PLOT', 'PORTAL'].map(app => {
            const items = catalog.filter(p => p.app === app);
            return h('div', { class: 'mb-3' }, h('div', { class: 'text-xs uppercase tracking-wide text-gray-400 mb-1' }, APP_TITLES[app]),
                app === 'PAL' ? h('p', { class: 'text-sm text-gray-300' }, 'Profil, wniosek o obywatelstwo, zakładanie firm i dokumenty — dostępne dla każdego zalogowanego obywatela.')
                    : items.map(p => {
                        const fromGame = !!p.controlledByGame;
                        const box = h('input', { type: 'checkbox', checked: fromGame ? current.permissions.includes(p.key) : current.manual.includes(p.key), disabled: fromGame, class: 'mr-2' });
                        if (!fromGame) boxes.set(p.key, box);
                        const note = fromGame ? 'z gry — stanowisko' : p.game ? 'tymczasowo, w grze nikt jeszcze tego nie ma' : '';
                        return h('label', { class: `block text-sm py-0.5 ${fromGame ? 'opacity-70' : ''}`, title: p.description }, box, p.label,
                            note ? h('span', { class: 'text-xs text-gray-500 ml-2' }, `(${note})`) : '', p.live ? '' : h('span', { class: 'text-xs text-gray-500 ml-2' }, '(portal jeszcze nie udostępnia)'));
                    }));
        });
        const save = h('button', { type: 'button', class: BTN_PRIMARY, onclick: async () => {
            save.disabled = true; error.classList.add('hidden');
            try {
                const gameControlled = new Set(catalog.filter(p => p.controlledByGame).map(p => p.key));
                const permissions = [...boxes].filter(([, b]) => b.checked).map(([k]) => k).concat(current.manual.filter(k => gameControlled.has(k)));
                const res = await request('PUT', `/api/admin/permissions/${current.number}`, { permissions });
                current.manual = res.manual;
                current.permissions = res.permissions;
                if (current.number === state.currentUser?.number) { state.currentUser.permissions = res.permissions; refreshEditorUI(); }
                renderList();
            } catch (err) {
                error.textContent = err.data?.error === 'last_permission_manager' ? 'Ktoś musi zachować prawo nadawania uprawnień — nie można go odebrać ostatniej osobie.' : describeError(err);
                error.classList.remove('hidden');
            }
            save.disabled = false;
        } }, 'Zapisz uprawnienia');
        editor.replaceChildren(h('h3', { class: 'font-semibold' }, current.name), h('p', { class: 'text-xs text-gray-400 mb-2' }, current.positions.length ? `Stanowiska w grze: ${current.positions.join(', ')}` : 'Brak stanowisk w grze.'), ...groups, h('div', { class: 'flex justify-end' }, save));
    };

    search.addEventListener('input', renderList);
    renderList();
}

// ─── toolbar ─────────────────────────────────────────────────────────────────────

let toolbar;

export function initializeEditor(data) {
    appData = data;
    if (!API_BASE || toolbar) return;
    toolbar = h('div', { id: 'editor-toolbar', style: 'bottom:6.5rem', class: 'hidden fixed left-4 z-30 flex flex-col gap-2 bg-gray-800 border border-gray-600 rounded-lg p-3 shadow-xl' });
    document.body.append(toolbar);
}

/** The toolbar only offers what the signed-in player's permissions allow. */
function buildToolbarButtons() {
    if (!toolbar) return;
    const items = [
        ['plot.plots', '+ Działka', () => openPlotForm(null)],
        ['plot.merges', 'Połącz działki', () => openMergeForm(null)],
        ['plot.streets', '+ Ulica', () => openStreetForm(null)],
        ['plot.settings', '+ Dzielnica', () => openDistrictForm(null)],
        ['plot.settings', 'Typy zagospodarowania', () => openZoningManager()],
        ['plot.lottery', 'Wpisy loterii', () => openLotteryManager()],
        ['portal.permissions', 'Uprawnienia', () => openPermissionsManager()]
    ].filter(([perm]) => can(perm));
    toolbar.replaceChildren(h('div', { class: 'text-xs text-gray-400 uppercase tracking-wide' }, 'Edycja'),
        ...items.map(([, label, fn]) => h('button', { class: BTN_SECONDARY + ' text-sm', onclick: fn }, label)));
}

/** Call after login state changes. */
export function refreshEditorUI() {
    buildToolbarButtons();
    toolbar?.classList.toggle('hidden', !isEditor());
    if (can('portal.maintenance')) checkCompanyMapping();
}

// ─── one-time mapping of old portal companies to the game's ──────────────────────

let mappingChecked = false;

async function checkCompanyMapping() {
    if (mappingChecked) return;
    mappingChecked = true;
    try {
        const state = await request('GET', '/api/admin/company-mapping');
        if (state.pending) openCompanyMapping(state);
    } catch { mappingChecked = false; }   // retry on the next login refresh
}

function openCompanyMapping({ legacy, gameCompanies }) {
    const norm = s => String(s).trim().toLowerCase();
    const selects = legacy.map(c => {
        const select = h('select', { class: INPUT_CLASS + ' !mt-1' },
            h('option', { value: '' }, '— brak odpowiednika w grze —'),
            gameCompanies.map(g => h('option', { value: g.number }, `${g.name} (#${g.number})${g.inPortal ? ' · już w portalu' : ''}`)));
        const guess = gameCompanies.find(g => norm(g.name) === norm(c.name));
        if (guess) select.value = String(guess.number);
        return select;
    });
    const error = h('p', { class: 'hidden text-red-400 text-sm mt-3' });
    const submit = h('button', { type: 'submit', class: BTN_PRIMARY }, 'Zapisz mapowanie');
    const form = h('form', { class: 'space-y-4' },
        h('p', { class: 'text-sm text-gray-300' }, 'Te firmy powstały w portalu, zanim połączono go z grą. Przypisz każdą do firmy z gry — jej działki, historia i najem przejdą na firmę z gry. Firmy bez odpowiednika zostaną ukryte na listach właścicieli. Tej operacji nie da się cofnąć.'),
        legacy.map((c, i) => h('label', { class: 'block text-sm font-medium text-gray-300' }, `${c.name} (powiązań: ${c.references})`, selects[i])),
        error, h('div', { class: 'flex justify-end pt-2' }, submit));
    form.addEventListener('submit', async e => {
        e.preventDefault();
        const chosen = selects.map(s => s.value).filter(Boolean);
        if (new Set(chosen).size !== chosen.length) { error.textContent = 'Dwie stare firmy nie mogą wskazywać tej samej firmy z gry.'; error.classList.remove('hidden'); return; }
        submit.disabled = true; error.classList.add('hidden');
        try {
            await request('POST', '/api/admin/company-mapping', { mappings: legacy.map((c, i) => ({ portalNumber: c.number, govNumber: selects[i].value === '' ? null : Number(selects[i].value) })) });
            reload(null);
        } catch (err) { error.textContent = describeError(err); error.classList.remove('hidden'); submit.disabled = false; }
    });
    document.body.append(h('div', { class: 'fixed inset-0 bg-gray-900 bg-opacity-80 flex items-center justify-center z-50 p-4' },
        h('div', { class: 'bg-gray-800 p-6 rounded-lg shadow-2xl border border-gray-600 w-full max-w-lg max-h-full overflow-y-auto' },
            h('h2', { class: 'text-xl font-bold mb-3' }, 'Mapowanie starych firm'), form)));
}
