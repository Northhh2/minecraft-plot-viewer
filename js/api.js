import { API_BASE } from './config.js';
import { authHeaders, getToken } from './auth.js';

// Loads app data from the Worker API.
export async function loadAppData() {
    try {
        const [res, metroRes, networkRes] = await Promise.all([
            fetch(`${API_BASE}/api/snapshot`, { headers: authHeaders(getToken()) }),
            // Revalidate: an admin's import or edit must show up on the reload that follows it, not 30 s later.
            fetch(`${API_BASE}/api/metro`, { cache: 'no-cache' }).catch(() => null),
            fetch(`${API_BASE}/api/network`).catch(() => null)
        ]);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const appData = snapshotToAppData(await res.json());
        // The metro is optional: a failure here must not take the rest of the portal down.
        appData.metro = metroRes?.ok ? await metroRes.json().catch(() => null) : null;
        if (!appData.metro) appData.metro = { palette: [], stations: [], lines: [] };
        // Magenta network coverage is optional too.
        appData.network = networkRes?.ok ? await networkRes.json().catch(() => null) : null;
        if (!appData.network?.towers) appData.network = { towers: [] };
        return appData;
    } catch (error) {
        console.error("Błąd podczas pobierania danych z API:", error);
        return null;
    }
}

// Maps a gov-land snapshot (schema/gov-land.schema.json) onto the shape the UI already consumes.
export function snapshotToAppData(s) {
    const byId = list => new Map(list.map(x => [x.id, x]));
    const zoning = byId(s.zoningTypes), districts = byId(s.districts), streetsById = byId(s.streets), sectors = byId(s.sectors ?? []);
    const citizens = new Map(s.citizens.map(c => [c.number, c]));
    const companies = new Map(s.companies.map(c => [c.number, c]));
    const TREASURY = 'Skarb Miasta';
    const ownerName = ref => ref ? ((ref.kind === 'citizen' ? citizens : companies).get(ref.number)?.name ?? TREASURY) : TREASURY;
    const plotNames = new Map(s.plots.map(p => [p.id, p.name]));

    const allTransactions = s.ownershipHistory.map(o => ({
        plotName: plotNames.get(o.plotId),
        newOwner: ownerName(o.newOwner),
        transactionValue: o.transactionValue ?? '',
        date: String(o.transactionDay ?? ''),
        type: o.transactionType ?? '',
        paymentStatus: o.paymentStatus ?? null,
        paid: o.paid
    }));

    const allPlots = s.plots.map(p => ({
        id: String(p.id),
        name: p.name,
        // Full plot identifier: <sector>/<sequence number>. The sector is assigned by the portal from the coordinates.
        sector: sectors.get(p.sectorId)?.name ?? '',
        fullId: p.id < 0 ? 'oczekuje na numer z gry' : `${sectors.get(p.sectorId)?.name ?? '?'}/${p.id}`,
        type: zoning.get(p.zoningTypeId)?.name ?? '',
        // The game may store corners in any order: normalise so x1<=x2 and z1<=z2 (the map draws from x1,z1).
        x1: Math.min(p.x1, p.x2), z1: Math.min(p.z1, p.z2), x2: Math.max(p.x1, p.x2), z2: Math.max(p.z1, p.z2),
        width: Math.abs(p.x2 - p.x1) + 1, height: Math.abs(p.z2 - p.z1) + 1,
        area: String(p.area), value: String(p.value),
        owner: TREASURY, status: 'owned', planned: !!p.planned,
        district: districts.get(p.districtId)?.name ?? '',
        street: streetsById.get(p.streetId)?.name ?? '',
        buildingNumber: p.buildingNumber ?? '',
        history: [],
        // Editor metadata (API mode only)
        dbId: p.id, version: p.version, zoningTypeId: p.zoningTypeId, districtId: p.districtId, streetId: p.streetId
    }));
    updatePlotOwners(allPlots, allTransactions);
    // The plot record's own owner (kept in step with the game) is authoritative; the transaction log only fills in
    // when the record has none. A plot that has an owner is never "in the middle of a change of ownership".
    const ownerByPlot = new Map(s.plots.map(p => [String(p.id), p.owner]));
    allPlots.forEach(pl => {
        const ref = ownerByPlot.get(pl.id);
        if (ref) { pl.owner = ownerName(ref); pl.ownerRef = ref; pl.status = 'owned'; }
    });

    const allLocals = s.units.map(u => {
        const plot = allPlots.find(p => p.id === String(u.plotId));
        return {
            id: String(u.id), dbId: u.id, tenantRef: u.tenant ?? null, plotName: plot?.name ?? '',
            street: plot?.street ?? '', building: plot?.buildingNumber ?? '',
            klatka: u.stairwell ?? '', localNum: u.unitNumber ?? '', floor: u.floor ?? '',
            area: u.area, beds: u.bedCount, workplaces: u.workplaceCount,
            tenant: u.tenant ? ownerName(u.tenant) : (u.tenantLabel ?? '')
        };
    });

    // Never expose PIN data to the client; login moves to the API in a later stage.
    const allOwners = [
        ...s.citizens.map(c => ({
            name: c.name, type: 'fizyczna', photo: c.photoUrl ?? '', identifier: c.identityNumber ?? '', age: c.age ?? '',
            profession: c.profession ?? '', legalForm: '', pin: '', staff: !!c.official,
            ref: { kind: 'citizen', number: c.number }
        })),
        ...s.companies.map(c => ({
            name: c.name, type: 'prawna', photo: c.photoUrl ?? '', identifier: c.govNumber ?? '', age: '',
            profession: '', legalForm: c.legalForm ?? '', pin: '', staff: false,
            ref: { kind: 'company', number: c.number, govNumber: c.govNumber ?? null }
        }))
    ];

    const lotteryHistory = s.lottery.map(l => ({
        id: l.id, plotName: plotNames.get(l.plotId), winner: ownerName(l.winner),
        amount: l.amount ?? '', checkNumber: l.checkNumber ?? '', paid: l.paid
    }));

    const mergedPlots = processMergedPlots(
        s.merges.map(m => ({ plot1: plotNames.get(m.mainPlotId), plot2: plotNames.get(m.mergingPlotId) })),
        allPlots
    );

    const streets = s.streets.map(st => ({
        id: st.id, name: st.name, x1: Math.min(st.x1, st.x2), z1: Math.min(st.z1, st.z2),
        width: Math.abs(st.x2 - st.x1) + 1, height: Math.abs(st.z2 - st.z1) + 1,
        planned: !!st.planned, proposedName: st.proposedName ?? null
    }));

    return {
        mergeRecords: s.merges.map(m => ({ id: m.id, mainName: plotNames.get(m.mainPlotId), mergingName: plotNames.get(m.mergingPlotId) })),
        allPlots, allLocals, allOwners, allTransactions, mergedPlots, streets, settings: s.settings, lotteryHistory,
        districts: s.districts, zoningTypes: s.zoningTypes
    };
}

function updatePlotOwners(allPlots, allTransactions) {
    const transactionsByPlot = {};
    allTransactions.forEach(t => {
        if (t.plotName) {
            if (!transactionsByPlot[t.plotName]) transactionsByPlot[t.plotName] = [];
            transactionsByPlot[t.plotName].push(t);
        }
    });

    for (const plotName in transactionsByPlot) {
        transactionsByPlot[plotName].sort((a, b) => (parseInt(a.date, 10) || 0) - (parseInt(b.date, 10) || 0));
    }
    
    allPlots.forEach(plot => {
        const plotTransactions = transactionsByPlot[plot.name];
        if (plotTransactions && plotTransactions.length > 0) {
            plot.history = plotTransactions;
            
            const lastTransaction = plotTransactions[plotTransactions.length - 1];
            const lastPaidTransaction = [...plotTransactions].reverse().find(t => t.paid);

            plot.owner = lastPaidTransaction ? lastPaidTransaction.newOwner : 'Skarb Miasta';
            plot.status = (lastTransaction && !lastTransaction.paid) ? 'pending' : 'owned';
        }
    });
}

function processMergedPlots(connections, allPlots) {
    const adj = new Map();
    connections.forEach(({ plot1, plot2 }) => {
        if (!adj.has(plot1)) adj.set(plot1, []);
        if (!adj.has(plot2)) adj.set(plot2, []);
        adj.get(plot1).push(plot2);
        adj.get(plot2).push(plot1);
    });

    const visited = new Set();
    const groups = [];
    for (const plotId of adj.keys()) {
        if (!visited.has(plotId)) {
            const group = []; const stack = [plotId];
            visited.add(plotId);
            while (stack.length > 0) {
                const currentId = stack.pop();
                group.push(currentId);
                for (const neighbor of (adj.get(currentId) || [])) {
                    if (!visited.has(neighbor)) { visited.add(neighbor); stack.push(neighbor); }
                }
            }
            groups.push(group);
        }
    }
    return groups.map(group => {
        const plotsInGroup = group.map(id => allPlots.find(p => p.name === id)).filter(Boolean);
        if (plotsInGroup.length === 0) return null;
        const minX = Math.min(...plotsInGroup.map(p => p.x1));
        const maxX = Math.max(...plotsInGroup.map(p => p.x2));
        const minZ = Math.min(...plotsInGroup.map(p => p.z1));
        const maxZ = Math.max(...plotsInGroup.map(p => p.z2));
        const originalArea = plotsInGroup.reduce((sum, p) => sum + (parseInt(p.area) || 0), 0);
        return {
            plots: group, x1: minX, z1: minZ, x2: maxX, z2: maxZ,
            width: maxX - minX, height: maxZ - minZ, originalArea, mergedArea: (maxX - minX) * (maxZ - minZ)
        };
    }).filter(Boolean);
}

