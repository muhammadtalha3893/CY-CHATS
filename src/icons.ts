export const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] || c);

// Tilted pocket-clock illustration recoloured purely via CSS custom properties (--clock-*)
export function clock(size = 220): string {
  return `
<svg class="clockmotif" width="${size}" height="${size}" viewBox="0 0 200 200" fill="none" aria-hidden="true" style="transform:rotate(-7deg)">
  <circle class="spin-orbit" cx="100" cy="100" r="92" style="stroke:var(--clock-orbit)" stroke-width="1" stroke-dasharray="3 7" opacity=".7"/>
  <ellipse cx="100" cy="100" rx="88" ry="54" style="stroke:var(--clock-ellipse)" stroke-width="1" opacity=".55" transform="rotate(28 100 100)"/>
  <ellipse cx="100" cy="100" rx="88" ry="54" style="stroke:var(--clock-ellipse)" stroke-width="1" opacity=".55" transform="rotate(-32 100 100)"/>
  <circle cx="100" cy="100" r="62" style="fill:var(--clock-face)"/>
  <circle cx="100" cy="100" r="62" style="stroke:var(--clock-rim)" stroke-width="5"/>
  <circle cx="100" cy="100" r="54" style="stroke:var(--clock-dash)" stroke-width="1.4" stroke-dasharray="2 5"/>
  <rect x="92" y="30" width="16" height="9" rx="3" style="fill:var(--clock-crown)"/>
  <line x1="100" y1="100" x2="100" y2="66" style="stroke:var(--clock-hand)" stroke-width="3.4" stroke-linecap="round"/>
  <line x1="100" y1="100" x2="126" y2="112" style="stroke:var(--clock-hand)" stroke-width="3.4" stroke-linecap="round"/>
  <line class="sec-hand" x1="100" y1="112" x2="100" y2="54" style="stroke:var(--clock-sec)" stroke-width="1.6" stroke-linecap="round"/>
  <circle cx="100" cy="100" r="4.2" style="fill:var(--clock-hand)"/>
  <g transform="translate(140 138)">
    <circle cx="0" cy="0" r="17" style="fill:var(--clock-badge-bg)"/>
    <path d="M-7 1 L-2 6 L8 -6" style="stroke:var(--clock-badge-fg)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
  </g>
</svg>`;
}

export function wordmark(): string {
  return `<span class="wordmark"><span class="cmark">C</span>CY-CHATS<sup>®</sup></span>`;
}

export function ico(name: string): string {
  const p: Record<string, string> = {
    check: '<path d="M4 10.5l4 4 8-9"/>',
    lock: '<rect x="4.5" y="9" width="11" height="8" rx="2"/><path d="M7 9V6.5a3 3 0 016 0V9"/>',
    shield: '<path d="M10 2.5l6 2.5v4.5c0 4-2.6 6.6-6 8-3.4-1.4-6-4-6-8V5l6-2.5z"/>',
    key: '<circle cx="7" cy="13" r="3.2"/><path d="M9.3 11L17 3.3M14 6l2 2M12.4 7.6l1.6 1.6"/>',
    info: '<circle cx="10" cy="10" r="7.5"/><path d="M10 9v5M10 6.2v.2"/>',
    warn: '<path d="M10 3l7.5 13H2.5L10 3z"/><path d="M10 8.5v3.5M10 14v.2"/>',
    arrow: '<path d="M5 10h10M11 6l4 4-4 4"/>',
    reply: '<path d="M9 5L4 10l5 5M4 10h7a5 5 0 015 5"/>',
    refresh: '<path d="M15.5 6.5A6 6 0 104 10M15.5 4v2.5H13"/>',
    copy: '<rect x="7" y="7" width="9" height="9" rx="2"/><path d="M4 12.5V4.5a1.5 1.5 0 011.5-1.5H12"/>',
    eye: '<path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z"/><circle cx="10" cy="10" r="2.3"/>',
    x: '<path d="M5 5l10 10M15 5L5 15"/>',
    user: '<circle cx="10" cy="7" r="3.2"/><path d="M4 16.5a6 6 0 0112 0"/>',
    bolt: '<path d="M11 2L4 11h5l-1 7 7-9h-5l1-7z"/>',
    clockm: '<circle cx="10" cy="10" r="7.5"/><path d="M10 5.5V10l3 2"/>',
    moon: '<path d="M15.8 12.6A6.5 6.5 0 017.4 4.2a6.5 6.5 0 108.4 8.4z"/>',
    sun: '<circle cx="10" cy="10" r="3.5"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4"/>',
    mail: '<rect x="2.5" y="4.5" width="15" height="11" rx="2"/><path d="M3 5.5l7 5 7-5"/>',
    smile: '<circle cx="10" cy="10" r="7.5"/><path d="M7 11.8c.8 1.2 2 1.7 3 1.7s2.2-.5 3-1.7"/><circle cx="7.5" cy="8.2" r=".7" fill="currentColor"/><circle cx="12.5" cy="8.2" r=".7" fill="currentColor"/>',
    edit: '<path d="M12.8 3.6l3.6 3.6L6.6 17H3v-3.6l9.8-9.8z"/><path d="M11 5.4l3.6 3.6"/>',
    archive: '<rect x="2.5" y="3.5" width="15" height="3.5" rx="1"/><path d="M4 7v8.5a1.5 1.5 0 001.5 1.5h9a1.5 1.5 0 001.5-1.5V7"/><path d="M8.2 10.8h3.6"/>',
    trash: '<path d="M3.5 5.5h13M7.5 5.5V3.8a1 1 0 011-1h3a1 1 0 011 1v1.7M5.5 5.5l.8 10.5a1.5 1.5 0 001.5 1.4h4.4a1.5 1.5 0 001.5-1.4l.8-10.5"/>',
    bell: '<path d="M10 3a4.5 4.5 0 00-4.5 4.5c0 4.2-1.8 5.5-1.8 5.5h12.6s-1.8-1.3-1.8-5.5A4.5 4.5 0 0010 3z"/><path d="M8.5 15.5a1.8 1.8 0 003 0"/>',
    paperclip: '<path d="M14.5 9.5l-5.6 5.6a3.5 3.5 0 01-5-5l6.2-6.2a2.3 2.3 0 013.2 3.2l-6 6a1.1 1.1 0 01-1.6-1.6l5.3-5.3"/>',
    phone: '<path d="M4.2 3.5h2.6l1.2 3-1.6 1.2a10.5 10.5 0 005.9 5.9l1.2-1.6 3 1.2v2.6a1.5 1.5 0 01-1.6 1.5A13.5 13.5 0 012.7 5.1 1.5 1.5 0 014.2 3.5z"/>',
    video: '<rect x="2.5" y="5" width="10.5" height="10" rx="2"/><path d="M13 8.5l4.5-2.5v8L13 11.5z"/>',
  };
  return `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p[name] || ''}</svg>`;
}

export function countdownRing(id: string): string {
  return `<svg class="ring" id="${id}" width="46" height="46" viewBox="0 0 46 46" aria-hidden="true">
  <circle class="track" cx="23" cy="23" r="19" fill="none" stroke-width="4"/>
  <circle class="prog" cx="23" cy="23" r="19" fill="none" stroke-width="4" stroke-dasharray="119.4" stroke-dashoffset="0" transform="rotate(-90 23 23)"/>
</svg>`;
}

export function initialsFromIdentity(name?: string | null, email?: string | null): string {
  const source = (name || email || '?').trim();
  const parts = source.split(/[\s._@-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function formatShortTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function formatShortDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return iso;
  }
}
