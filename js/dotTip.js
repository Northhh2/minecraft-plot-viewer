// Tooltip for .status-dot bullets: one fixed-position element clamped to the viewport, so modals with overflow never clip it.
let tip = null;
function show(dot) {
    const text = dot.dataset.label;
    if (!text) return;
    if (!tip) { tip = document.createElement('div'); tip.className = 'dot-tip'; document.body.append(tip); }
    tip.textContent = text;
    tip.style.display = 'block';
    const r = dot.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    const left = Math.max(6, Math.min(window.innerWidth - w - 6, r.left + r.width / 2 - w / 2));
    const top = r.top - h - 8 < 6 ? r.bottom + 8 : r.top - h - 8;
    tip.style.left = `${left}px`; tip.style.top = `${top}px`;
}
const hide = () => { if (tip) tip.style.display = 'none'; };
document.addEventListener('mouseover', e => { const d = e.target.closest?.('.status-dot'); if (d) show(d); });
document.addEventListener('mouseout', e => { if (e.target.closest?.('.status-dot')) hide(); });
document.addEventListener('focusin', e => { const d = e.target.closest?.('.status-dot'); if (d) show(d); });
document.addEventListener('focusout', hide);
