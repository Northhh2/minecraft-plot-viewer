import { state } from './state.js';
import { MAP_WIDTH, MAP_HEIGHT, MAP_IMAGE_URL, CITY_MAP } from './config.js';
import { openNewModal, showSimpleTooltip, hideTooltip, moveTooltip } from './ui.js';
import { getColorForType, escapeHtml } from './utils.js';

let appData;
let dom;
let networkVisible = false; // the Magenta coverage overlay is off by default
const layers = {};

export function initializeMap(data) {
    appData = data;
    dom = {
        svg: document.getElementById('map-svg'),
        mapContainer: document.getElementById('map-container'),
        coordsDisplay: document.getElementById('coords-display'),
        tooltip: document.getElementById('tooltip'),
    };

    setupMapInteraction();
    setupMapControls();
}

export function drawMap() {
    if (!appData.allPlots.length) return;

    dom.svg.innerHTML = '';
    const mapImage = document.createElementNS('http://www.w3.org/2000/svg', 'image');
    mapImage.setAttribute('href', MAP_IMAGE_URL);
    mapImage.setAttribute('x', -MAP_WIDTH / 2);
    mapImage.setAttribute('y', -MAP_HEIGHT / 2);
    mapImage.setAttribute('width', MAP_WIDTH);
    mapImage.setAttribute('height', MAP_HEIGHT);
    dom.svg.appendChild(mapImage);

    const cityImage = document.createElementNS('http://www.w3.org/2000/svg', 'image');
    cityImage.setAttribute('href', CITY_MAP.url);
    cityImage.setAttribute('x', CITY_MAP.x1);
    cityImage.setAttribute('y', CITY_MAP.z1);
    cityImage.setAttribute('width', CITY_MAP.x2 - CITY_MAP.x1 + 1);
    cityImage.setAttribute('height', CITY_MAP.z2 - CITY_MAP.z1 + 1);
    cityImage.setAttribute('preserveAspectRatio', 'none');
    dom.svg.appendChild(cityImage);

    ['districts', 'merged', 'streets', 'plots', 'network', 'metro'].forEach(layerId => {
        const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.id = `${layerId}-layer`;
        layers[layerId] = g;
        dom.svg.appendChild(g);
    });
    
    drawStreets();
    drawPlots();
    drawMergedPlots();
    drawDistrictBoundaries();
    drawNetwork();
    drawMetro();
    
    calculateInitialViewBox();
}

/** Magenta network coverage: a disc per active tower/antenna (outer = strongest phone's range, inner = weakest's).
 *  An overlay, off by default; the toggle only appears once the game has exported towers. */
function drawNetwork() {
    const net = appData.network;
    const toggle = document.getElementById('toggle-network');
    const towers = net?.towers ?? [];
    if (towers.length === 0) { toggle?.classList.add('hidden'); return; }
    toggle?.classList.remove('hidden');
    toggle?.classList.toggle('active', networkVisible);
    layers.network.classList.toggle('hidden', !networkVisible);
    layers.network.setAttribute('pointer-events', 'none');

    const NS = 'http://www.w3.org/2000/svg';
    const COLOR = '#e20074';
    const make = (tag, attrs) => {
        const el = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        return el;
    };
    const outer = net.rangeMax || 100, inner = net.rangeMin || 60;
    for (const t of towers.filter(t => t.active)) {
        layers.network.append(
            make('circle', { cx: t.x + 0.5, cy: t.z + 0.5, r: outer, fill: COLOR, 'fill-opacity': 0.12, stroke: COLOR, 'stroke-opacity': 0.5, 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke' }),
            make('circle', { cx: t.x + 0.5, cy: t.z + 0.5, r: inner, fill: COLOR, 'fill-opacity': 0.12 })
        );
    }
    for (const t of towers) {
        const dot = make('circle', { cx: t.x + 0.5, cy: t.z + 0.5, r: 4, fill: t.active ? COLOR : '#6b7280', stroke: '#ffffff', 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke' });
        const title = make('title', {});
        title.textContent = `${net.operator ?? 'Magenta'}: ${t.type === 'antenna' ? 'antena' : 'wieża'} (${t.active ? 'aktywna' : 'nieaktywna'})`;
        dot.append(title);
        layers.network.append(dot);
    }
}

/** Metro lines (their compiled route, or straight links between stops when the game could not compile one),
 *  stations as dots, and a legend of the lines. Names and colours come from the game, so they only ever reach
 *  the DOM through textContent / attributes. */
/** Collapses tracks that run side by side (closer than 2*d blocks, e.g. the two directions of a double track) into one track along
 *  their middle, and drops the pieces that end up lying on top of another one. */
function mergeParallel(polys, d) {
    const dense = polys.map(pl => {
        const out = [pl[0]];
        for (let i = 1; i < pl.length; i++) {
            const a = pl[i - 1], b = pl[i], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])));
            for (let k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
        }
        return out;
    });
    const key = (x, z) => `${Math.floor(x / d)},${Math.floor(z / d)}`;
    const grid = new Map();
    for (const pl of dense) for (const p of pl) { const k = key(p[0], p[1]); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(p); }
    const near = (p, r) => {
        const out = [], cx = Math.floor(p[0] / d), cz = Math.floor(p[1] / d), c = Math.ceil(r / d);
        for (let i = -c; i <= c; i++) for (let j = -c; j <= c; j++) for (const q of grid.get(`${cx + i},${cz + j}`) ?? []) if (Math.hypot(q[0] - p[0], q[1] - p[1]) <= r) out.push(q);
        return out;
    };
    const moved = dense.map(pl => pl.map(p => { const n = near(p, 2 * d); return [n.reduce((t, q) => t + q[0], 0) / n.length, n.reduce((t, q) => t + q[1], 0) / n.length]; }));
    const kept = [], keptGrid = new Map();
    for (const pl of moved.sort((a, b) => b.length - a.length)) {
        const covered = pl.filter(p => (keptGrid.get(key(p[0], p[1])) ?? []).some(q => Math.hypot(q[0] - p[0], q[1] - p[1]) <= 2.5)
            || [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([i, j]) => (keptGrid.get(`${Math.floor(p[0] / d) + i},${Math.floor(p[1] / d) + j}`) ?? []).some(q => Math.hypot(q[0] - p[0], q[1] - p[1]) <= 2.5))).length;
        if (kept.length && covered / pl.length > 0.85) continue;
        kept.push(pl);
        for (const p of pl) { const k = key(p[0], p[1]); if (!keptGrid.has(k)) keptGrid.set(k, []); keptGrid.get(k).push(p); }
    }
    return kept;
}

/** Douglas-Peucker thinning of a route polyline: keeps only the vertices that matter at the given tolerance (in blocks). */
function simplifyRoute(pts, tol) {
    if (pts.length < 3) return pts;
    const [a, b] = [pts[0], pts[pts.length - 1]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let idx = -1, max = 0;
    for (let i = 1; i < pts.length - 1; i++) {
        const p = pts[i];
        const d = len < 1e-9 ? Math.hypot(p[0] - a[0], p[1] - a[1]) : Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / len;
        if (d > max) { max = d; idx = i; }
    }
    if (max <= tol) return [a, b];
    return [...simplifyRoute(pts.slice(0, idx + 1), tol).slice(0, -1), ...simplifyRoute(pts.slice(idx), tol)];
}

/** Turns station points into a right-angled route (horizontal/vertical runs only) whose corners are rounded with radius r. */
function orthogonalPath(pts, r) {
    // Every station gets one axis (the direction its adjacent segments mostly run in) and the track passes straight through it,
    // so bends always fall between stations: same axis at both ends = a jog halfway, different axes = a single L bend.
    const n = pts.length, closed = n > 2 && pts[0] === pts[n - 1];
    const horiz = pts.map((p, i) => {
        let h = 0, v = 0;
        for (const j of [i - 1, i + 1]) {
            let k = j;
            if (k < 0) k = closed ? n - 2 : -1;
            if (k >= n) k = closed ? 1 : -1;
            if (k < 0) continue;
            h += Math.abs(pts[k][0] - p[0]); v += Math.abs(pts[k][1] - p[1]);
        }
        return h >= v;
    });
    if (closed) horiz[n - 1] = horiz[0];
    const way = [pts[0]];
    for (let i = 1; i < n; i++) {
        const a = pts[i - 1], b = pts[i];
        const ha = horiz[i - 1], hb = horiz[i];
        if (Math.abs(b[0] - a[0]) > 1e-6 && Math.abs(b[1] - a[1]) > 1e-6) {
            if (ha && hb) { const m = (a[0] + b[0]) / 2; way.push([m, a[1]], [m, b[1]]); }
            else if (!ha && !hb) { const m = (a[1] + b[1]) / 2; way.push([a[0], m], [b[0], m]); }
            else way.push(ha ? [b[0], a[1]] : [a[0], b[1]]);
        }
        way.push(b);
    }
    // Drop repeated points and collinear middles so only real corners remain.
    const clean = way.filter((p, i) => i === 0 || Math.hypot(p[0] - way[i - 1][0], p[1] - way[i - 1][1]) > 1e-6);
    let d = `M${clean[0][0]},${clean[0][1]}`;
    for (let i = 1; i < clean.length; i++) {
        const p = clean[i], prev = clean[i - 1], next = clean[i + 1];
        if (!next) { d += ` L${p[0]},${p[1]}`; continue; }
        const l1 = Math.hypot(p[0] - prev[0], p[1] - prev[1]), l2 = Math.hypot(next[0] - p[0], next[1] - p[1]);
        const rr = Math.min(r, l1 / 2, l2 / 2);
        const u1 = [(p[0] - prev[0]) / l1, (p[1] - prev[1]) / l1], u2 = [(next[0] - p[0]) / l2, (next[1] - p[1]) / l2];
        d += ` L${p[0] - u1[0] * rr},${p[1] - u1[1] * rr} Q${p[0]},${p[1]} ${p[0] + u2[0] * rr},${p[1] + u2[1] * rr}`;
    }
    return d;
}

function drawMetro() {
    const metro = appData.metro;
    const toggle = document.getElementById('toggle-metro');
    document.getElementById('metro-legend')?.remove();
    if (!metro || metro.lines.length === 0) { toggle?.classList.add('hidden'); return; }
    toggle?.classList.remove('hidden');

    const NS = 'http://www.w3.org/2000/svg';
    const make = (tag, attrs = {}) => {
        const el = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        return el;
    };
    const stations = new Map(metro.stations.map(s => [s.id, s]));
    const showTip = (e, text) => { dom.tooltip.textContent = text; dom.tooltip.classList.remove('hidden'); moveTooltip(e); };

    // A station's point: the middle of its platforms (both sides of a double track collapse into one point on the route).
    const rawCentre = s => {
        const spots = s.platforms?.length ? s.platforms.map(p => [p[0], p[1]]) : (s.x === null ? [] : [[s.x, s.z]]);
        if (spots.length === 0) return null;
        return [spots.reduce((a, p) => a + p[0], 0) / spots.length + 0.5, spots.reduce((a, p) => a + p[1], 0) / spots.length + 0.5];
    };

    // Stations that are only a few blocks off each other's row/column are snapped onto it (for drawing only), so the right-angled
    // tracks run straight instead of wobbling through tiny jogs. Markers use the same points, so transfers still coincide.
    const SNAP = 0;
    const points = new Map();
    for (const s of metro.stations) { const c = rawCentre(s); if (c) points.set(s.id, c); }
    for (const axis of [0, 1]) {
        const list = [...points.values()].sort((a, b) => a[axis] - b[axis]);
        let group = [];
        const flush = () => { if (group.length > 1) { const m = group.reduce((t, p) => t + p[axis], 0) / group.length; group.forEach(p => { p[axis] = m; }); } group = []; };
        for (const p of list) { if (group.length && p[axis] - group[group.length - 1][axis] > SNAP) flush(); group.push(p); }
        flush();
    }
    const centreOf = s => points.get(s.id) ?? null;

    // Each line is ONE track from its first to its last station through the station points (like a transit diagram), whatever the
    // compiled route in the game looks like; circular lines close the loop.
    for (const line of metro.lines) {
        // The track follows the routes the trains really take (every compiled piece, thinned out and squared off); lines without a
        // compiled route fall back to the station points.
        let polylines = mergeParallel((line.segments ?? []).filter(sg => sg.length > 1).map(sg => sg.map(p => [p[0] + 0.5, p[1] + 0.5])), 6).map(p => simplifyRoute(p, 6)).filter(p => p.length > 1);
        if (polylines.length === 0) {
            const centres = line.stationIds.map(id => stations.get(id)).filter(Boolean).map(centreOf).filter(Boolean);
            if (line.circular && centres.length > 2) centres.push(centres[0]);
            polylines = centres.length > 1 ? [centres] : [];
        }
        const group = make('g', { 'data-line-id': line.id });

        for (const pts of polylines) {
            if (pts.length < 2) continue;
            const points = orthogonalPath(pts, 5);
            const visible = make('path', {
                d: points, fill: 'none', stroke: line.hex, 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
                'vector-effect': 'non-scaling-stroke', opacity: line.running ? 0.95 : 0.6, 'pointer-events': 'none'
            });
            const hit = make('path', { d: points, fill: 'none', stroke: 'transparent', 'stroke-width': 14, 'vector-effect': 'non-scaling-stroke', 'pointer-events': 'stroke', style: 'cursor:pointer' });
            hit.addEventListener('mouseenter', e => showTip(e, `Linia ${line.name}`));
            hit.addEventListener('mousemove', moveTooltip);
            hit.addEventListener('mouseleave', hideTooltip);
            hit.addEventListener('click', () => { if (!state.isDragging) openNewModal({ type: 'metroLine', data: line.id }); });
            group.append(visible, hit);
        }
        layers.metro.append(group);
    }

    // One marker per station at its point. A station served by several lines is a transfer: a white dot whose ring is split into
    // equal arcs, one per line colour (no blending).
    const linesOfStation = new Map();
    for (const line of metro.lines) for (const id of line.stationIds) {
        if (!linesOfStation.has(id)) linesOfStation.set(id, []);
        if (!linesOfStation.get(id).includes(line.hex)) linesOfStation.get(id).push(line.hex);
    }
    const R_STATION = 2.6, R_TRANSFER = 3.4, RING = 3;
    for (const s of metro.stations) {
        const c = centreOf(s);
        if (!c) continue;
        const [cx, cz] = c;
        const colors = linesOfStation.get(s.id) ?? [];
        const transfer = colors.length > 1;
        const r = transfer ? R_TRANSFER : R_STATION;
        const dot = make('circle', {
            cx, cy: cz, r, fill: '#ffffff', stroke: transfer ? 'none' : (colors[0] ?? '#ffffff'),
            'stroke-width': 2, 'vector-effect': 'non-scaling-stroke', 'data-station-id': s.id, style: 'cursor:pointer'
        });
        dot.addEventListener('mouseenter', e => showTip(e, s.name));
        dot.addEventListener('mousemove', moveTooltip);
        dot.addEventListener('mouseleave', hideTooltip);
        dot.addEventListener('click', () => { if (!state.isDragging) openNewModal({ type: 'metroStation', data: s.id }); });
        layers.metro.append(dot);
        if (transfer) {
            colors.forEach((col, i) => {
                const a0 = -Math.PI / 2 + (i / colors.length) * 2 * Math.PI, a1 = -Math.PI / 2 + ((i + 1) / colors.length) * 2 * Math.PI;
                layers.metro.append(make('path', {
                    d: `M ${cx + r * Math.cos(a0)} ${cz + r * Math.sin(a0)} A ${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${cx + r * Math.cos(a1)} ${cz + r * Math.sin(a1)}`,
                    fill: 'none', stroke: col, 'stroke-width': RING, 'stroke-linecap': 'butt', 'vector-effect': 'non-scaling-stroke', 'pointer-events': 'none'
                }));
            });
        }
    }

    const legend = document.createElement('div');
    legend.id = 'metro-legend';
    legend.className = 'fixed bottom-5 left-1/2 -translate-x-1/2 z-30 flex flex-wrap justify-center gap-2 bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 shadow-xl max-w-[70vw]';
    for (const line of metro.lines) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'flex items-center gap-1.5 text-sm text-white hover:text-purple-300';
        const dot = document.createElement('span');
        dot.className = 'inline-block w-3 h-3 rounded-full';
        dot.style.backgroundColor = line.hex;
        chip.append(dot, document.createTextNode(line.name));
        chip.addEventListener('click', () => openNewModal({ type: 'metroLine', data: line.id }));
        legend.append(chip);
    }
    document.body.append(legend);
}

function calculateInitialViewBox() {
    const padding = 100;
    const { allPlots } = appData;
    const minX = Math.min(...allPlots.map(p => p.x1));
    const maxX = Math.max(...allPlots.map(p => p.x2));
    const minZ = Math.min(...allPlots.map(p => p.z1));
    const maxZ = Math.max(...allPlots.map(p => p.z2));
    const mapContentWidth = maxX - minX + 2 * padding;
    const mapContentHeight = maxZ - minZ + 2 * padding;
    const clientRatio = dom.mapContainer.clientWidth / dom.mapContainer.clientHeight;
    let w, h;

    if (clientRatio > (mapContentWidth / mapContentHeight)) {
        h = mapContentHeight;
        w = h * clientRatio;
    } else {
        w = mapContentWidth;
        h = w / clientRatio;
    }

    state.initialViewBox.x = minX - (w - mapContentWidth + 2 * padding) / 2;
    state.initialViewBox.y = minZ - (h - mapContentHeight + 2 * padding) / 2;
    state.initialViewBox.w = w;
    state.initialViewBox.h = h;
    
    const mapRatio = MAP_WIDTH / MAP_HEIGHT;
    state.maxViewboxWidth = clientRatio > mapRatio ? MAP_HEIGHT * clientRatio : MAP_WIDTH;
    
    setViewBox(state.initialViewBox.x, state.initialViewBox.y, state.initialViewBox.w, state.initialViewBox.h);
}


export function setViewBox(x, y, w, h) {
    const isMobile = window.innerWidth <= 768;
    const minZoom = isMobile ? 50 : 100;
    w = Math.max(minZoom, w);
    w = Math.min(w, state.maxViewboxWidth);
    if (state.initialViewBox.w) { h = (w / state.initialViewBox.w) * state.initialViewBox.h; }
    
    const minX_bound = -MAP_WIDTH / 2, minY_bound = -MAP_HEIGHT / 2;
    const maxX_bound = MAP_WIDTH / 2, maxY_bound = MAP_HEIGHT / 2;
    
    if (x < minX_bound) x = minX_bound;
    if (y < minY_bound) y = minY_bound;
    if (x + w > maxX_bound) x = maxX_bound - w;
    if (y + h > maxY_bound) y = maxY_bound - h;
    
    state.viewBox = { x, y, w, h };
    dom.svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
    
    if ('ontouchstart' in window) {
        const centerX = Math.round(state.viewBox.x + state.viewBox.w / 2);
        const centerZ = Math.round(state.viewBox.y + state.viewBox.h / 2);
        dom.coordsDisplay.textContent = `X: ${centerX}, Z: ${centerZ}`;
    }
}

function drawStreets() {
    const streetsByName = new Map();
    appData.streets.forEach(segment => {
        if (!segment.name || segment.name.trim() === '') return;
        if (!streetsByName.has(segment.name)) {
            streetsByName.set(segment.name, []);
        }
        streetsByName.get(segment.name).push(segment);
    });

    streetsByName.forEach((segments, streetName) => {
        const streetGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        streetGroup.dataset.streetName = streetName;

        segments.forEach(segment => {
            const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            rect.setAttribute('x', segment.x1);
            rect.setAttribute('y', segment.z1);
            rect.setAttribute('width', segment.width);
            rect.setAttribute('height', segment.height);
            rect.setAttribute('class', 'street-rect');
            streetGroup.appendChild(rect);
        });

        const longestSegment = segments.reduce((a, b) => Math.max(a.width, a.height) > Math.max(b.width, b.height) ? a : b);

        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', longestSegment.x1 + longestSegment.width / 2);
        text.setAttribute('y', longestSegment.z1 + longestSegment.height / 2);
        text.setAttribute('class', `street-text ${longestSegment.height > longestSegment.width ? 'street-vertical' : ''}`);
        text.textContent = streetName;
        streetGroup.appendChild(text);

        streetGroup.addEventListener('click', (e) => {
            if (state.isDragging) return;
            e.stopPropagation();
            openNewModal({ type: 'street', data: streetName });
        });

        streetGroup.addEventListener('mouseenter', (e) => {
            dom.tooltip.innerHTML = `<div class="font-semibold">${escapeHtml(streetName)}</div>`;
            dom.tooltip.classList.remove('hidden');
            moveTooltip(e);
            streetGroup.querySelectorAll('.street-rect').forEach(r => {
                r.style.fillOpacity = '0.7';
                r.style.stroke = '#9ca3af';
            });
        });
        streetGroup.addEventListener('mouseleave', () => {
            hideTooltip();
            streetGroup.querySelectorAll('.street-rect').forEach(r => {
                r.style.fillOpacity = '';
                r.style.stroke = '';
            });
        });
        
        streetGroup.addEventListener('mousemove', moveTooltip);
        layers.streets.appendChild(streetGroup);
    });
}

function drawPlots() {
    // Draw order follows the geometry, not the id: bigger plots first, so a plot lying inside another one is on top of it
    // (and clickable). Labels go in a final group so a big plot's number is never hidden under a smaller plot.
    const area = p => (Number(p.width) || 0) * (Number(p.height) || 0);
    const ordered = [...appData.allPlots].sort((a, b) => area(b) - area(a) || (parseInt(a.id, 10) || 0) - (parseInt(b.id, 10) || 0));
    const labels = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    labels.setAttribute('class', 'plot-labels');
    labels.style.pointerEvents = 'none';
    ordered.forEach(plot => {
        const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.dataset.plotId = plot.id;
        g.dataset.plotName = plot.name;
        
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', plot.x1); rect.setAttribute('y', plot.z1);
        rect.setAttribute('width', plot.width); rect.setAttribute('height', plot.height);
        rect.setAttribute('class', 'plot-rect');
        
        const isOwned = plot.owner && plot.owner.trim() !== '' && plot.owner.toLowerCase().trim() !== 'skarb miasta';
        rect.style.fill = getColorForType(plot.type);
        rect.style.stroke = plot.status === 'pending' ? '#facc15' : (isOwned ? '#ef4444' : '#22c55e');

        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', plot.x1 + plot.width / 2);
        text.setAttribute('y', plot.z1 + plot.height / 2);
        text.setAttribute('class', 'plot-text');
        text.textContent = plot.id.startsWith('-') ? '…' : plot.id.padStart(3, '0');   // negative id = created here, the game has not numbered it yet
        
        g.appendChild(rect);
        labels.appendChild(text);

        g.addEventListener('mouseenter', (e) => { 
            showSimpleTooltip(e, plot); 
            if(state.modalHistory.length === 0 && plot.district) highlightDistrict(plot.district);
        });
        g.addEventListener('mouseleave', () => { 
            hideTooltip(); 
            if(state.modalHistory.length === 0) clearHighlight();
        });
        g.addEventListener('mousemove', moveTooltip);
        g.addEventListener('click', (e) => {
            if (state.isDragging) return;
            e.stopPropagation(); 
            if (plotPick) { plotPick(plot); return; }
            openNewModal({type: 'plot', data: plot}); 
        });
        
        layers.plots.appendChild(g);
    });
    layers.plots.appendChild(labels);
}

function drawMergedPlots() {
    appData.mergedPlots.forEach((merged) => {
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', merged.x1); rect.setAttribute('y', merged.z1);
        rect.setAttribute('width', merged.width); rect.setAttribute('height', merged.height);
        rect.setAttribute('class', 'merged-plot');
        rect.addEventListener('click', (e) => {
            if (state.isDragging) return;
            e.stopPropagation(); 
            openNewModal({type: 'merged', data: merged}); 
        });
        layers.merged.appendChild(rect);
    });
}

function drawDistrictBoundaries() {
    const districts = {};
    appData.allPlots.forEach(plot => {
        if (plot.district) {
            if (!districts[plot.district]) districts[plot.district] = [];
            districts[plot.district].push(plot);
        }
    });
    Object.entries(districts).forEach(([districtName, districtPlots]) => {
        createDistrictClusters(districtPlots, 50).forEach((cluster) => {
            const boundary = createDistrictOutline(cluster);
            if (!boundary) return;
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', boundary);
            path.style.cssText = "fill:none; stroke:#8b5cf6; stroke-width:2; stroke-dasharray:8,4; opacity:0.7; cursor:pointer; pointer-events:all;";
            path.addEventListener('click', (e) => { 
                if (state.isDragging) return;
                e.stopPropagation(); 
                openNewModal({type: 'district', data: {name: districtName, plots: cluster}}); 
            });
            layers.districts.appendChild(path);
        });
    });
}

function createDistrictClusters(plots, maxDistance) {
    const clusters = []; let visited = new Set();
    plots.forEach(plot => {
        if (!visited.has(plot.id)) {
            const newCluster = []; const queue = [plot];
            visited.add(plot.id);
            while (queue.length > 0) {
                const currentPlot = queue.shift();
                newCluster.push(currentPlot);
                plots.forEach(otherPlot => {
                    if (!visited.has(otherPlot.id) && (currentPlot.x1 <= otherPlot.x2 + maxDistance && currentPlot.x2 >= otherPlot.x1 - maxDistance &&
                        currentPlot.z1 <= otherPlot.z2 + maxDistance && currentPlot.z2 >= otherPlot.z1 - maxDistance)) {
                        visited.add(otherPlot.id);
                        queue.push(otherPlot);
                    }
                });
            }
            clusters.push(newCluster);
        }
    });
    return clusters;
}

function createDistrictOutline(plots) {
    if (plots.length === 0) return '';
    const minX = Math.min(...plots.map(p => p.x1));
    const maxX = Math.max(...plots.map(p => p.x2));
    const minZ = Math.min(...plots.map(p => p.z1));
    const maxZ = Math.max(...plots.map(p => p.z2));
    return `M ${minX} ${minZ} L ${maxX} ${minZ} L ${maxX} ${maxZ} L ${minX} ${maxZ} Z`;
}

let plotPick = null;

/** Next click on a plot calls done(plot) instead of opening it. Returns a function that cancels the pick. */
export function pickPlot(done) {
    const stop = () => { plotPick = null; dom.mapContainer.classList.remove('picking'); };
    plotPick = plot => { stop(); done(plot); };
    dom.mapContainer.classList.add('picking');
    return stop;
}

/** Dashed cyan outline for plots that have a running city project. */
export function markProjectPlots(plotIds) {
    dom.svg.querySelectorAll('.plot-rect.project-plot').forEach(r => r.classList.remove('project-plot'));
    for (const id of plotIds) dom.svg.querySelector(`g[data-plot-id='${id}'] .plot-rect`)?.classList.add('project-plot');
}

/** Dashed orange outline for plots with a building permit still in progress (paid or not, before the inspection is accepted). */
export function markPermitPlots(plotIds) {
    dom.svg.querySelectorAll('.plot-rect.permit-plot').forEach(r => r.classList.remove('permit-plot'));
    for (const id of plotIds) dom.svg.querySelector(`g[data-plot-id='${id}'] .plot-rect`)?.classList.add('permit-plot');
}

/** Gold outline for the Ratusz plot (the Treasury's headquarters). */
export function markRatusz(plotId) {
    dom.svg.querySelectorAll('.plot-rect.ratusz-plot').forEach(r => r.classList.remove('ratusz-plot'));
    if (plotId === null || plotId === undefined) return;
    dom.svg.querySelector(`g[data-plot-id='${plotId}'] .plot-rect`)?.classList.add('ratusz-plot');
}

/**
 * Editable rectangle on the map: drag a corner to resize, drag the body to move. r holds inclusive block
 * coordinates (x1..x2, z1..z2); onChange(r) fires on every change. Corner coordinates are shown next to the handles.
 * Returns { get(), stop() }.
 */
export function editRect(initial, onChange) {
    const ns = 'http://www.w3.org/2000/svg';
    const r = { x1: initial.x1, z1: initial.z1, x2: initial.x2, z2: initial.z2 };
    const g = document.createElementNS(ns, 'g');
    const body = document.createElementNS(ns, 'rect');
    body.setAttribute('fill', 'rgba(56, 189, 248, 0.25)'); body.setAttribute('stroke', '#38bdf8');
    body.setAttribute('stroke-width', '2'); body.setAttribute('vector-effect', 'non-scaling-stroke');
    body.style.cursor = 'move'; body.style.touchAction = 'none';
    g.appendChild(body);

    const toPoint = e => {
        const pt = dom.svg.createSVGPoint();
        pt.x = e.clientX; pt.y = e.clientY;
        return pt.matrixTransform(dom.svg.getScreenCTM().inverse());
    };
    const corners = [[1, 1], [2, 1], [1, 2], [2, 2]].map(([sx, sz]) => {
        const dot = document.createElementNS(ns, 'path');
        dot.setAttribute('stroke', '#38bdf8'); dot.setAttribute('stroke-width', '22'); dot.setAttribute('stroke-linecap', 'round');
        dot.setAttribute('vector-effect', 'non-scaling-stroke'); dot.style.cursor = 'nwse-resize'; dot.style.touchAction = 'none';
        const label = document.createElement('div');
        label.className = 'fixed z-50 pointer-events-none text-xs font-semibold px-1.5 py-0.5 rounded bg-gray-900 bg-opacity-85 text-sky-200 whitespace-nowrap';
        document.body.appendChild(label);
        g.appendChild(dot);
        return { sx, sz, dot, label };
    });

    const edge = (side, lo, hi) => (side === 1 ? lo : hi + 1);
    const redraw = () => {
        body.setAttribute('x', r.x1); body.setAttribute('y', r.z1);
        body.setAttribute('width', r.x2 - r.x1 + 1); body.setAttribute('height', r.z2 - r.z1 + 1);
        for (const c of corners) {
            const x = edge(c.sx, r.x1, r.x2), z = edge(c.sz, r.z1, r.z2);
            c.dot.setAttribute('d', `M ${x} ${z} h0.001`);
            c.label.textContent = `${c.sx === 1 ? r.x1 : r.x2}, ${c.sz === 1 ? r.z1 : r.z2}`;
            const p = dom.svg.createSVGPoint(); p.x = x; p.y = z;
            const s = p.matrixTransform(dom.svg.getScreenCTM());
            c.label.style.left = `${s.x}px`; c.label.style.top = `${s.y}px`;
            c.label.style.transform = `translate(-50%, ${c.sz === 1 ? '-150%' : '60%'})`;
        }
    };
    const changed = () => { redraw(); onChange?.({ ...r }); };

    const drag = (el, move) => {
        const swallow = e => e.stopPropagation();
        el.addEventListener('mousedown', swallow); el.addEventListener('touchstart', swallow, { passive: true });
        el.addEventListener('pointerdown', e => {
            e.stopPropagation(); e.preventDefault();
            el.setPointerCapture(e.pointerId);
            const start = toPoint(e), from = { ...r };
            const onMove = ev => { move(toPoint(ev), start, from); changed(); };
            const onUp = () => { el.removeEventListener('pointermove', onMove); el.removeEventListener('pointerup', onUp); el.removeEventListener('pointercancel', onUp); };
            el.addEventListener('pointermove', onMove); el.addEventListener('pointerup', onUp); el.addEventListener('pointercancel', onUp);
        });
    };
    for (const c of corners) {
        drag(c.dot, p => {
            if (c.sx === 1) r.x1 = Math.min(Math.round(p.x), r.x2); else r.x2 = Math.max(Math.round(p.x) - 1, r.x1);
            if (c.sz === 1) r.z1 = Math.min(Math.round(p.y), r.z2); else r.z2 = Math.max(Math.round(p.y) - 1, r.z1);
        });
    }
    drag(body, (p, start, from) => {
        const dx = Math.round(p.x - start.x), dz = Math.round(p.y - start.y);
        r.x1 = from.x1 + dx; r.x2 = from.x2 + dx; r.z1 = from.z1 + dz; r.z2 = from.z2 + dz;
    });

    dom.svg.appendChild(g);
    redraw();
    let frame = requestAnimationFrame(function loop() { redraw(); frame = requestAnimationFrame(loop); });   // follows pan and zoom
    return {
        get: () => ({ ...r }),
        stop: () => { cancelAnimationFrame(frame); g.remove(); corners.forEach(c => c.label.remove()); }
    };
}

let cancelActivePick = null;

/**
 * Lets the user drag a rectangle on the map (mouse only). Calls done({x1, z1, x2, z2}) with inclusive
 * block coordinates, or done(null) when cancelled with Escape or replaced by another pick.
 */
export function pickRect(done) {
    if (cancelActivePick) cancelActivePick();
    const ns = 'http://www.w3.org/2000/svg';
    const box = document.createElementNS(ns, 'rect');
    box.setAttribute('fill', 'rgba(168, 85, 247, 0.25)');
    box.setAttribute('stroke', '#a855f7');
    box.setAttribute('stroke-width', '2');
    box.setAttribute('vector-effect', 'non-scaling-stroke');
    box.style.pointerEvents = 'none';
    let start = null;

    const toBlock = e => {
        const pt = dom.svg.createSVGPoint();
        pt.x = e.clientX; pt.y = e.clientY;
        const p = pt.matrixTransform(dom.svg.getScreenCTM().inverse());
        return { x: Math.floor(p.x), z: Math.floor(p.y) };
    };
    const bounds = end => ({
        x1: Math.min(start.x, end.x), z1: Math.min(start.z, end.z),
        x2: Math.max(start.x, end.x), z2: Math.max(start.z, end.z)
    });
    const cleanup = () => {
        dom.mapContainer.removeEventListener('mousedown', onDown, true);
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.removeEventListener('keydown', onKey);
        dom.mapContainer.classList.remove('picking');
        box.remove();
        cancelActivePick = null;
    };
    const finish = result => { cleanup(); done(result); };
    const onDown = e => {
        if (e.button !== 0) return;
        e.stopPropagation(); e.preventDefault();   // keep the map from panning / opening plots
        start = toBlock(e);
        dom.svg.appendChild(box);
        onMove(e);
    };
    const onMove = e => {
        if (!start) return;
        const b = bounds(toBlock(e));
        box.setAttribute('x', b.x1); box.setAttribute('y', b.z1);
        box.setAttribute('width', b.x2 - b.x1 + 1); box.setAttribute('height', b.z2 - b.z1 + 1);
    };
    const onUp = e => { if (start) finish(bounds(toBlock(e))); };
    const onKey = e => { if (e.key === 'Escape') finish(null); };

    cancelActivePick = () => finish(null);
    dom.mapContainer.classList.add('picking');
    dom.mapContainer.addEventListener('mousedown', onDown, true);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('keydown', onKey);
}

function setupMapInteraction() {
    let touchPanning = false;
    let pinchZooming = false;
    let lastTouchDistance = 0;
    let startPoint = {x: 0, y: 0};
    let isPanning = false;

    dom.mapContainer.addEventListener('mousedown', (e) => { 
        if (e.button === 0) { 
            state.isDragging = false; 
            isPanning = true; 
            dom.mapContainer.classList.add('grabbing'); 
            startPoint = { x: e.x, y: e.y }; 
        } 
    });
    document.addEventListener('mouseup', () => { 
        isPanning = false; 
        dom.mapContainer.classList.remove('grabbing'); 
        setTimeout(() => { state.isDragging = false; }, 50);
    });
    dom.mapContainer.addEventListener('mousemove', (e) => {
        const pt = dom.svg.createSVGPoint();
        pt.x = e.clientX; pt.y = e.clientY;
        const svgP = pt.matrixTransform(dom.svg.getScreenCTM().inverse());
        if (!('ontouchstart' in window)) {
             dom.coordsDisplay.textContent = `X: ${Math.round(svgP.x)}, Z: ${Math.round(svgP.y)}`;
        }
        if (!isPanning) return;
        if(Math.abs(e.x - startPoint.x) > 5 || Math.abs(e.y - startPoint.y) > 5) {
            state.isDragging = true;
        }
        const dx = (startPoint.x - e.x) * (state.viewBox.w / dom.mapContainer.clientWidth);
        const dy = (startPoint.y - e.y) * (state.viewBox.h / dom.mapContainer.clientHeight);
        setViewBox(state.viewBox.x + dx, state.viewBox.y + dy, state.viewBox.w, state.viewBox.h);
        startPoint = { x: e.x, y: e.y };
    });
    dom.mapContainer.addEventListener('wheel', (e) => { e.preventDefault(); const dw = state.viewBox.w * -Math.sign(e.deltaY) * 0.1; const dx = dw * e.offsetX / dom.mapContainer.clientWidth; const dy = (dw / state.initialViewBox.w * state.initialViewBox.h) * e.offsetY / dom.mapContainer.clientHeight; setViewBox(state.viewBox.x + dx, state.viewBox.y + dy, state.viewBox.w - dw, state.viewBox.h - (dw / state.initialViewBox.w * state.initialViewBox.h)); }, { passive: false });
    dom.mapContainer.addEventListener('touchstart', (e) => {
        state.isDragging = false;
        if (e.touches.length === 1) {
            touchPanning = true;
            startPoint = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        } else if (e.touches.length >= 2) {
            pinchZooming = true;
            touchPanning = false;
            lastTouchDistance = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        }
    }, { passive: true });
    dom.mapContainer.addEventListener('touchmove', (e) => {
        if(e.touches.length > 0 && startPoint.x && (Math.abs(e.touches[0].clientX - startPoint.x) > 5 || Math.abs(e.touches[0].clientY - startPoint.y) > 5)) {
            state.isDragging = true; 
        }
        if (touchPanning && e.touches.length === 1) {
            const dx = (startPoint.x - e.touches[0].clientX) * (state.viewBox.w / dom.mapContainer.clientWidth);
            const dy = (startPoint.y - e.touches[0].clientY) * (state.viewBox.h / dom.mapContainer.clientHeight);
            setViewBox(state.viewBox.x + dx, state.viewBox.y + dy, state.viewBox.w, state.viewBox.h);
            startPoint = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        } else if (pinchZooming && e.touches.length >= 2) {
            const newDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
            const scale = lastTouchDistance / newDist;
            const w = state.viewBox.w * scale;
            const { left, top } = dom.mapContainer.getBoundingClientRect();
            const centerX = ((e.touches[0].clientX + e.touches[1].clientX) / 2) - left;
            const centerY = ((e.touches[0].clientY + e.touches[1].clientY) / 2) - top;
            const dx = (state.viewBox.w - w) * (centerX / dom.mapContainer.clientWidth);
            const dy = (state.viewBox.h - (w / state.initialViewBox.w * state.initialViewBox.h)) * (centerY / dom.mapContainer.clientHeight);
            setViewBox(state.viewBox.x + dx, state.viewBox.y + dy, w, state.viewBox.h * scale);
            lastTouchDistance = newDist;
        }
    }, { passive: true });
    dom.mapContainer.addEventListener('touchend', (e) => {
        touchPanning = false;
        pinchZooming = false;
        setTimeout(() => { state.isDragging = false; }, 50);
    });
}

function setupMapControls() {
    document.getElementById('zoom-in').addEventListener('click', () => { const dw = state.viewBox.w * -0.2; setViewBox(state.viewBox.x - dw / 2, state.viewBox.y - (dw / state.initialViewBox.w * state.initialViewBox.h) / 2, state.viewBox.w + dw, state.viewBox.h + (dw / state.initialViewBox.w * state.initialViewBox.h)); });
    document.getElementById('zoom-out').addEventListener('click', () => { const dw = state.viewBox.w * 0.2; setViewBox(state.viewBox.x - dw / 2, state.viewBox.y - (dw / state.initialViewBox.w * state.initialViewBox.h) / 2, state.viewBox.w + dw, state.viewBox.h + (dw / state.initialViewBox.w * state.initialViewBox.h)); });
    document.getElementById('reset-view').addEventListener('click', () => setViewBox(state.initialViewBox.x, state.initialViewBox.y, state.initialViewBox.w, state.initialViewBox.h));
    
    document.getElementById('toggle-plots').addEventListener('click', () => toggleLayer('plots'));
    document.getElementById('toggle-streets').addEventListener('click', () => toggleLayer('streets'));
    document.getElementById('toggle-districts').addEventListener('click', () => toggleLayer('districts'));
    document.getElementById('toggle-merged').addEventListener('click', () => toggleLayer('merged'));
    document.getElementById('toggle-metro').addEventListener('click', () => toggleLayer('metro'));
    document.getElementById('toggle-network').addEventListener('click', () => toggleLayer('network'));
}

function toggleLayer(layerId) {
    const layer = document.getElementById(`${layerId}-layer`);
    const button = document.getElementById(`toggle-${layerId}`);
    const isHidden = layer.classList.toggle('hidden');
    button.classList.toggle('active', !isHidden);
    if (layerId === 'network') networkVisible = !isHidden;
    if (layerId === 'metro') document.getElementById('metro-legend')?.classList.toggle('hidden', isHidden);
}

export function dimOtherPlots(plotsToShow = []) {
    dom.svg.querySelectorAll('.plot-rect.dimmed').forEach(rect => rect.classList.remove('dimmed'));
    if (plotsToShow.length === 0) return;
    const plotNamesToShow = new Set(plotsToShow.map(p => p.name));
    dom.svg.querySelectorAll('.plot-rect').forEach(rect => {
        const g = rect.parentElement;
        if (g && g.dataset && !plotNamesToShow.has(g.dataset.plotName)) {
            rect.classList.add('dimmed');
        }
    });
}

export function highlightDistrict(districtName) {
    dom.svg.querySelectorAll('.plot-rect').forEach(rect => {
        const g = rect.parentElement;
        const plot = appData.allPlots.find(p => p.name === g.dataset.plotName);
        if (plot && plot.district !== districtName) rect.classList.add('dimmed');
    });
}

export function clearHighlight() {
    dom.svg.querySelectorAll('.plot-rect.dimmed').forEach(rect => rect.classList.remove('dimmed'));
    dom.svg.querySelectorAll('.plot-rect.highlighted').forEach(rect => rect.classList.remove('highlighted'));
}

export function highlightPlots(plotIds) {
    clearHighlight();
    plotIds.forEach(id => {
        const plotElement = dom.svg.querySelector(`g[data-plot-id='${id}'] .plot-rect`);
        if (plotElement) plotElement.classList.add('highlighted');
    });
}

