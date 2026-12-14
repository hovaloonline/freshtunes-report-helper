/* Only browser-initiated downloads are observed; no network or credential access. */
'use strict';
importScripts('shared.js');
const H = FTDL;
const ALARM = 'ftdl-pending-timeout';
let queue = Promise.resolve();
const serial = fn => { const task = queue.then(fn, fn); queue = task.catch(() => {}); return task; };
async function readState() {
  const x = (await chrome.storage.local.get(H.STORAGE))[H.STORAGE];
  return x && x.version === 1 ? x : { version: 1, records: {}, pending: null, namespace: 'default' };
}
async function saveState(s) { await chrome.storage.local.set({ [H.STORAGE]: s }); }
function makeRecord(p, status, extra = {}) {
  return { report: p.report, status, format: p.format, updatedAt: new Date().toISOString(), requestId: p.requestId, ...extra };
}
async function finish(s, status, extra = {}) {
  const p = s.pending;
  if (!p) return;
  const old = s.records[p.report.key];
  const previous = old && ['downloaded','manual','missing'].includes(old.status)
    ? {status:old.status,format:old.format||'',filename:old.filename||'',downloadId:old.downloadId??null,bytes:old.bytes??null,updatedAt:old.updatedAt}
    : old?.previousDownload;
  s.records[p.report.key] = makeRecord(p, status, previous ? {...extra,previousDownload:previous} : extra);
  s.pending = null;
  await saveState(s);
  await chrome.alarms.clear(ALARM);
}
async function checkPending(s) {
  const p = s.pending;
  if (!p) return s;
  if (p.downloadId != null) {
    const [item] = await chrome.downloads.search({ id: p.downloadId });
    if (item?.state === 'complete') {
      if (H.completedReport(item, p.format)) {
        await finish(s, 'downloaded', { downloadId: item.id, filename: H.filenameOf(item), bytes: Math.max(item.fileSize || 0, item.totalBytes || 0, item.bytesReceived || 0) });
      } else {
        await finish(s, 'uncertain', { downloadId: item.id, filename: H.filenameOf(item), reason: 'Браузер завершил загрузку, но формат, размер или наличие файла не подтверждены.' });
      }
      return s;
    }
    if (item?.state === 'interrupted') {
      await finish(s, 'failed', { downloadId: item.id, filename: H.filenameOf(item), reason: 'Загрузка прервана: ' + (item.error || 'причина не указана') });
      return s;
    }
  }
  if (Date.now() >= p.deadline) await finish(s, 'uncertain', { downloadId: p.downloadId, reason: p.downloadId == null ? 'Браузер не подтвердил начало скачивания. Проверьте загрузки перед повтором.' : 'Истекло время подтверждения завершения. Проверьте загрузки перед повтором.' });
  return s;
}
function validReport(r, namespace) {
  return r && typeof r.key === 'string' && /^(s:[a-f0-9]{16}|p:[a-f0-9]{16}:[a-f0-9]{16}:\d+)$/.test(r.key) && r.namespace === namespace && /^[a-f0-9]{16}$/.test(r.signature) && /^[a-f0-9]{16}$/.test(r.scope) && ['platform', 'date', 'period', 'amount', 'invoice', 'page'].every(k => typeof r[k] === 'string' && r[k].length <= 512) && typeof r.stableId === 'string' && r.stableId.length <= 512;
}
async function dispatch(m, sender) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab || !H.isFinance(sender.tab.url || sender.url)) throw Error('Разрешена только страница начислений FreshTunes.');
  const s = await checkPending(await readState());
  if (m.type === 'state') return { state: s };
  if (m.type === 'namespace') {
    if (s.pending) throw Error('Сначала завершите текущую загрузку.');
    const name = H.clean(m.name);
    if (!name || name.length > 64) throw Error('Укажите название профиля журнала (до 64 символов).');
    s.namespace = name;
    await saveState(s);
    return { state: s };
  }
  const r = m.report;
  if (!validReport(r, s.namespace)) throw Error('Не удалось однозначно определить строку отчёта. Обновите страницу.');
  if (m.type === 'show') {
    const rec = s.records[r.key];
    if (!Number.isInteger(rec?.downloadId)) throw Error('Файл не связан с загрузкой браузера.');
    const [item] = await chrome.downloads.search({ id: rec.downloadId });
    if (!item || item.exists === false || item.state !== 'complete') {
      if (rec.status === 'downloaded') { rec.status = 'missing'; rec.reason = 'Файл или запись о скачивании больше не найдены.'; await saveState(s); }
      throw Error('Файл не найден. Проверьте папку загрузок.');
    }
    await chrome.downloads.show(rec.downloadId);
    return { state: s };
  }
  if (s.pending) throw Error('Уже выполняется загрузка. Дождитесь её подтверждения.');
  if (m.type === 'manual') {
    s.records[r.key] = { report: r, status: 'manual', format: '', updatedAt: new Date().toISOString() };
    await saveState(s);
    return { state: s };
  }
  if (m.type === 'forget') {
    if (s.records[r.key]) { delete s.records[r.key]; await saveState(s); }
    return { state: s };
  }
  if (m.type === 'begin') {
    if (!['csv', 'xlsx'].includes(m.format)) throw Error('Неподдерживаемый формат.');
    const status = H.statusOf(r, s).status;
    if (m.repeat === true && m.confirmed !== true) throw Error('Повторная загрузка требует подтверждения.');
    if (['downloaded', 'manual'].includes(status) && !(m.repeat === true && m.confirmed === true)) throw Error('Этот отчёт уже отмечен скачанным.');
    if (status !== 'new' && m.confirmed !== true) throw Error('Требуется ручная сверка.');
    const now = Date.now();
    s.pending = { requestId: crypto.randomUUID(), report: r, format: m.format, tabId: sender.tab.id, startedAt: now, deadline: now + 45000, downloadId: null };
    await saveState(s);
    await chrome.alarms.create(ALARM, { when: s.pending.deadline });
    return { state: s, requestId: s.pending.requestId };
  }
  throw Error('Неизвестная команда.');
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  serial(() => dispatch(m || {}, sender)).then(x => reply({ ok: true, ...x }), e => reply({ ok: false, error: String(e.message || e) }));
  return true;
});
chrome.downloads.onCreated.addListener(item => {
  serial(async () => {
    const s = await checkPending(await readState());
    const p = s.pending;
    if (!H.downloadMatches(item, p)) return;
    p.downloadId = item.id;
    p.deadline = Date.now() + 600000;
    await saveState(s);
    await chrome.alarms.create(ALARM, { when: p.deadline });
    await checkPending(s);
  }).catch(console.error);
});
chrome.downloads.onChanged.addListener(delta => {
  serial(async () => {
    const s = await readState();
    if (s.pending?.downloadId === delta.id) await checkPending(s);
    if (delta.exists?.current === false) {
      let changed = false;
      for (const r of Object.values(s.records)) if (r.downloadId === delta.id && r.status === 'downloaded') { r.status = 'missing'; r.reason = 'Браузер сообщает, что файл удалён.'; changed = true; }
      if (changed) await saveState(s);
    }
  }).catch(console.error);
});
chrome.downloads.onErased.addListener(id => {
  serial(async () => {
    const s = await readState();
    // Removing the browser's history is not proof that the disk file was deleted.
    if (s.pending?.downloadId === id) { await finish(s, 'uncertain', { reason: 'Запись о текущей загрузке удалена из браузера.' }); }
  }).catch(console.error);
});
chrome.alarms.onAlarm.addListener(a => { if (a.name === ALARM) serial(async () => checkPending(await readState())).catch(console.error); });
chrome.runtime.onStartup.addListener(() => serial(async () => { const s = await checkPending(await readState()); if (s.pending) await chrome.alarms.create(ALARM, { when: s.pending.deadline }); }).catch(console.error));
