/* Pure, local report identity and download-validation helpers. */
(() => {
  'use strict';
  const HOSTS = new Set(['freshtunes.ru', 'freshtunes.com']);
  const STORAGE = 'ftdl_state_v1';
  const clean = s => String(s ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const fold = s => clean(s).toLocaleLowerCase('ru').replace(/ё/g, 'е');
  function hash(s) {
    let h = 14695981039346656037n;
    for (const c of new TextEncoder().encode(s)) h = BigInt.asUintN(64, (h ^ BigInt(c)) * 1099511628211n);
    return h.toString(16).padStart(16, '0');
  }
  function isFinance(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && HOSTS.has(u.hostname) && /^\/ft\/finances\/?$/.test(u.pathname) && (!u.searchParams.get('tab') || u.searchParams.get('tab') === 'earnings');
    } catch { return false; }
  }
  function isFreshOrigin(url) {
    try {
      const u = new URL(url);
      const origin = new URL(u.origin);
      return origin.protocol === 'https:' && !origin.port && [...HOSTS].some(host => origin.hostname === host || origin.hostname.endsWith('.' + host));
    } catch { return false; }
  }
  function filenameOf(item) { return String(item?.filename || '').split(/[\\/]/).pop(); }
  function extension(item) { return (filenameOf(item).match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase(); }
  function downloadMatches(item, pending) {
    if (!pending || pending.downloadId != null || !item) return false;
    const time = Date.parse(item.startTime || '');
    if (Number.isFinite(time) && (time < pending.startedAt - 1000 || time > pending.deadline + 1000)) return false;
    // Reject unrelated downloads, including downloads from other sites.
    if (![item.url, item.finalUrl].some(isFreshOrigin) && !isFreshOrigin(item.referrer)) return false;
    const ext = extension(item);
    if (ext && ![pending.format, 'zip', 'crdownload', 'tmp'].includes(ext)) return false;
    const mime = String(item.mime || '').toLowerCase();
    if (/^(text\/html|application\/pdf|image\/|video\/|audio\/)/.test(mime)) return false;
    return true;
  }
  function completedReport(item, format) {
    return item?.state === 'complete' && item.exists !== false && !/^(text\/html|application\/pdf|image\/|video\/|audio\/)/i.test(String(item.mime || '')) && [format, 'zip'].includes(extension(item)) && Math.max(item.fileSize || 0, item.totalBytes || 0, item.bytesReceived || 0) > 0;
  }
  function reportRows(rows, page, namespace = 'default') {
    const tuples = rows.map(r => [r.platform, r.date, r.period, r.amount, r.invoice].map(clean));
    const signatures = tuples.map(t => JSON.stringify(t.map(fold)));
    const scope = hash(JSON.stringify([namespace, page || '?', signatures]));
    const counts = new Map(), ids = new Map();
    for (const row of rows) if (row.stableId) ids.set(row.stableId, (ids.get(row.stableId) || 0) + 1);
    return rows.map((r, i) => {
      const [platform, date, period, amount, invoice] = tuples[i];
      const signature = hash(signatures[i]);
      const ordinal = (counts.get(signature) || 0) + 1;
      counts.set(signature, ordinal);
      const stableId = r.stableId && ids.get(r.stableId) === 1 ? clean(r.stableId) : '';
      // The portal has visually identical rows. They must be distinct within a page.
      // Without a verified stable identifier, a changed page is intentionally ambiguous.
      const key = stableId ? 's:' + hash(JSON.stringify([namespace, stableId, signature])) : 'p:' + scope + ':' + signature + ':' + ordinal;
      return { key, scope, signature, ordinal, stableId, namespace, page: String(page || '?'), platform, date, period, amount, invoice };
    });
  }
  function statusOf(report, state) {
    if (state.pending?.report.key === report.key) return { status: state.pending.downloadId == null ? 'waiting' : 'downloading', pending: state.pending };
    const rec = state.records?.[report.key];
    if (rec) return rec;
    for (const old of Object.values(state.records || {})) {
      if (old.report?.namespace !== report.namespace || old.report?.signature !== report.signature) continue;
      if (!['downloaded', 'manual', 'uncertain', 'missing'].includes(old.status)) continue;
      if (old.report.scope === report.scope) continue;
      if (old.report.stableId && report.stableId && old.report.stableId !== report.stableId) continue;
      return { status: 'review', previous: old };
    }
    return { status: 'new' };
  }
  const api = { HOSTS, STORAGE, clean, fold, hash, isFinance, isFreshOrigin, filenameOf, extension, downloadMatches, completedReport, reportRows, statusOf };
  globalThis.FTDL = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
