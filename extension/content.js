/* FreshTunes page adapter. Only clicks existing report-download controls. */
(() => {
  'use strict';
  const H = FTDL;
  const norm = H.fold;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let state = { records: {}, pending: null, namespace: 'default' };
  let model = null, panel = null, batch = null, stopRequested = false, scanTimer = null;
  let lastStable = null, candidate = null, stableSince = 0, navigation = null, compact = true;
  let rowsStamp = '', pagerStamp = '', journalStamp = '';
  let loadNotice = '', resizeObserver = null;
  let stateReady = false, stateLoading = false;
  let busy = false, message = '', tone = '', journalOpen = false, selectedFormat = 'csv';
  const els = {};
  const button = (label, action, cls = '') => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.dataset.ftdlAction = action;
    if (cls) b.className = cls; return b;
  };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const labels = {
    new: 'Не скачан', downloaded: 'Скачано', manual: 'Отмечено вручную', waiting: 'Ожидание файла',
    downloading: 'Скачивается', uncertain: 'Не подтверждено', failed: 'Ошибка загрузки',
    review: 'Требуется сверка', missing: 'Файл не найден'
  };
  async function rpc(type, args = {}) {
    const result = await chrome.runtime.sendMessage({ type, ...args });
    if (!result?.ok) throw Error(result?.error || 'Нет ответа от расширения. Обновите страницу.');
    if (result.state) { state = result.state; stateReady = true; render(); }
    return result;
  }
  function tell(text, kind = '') { message = text; tone = kind; if (els.message) { els.message.textContent = text; els.message.dataset.tone = kind; } }
  const visible = n => !!n && n.isConnected && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden' && getComputedStyle(n).display !== 'none';
  function controlName(n) { return norm(n.getAttribute('aria-label') || n.textContent || n.getAttribute('title')); }
  function own(n) { const e=n instanceof Element?n:n?.parentElement; return !!e?.closest('#ftdl-panel, [data-ftdl-controls]'); }
  function nativeButton(row) {
    const hits = [...row.querySelectorAll('button, [role="button"]')].filter(n => !own(n) && controlName(n) === 'скачать' && !n.disabled && n.getAttribute('aria-disabled') !== 'true');
    return hits.length === 1 ? hits[0] : null;
  }
  function financeTable() {
    if (!H.isFinance(location.href)) return null;
    const hits = [...document.querySelectorAll('table')].filter(t => {
      if (own(t) || !visible(t)) return false;
      const a = [...t.querySelectorAll('thead th, thead [role="columnheader"]')];
      const names = (a.length ? a : [...t.querySelectorAll('th')]).map(n => norm(n.textContent));
      return ['платформа', 'дата', 'отчетный период', 'сумма', 'инвойс'].every(x => names.includes(x));
    });
    return hits.length === 1 ? hits[0] : null;
  }
  // Recognize only the native earnings-table paginator. Never click arbitrary links.
  const pageButton = n => {
    const label=norm(n.getAttribute('aria-label') || '');
    const m=label.match(/^(?:page|страница)\s+(\d+)(?:\s+is your current page)?$/u);
    const current=n.getAttribute('aria-current')==='page'||label.includes('current page')||label.includes('текущая страница');
    const number=m?.[1]||(current&&(label.match(/\d+/)||norm(n.textContent).match(/^\d+$/))?.[0]);
    if(number)return {page:String(Number(number)),current,element:n};
    if(label==='next page'||label==='следующая страница')return {direction:1,element:n};
    if(label==='previous page'||label==='предыдущая страница')return {direction:-1,element:n};
    return null;
  };
  function nativePaging(table) {
    for(let root=table.parentElement;root;root=root.parentElement){
      const items=[...root.querySelectorAll('button,a,[role="button"]')].filter(n=>!own(n)&&visible(n)).map(pageButton).filter(Boolean);
      const current=items.filter(x=>x.current&&x.page);
      if(current.length===1){
        const numbers=items.filter(x=>x.page), seen=new Set(numbers.map(x=>x.page));
        if(numbers.length===seen.size&&items.filter(x=>x.direction===1).length<=1&&items.filter(x=>x.direction===-1).length<=1){
          return {page:current[0].page,items};
        }
      }
      if(root===document.body)break;
    }
    return {page:'?',items:[]};
  }
  function snapshot() {
    const table = financeTable(); if (!table || table.closest('[aria-busy="true"]')) return null;
    const rows = [...table.rows].filter(row => {
      const c = row.cells;
      return c.length >= 6 && ![...c].some(x => x.tagName === 'TH') && nativeButton(row);
    });
    const raw = rows.map(row => {
      const c = row.cells;
      // Explicit report identifiers only. Positional row keys are not trusted.
      const stableId = ['data-report-id','data-earning-id','data-accrual-id'].map(k => row.getAttribute(k) || nativeButton(row)?.getAttribute(k)).find(Boolean) || '';
      return { platform: c[0].textContent, date: c[1].textContent, period: c[2].textContent, amount: c[3].textContent, invoice: c[4].textContent, stableId };
    });
    const paging=nativePaging(table);
    const reports = H.reportRows(raw,paging.page,state.namespace);
    const dataKey=H.hash(JSON.stringify(reports.map(r=>[r.signature,r.stableId,r.ordinal])));
    return {table,rows,reports,paging,dataKey,scope:reports[0]?.scope||H.hash(state.namespace+':empty:'+paging.page),page:paging.page};
  }
  // Our screen belongs to document.body, not the React/Chakra table subtree.
  function ensurePanel() {
    if(panel?.isConnected)return;
    rowsStamp='';pagerStamp='';journalStamp='';
    panel=el('section','ftdl-panel ftdl-full');panel.id='ftdl-panel';panel.setAttribute('aria-label','Помощник загрузки отчётов');
    const top=el('div','ftdl-top');
    const head=el('div','ftdl-heading');head.append(el('strong','','FreshTunes · отчёты 1.0.3'));
    els.toggle=button('Обычный вид','toggle','ftdl-small');
    els.profile=button('Профиль журнала','profile','ftdl-small');
    const topActions=el('div','ftdl-top-actions');topActions.append(els.profile,els.toggle);top.append(head,topActions);
    const bar=el('div','ftdl-toolbar');
    const format=el('select','ftdl-format');format.setAttribute('aria-label','Формат детализации');
    for(const [v,t] of [['csv','CSV'],['xlsx','XLSX']]){const o=el('option','',t);o.value=v;format.append(o);}
    format.value=selectedFormat;format.addEventListener('change',()=>{selectedFormat=format.value;});els.format=format;
    els.all=button('Скачать всё на странице','all','ftdl-primary');els.repeatAll=button('Скачать всё заново','repeat-all');els.repeatAll.title='Повторно скачать все отчёты текущей страницы, включая отмеченные';els.stop=button('Остановить','stop');els.refresh=button('Обновить статус','refresh');els.journalButton=button('Журнал','journal');
    els.summary=el('div','ftdl-summary');els.summary.setAttribute('aria-live','polite');
    bar.append(format,els.all,els.repeatAll,els.stop,els.refresh,els.journalButton,els.summary);
    els.progress=document.createElement('progress');els.progress.className='ftdl-progress';els.progress.max=1;els.progress.value=0;
    els.message=el('div','ftdl-message');els.message.setAttribute('role','status');
    const info=el('div','ftdl-info');info.append(els.progress,els.message);
    els.tableBox=el('div','ftdl-tablebox');els.tableBox.setAttribute('aria-label','Все отчёты текущей страницы');
    els.table=el('table','ftdl-table');
    const columns=el('colgroup');for(let i=0;i<7;i++)columns.append(el('col',''));
    const header=el('thead',''),tr=el('tr','');
    for(const t of ['Платформа','Дата','Отчётный период','Сумма','Инвойс','Статус','Действия']){const th=el('th','',t);th.scope='col';tr.append(th);}header.append(tr);
    els.tbody=el('tbody','');els.table.append(columns,header,els.tbody);
    els.empty=el('div','ftdl-empty','Загрузка таблицы FreshTunes…');els.tableBox.append(els.table,els.empty);
    const footer=el('div','ftdl-footer');els.pager=el('nav','ftdl-pager');els.pager.setAttribute('aria-label','Страницы отчётов');
    const note=el('span','ftdl-note','Файлы — в папке загрузок. Повторная загрузка — отдельная команда.');footer.append(els.pager,note);
    els.journal=el('div','ftdl-journal');els.journal.hidden=true;
    panel.append(top,bar,info,els.tableBox,footer,els.journal);
    panel.addEventListener('click',event=>{
      const b=event.target.closest('button[data-ftdl-action]');if(!b||!panel.contains(b)||b.disabled)return;
      const row=b.closest('[data-ftdl-report-key]');
      if(row){const report=model?.reports.find(r=>r.key===row.dataset.ftdlReportKey);if(report)handleRow(b.dataset.ftdlAction,report);return;}
      handlePanel(b.dataset.ftdlAction);
    });
    document.body.append(panel);
    panel.classList.toggle('ftdl-normal',!compact);els.toggle.textContent=compact?'Обычный вид':'Компактная таблица';
    resizeObserver?.disconnect();resizeObserver=new ResizeObserver(()=>fitRows());resizeObserver.observe(els.tableBox);
    tell(message,tone);
  }
  function fitRows(){
    if(!panel?.isConnected||!compact||!model?.reports.length)return;
    const available=els.tableBox.clientHeight-els.table.tHead.getBoundingClientRect().height-1;
    const h=Math.min(43,Math.max(23,Math.floor(available/model.reports.length)));
    if(els.table.style.getPropertyValue('--ftdl-row-height')!==h+'px')els.table.style.setProperty('--ftdl-row-height',h+'px');
  }
  function mountRows(){
    if(!model){if(rowsStamp!=='loading'){rowsStamp='loading';els.tbody.replaceChildren();}els.table.hidden=true;els.empty.hidden=false;els.empty.textContent=loadNotice||'Таблица FreshTunes обновляется…';return;}
    const stamp=model.scope+':'+model.reports.map(r=>r.key).join('|');
    els.table.hidden=!model.reports.length;els.empty.hidden=!!model.reports.length;
    if(!model.reports.length)els.empty.textContent='На этой странице нет доступных отчётов.';
    if(rowsStamp!==stamp){
      rowsStamp=stamp;const fragment=document.createDocumentFragment();
      for(const report of model.reports){
        const tr=el('tr','ftdl-data-row');tr.dataset.ftdlReportKey=report.key;
        for(const v of [report.platform,report.date,report.period,report.amount,report.invoice]){const td=el('td','ftdl-value',v);td.title=v;tr.append(td);}
        const status=el('td','ftdl-state-cell'),actions=el('td','ftdl-action-cell');tr.append(status,actions);fragment.append(tr);
      }
      els.tbody.replaceChildren(fragment);
    }
    for(const tr of els.tbody.rows){const report=model.reports.find(r=>r.key===tr.dataset.ftdlReportKey);if(report)renderRow(tr,report);}
    fitRows();
  }
  function renderRow(c, report) {
    const rec = H.statusOf(report, state); const locked = !stateReady || busy || !!state.pending || !!navigation || !model;
    const key = JSON.stringify([rec.status, rec.filename || '', rec.format || '', rec.reason || '', locked, rec.previous?.filename || '']);
    if (c.dataset.rendered === key) return; c.dataset.rendered=key;
    const shortLabels={manual:'Отмечено',waiting:'Ожидание',downloading:'Загрузка',uncertain:'Не подтверждено',failed:'Ошибка',review:'Сверка',missing:'Файл отсутствует'};
    const status = el('span','ftdl-badge', shortLabels[rec.status] || labels[rec.status] || rec.status); status.dataset.status=rec.status;
    if (rec.status==='downloaded') status.textContent += ' · ' + (rec.filename?.split('.').pop() || rec.format).toUpperCase();
    status.title = rec.reason || rec.filename || rec.previous?.filename || '';
    const actions=el('div','ftdl-row-actions');
    if (rec.status==='downloaded') { const b=button('Файл','show','ftdl-row-button');b.disabled=locked;actions.append(b); }
    else if (!['manual','waiting','downloading'].includes(rec.status)) {
      const b=button(rec.status==='new'?'Скачать':'Повторить','download','ftdl-row-button'); b.disabled=locked; actions.append(b);
    }
    if (['downloaded','manual'].includes(rec.status)) {
      const b=button('Повторить','repeat','ftdl-row-button');b.title='Скачать отчёт заново без сброса журнала';b.disabled=locked;actions.append(b);
    }
    if (['downloaded','manual','failed','uncertain','missing'].includes(rec.status)) {
      const b=button('Сброс','forget','ftdl-row-button'); b.disabled=locked; actions.append(b);
    }
    if (['new','review','failed','uncertain','missing'].includes(rec.status)) {
      const b=button('Отметить','manual','ftdl-row-button'); b.title='Отметить отчёт, который уже скачан вручную';b.disabled=locked; actions.append(b);
    }
    c.cells[5].replaceChildren(status);c.cells[6].replaceChildren(actions);
  }
  function renderJournal() {
    if (!els.journal) return;
    els.journal.hidden=!journalOpen; if(!journalOpen){journalStamp='';return;}
    const records=Object.values(state.records||{}).filter(x=>x.report.namespace===state.namespace).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const stamp=JSON.stringify([records,busy,!!state.pending]);if(journalStamp===stamp)return;journalStamp=stamp;
    const head=el('div','ftdl-journal-head'); head.append(el('strong','',`Журнал: ${records.length} записей`));
    const exp=button('Экспорт журнала CSV','export');exp.disabled=busy||!!state.pending;head.append(exp,button('Закрыть','journal'));
    const box=el('div','ftdl-journal-scroll');
    if(!records.length) box.append(el('p','ftdl-note','Записей пока нет.'));
    for(const r of records){
      const line=el('div','ftdl-journal-row');
      const desc=el('div','ftdl-journal-desc');desc.append(el('strong','',`${r.report.platform} · ${r.report.period}`),el('span','ftdl-note',`${r.report.date} · ${r.report.amount} · инвойс ${r.report.invoice}`),el('span','ftdl-note',[r.filename,r.reason].filter(Boolean).join(' · ')||new Date(r.updatedAt).toLocaleString('ru-RU')));
      if(r.previousDownload)desc.append(el('span','ftdl-note','Предыдущая отметка: '+(r.previousDownload.filename||labels[r.previousDownload.status]||r.previousDownload.status)));
      const badge=el('span','ftdl-badge',labels[r.status]||r.status);badge.dataset.status=r.status;line.append(desc,badge);box.append(line);
    }
    els.journal.replaceChildren(head,box);
  }
  function nativeEnabled(n){return n?.isConnected&&visible(n)&&!n.disabled&&n.getAttribute('aria-disabled')!=='true';}
  function renderPaging(){
    const locked=!model||busy||!!state.pending||!!navigation;
    const page=model?.page||navigation?.target||lastStable?.page||'?';
    const entries=model?.paging.items||[];
    const stamp=JSON.stringify([page,locked,entries.map(x=>[x.page,x.direction,x.current,!!nativeEnabled(x.element)])]);
    if(pagerStamp===stamp)return;pagerStamp=stamp;
    const box=document.createDocumentFragment();box.append(el('strong','ftdl-page-label',page==='?'?'Текущая страница':'Страница '+page));
    const prev=entries.find(x=>x.direction===-1),next=entries.find(x=>x.direction===1);
    if(prev){const b=button('Назад','page-prev');b.disabled=locked||!nativeEnabled(prev.element);box.append(b);}
    for(const x of entries.filter(x=>x.page)){
      const b=button(x.page,'page-'+x.page);b.setAttribute('aria-label','Страница '+x.page);if(x.current)b.setAttribute('aria-current','page');b.disabled=locked||x.current||!nativeEnabled(x.element);box.append(b);
    }
    if(next){const b=button('Далее','page-next');b.disabled=locked||!nativeEnabled(next.element);box.append(b);}
    els.pager.replaceChildren(box);
  }
  function render(){
    if(!panel?.isConnected)return;
    const statuses=(model?.reports||[]).map(r=>H.statusOf(r,state).status), count=x=>statuses.filter(s=>s===x).length;
    const done=count('downloaded'),manual=count('manual'),fresh=count('new'),review=count('review')+count('failed')+count('uncertain')+count('missing'),total=statuses.length;
    const text=model?`Страница ${model.page==='?'?'текущая':model.page} · ${done+manual} из ${total} отмечено · ${done} скачано · ${manual} вручную · ${fresh} осталось`+(review?` · ${review} требуют сверки`:''):'Обновление таблицы…';
    if(els.summary.textContent!==text)els.summary.textContent=text;
    els.progress.max=Math.max(1,total);els.progress.value=done+manual;
    const locked=!model||!stateReady||busy||!!state.pending||!!navigation;
    els.all.disabled=locked||!fresh;els.all.title=fresh?'Скачать новые отчёты':'Новых отчётов нет. Для восстановления файлов используйте «Скачать всё заново».';els.repeatAll.disabled=locked||!total;els.stop.disabled=!batch||stopRequested;els.format.disabled=locked;
    els.profile.disabled=locked;els.profile.textContent='Журнал: '+(state.namespace==='default'?'Основной':state.namespace);
    els.refresh.disabled=busy||!!state.pending;els.toggle.disabled=busy||!!state.pending;
    mountRows();renderPaging();renderJournal();
    if(state.pending&&!busy)tell('Есть незавершённая загрузка. Журнал обновится после ответа браузера.');
  }
  const replaced=(a,b)=>a.table!==b.table||a.rows.length!==b.rows.length||a.rows.some((r,i)=>r!==b.rows[i]);
  function resetCandidate(){candidate=null;stableSince=0;}
  function scan(){
    if(!H.isFinance(location.href)){
      resizeObserver?.disconnect();if(panel?.isConnected)panel.remove();panel=null;model=null;lastStable=null;navigation=null;resetCandidate();return;
    }
    ensurePanel();
    if(!stateReady&&!stateLoading){stateLoading=true;rpc('state').then(()=>{stateLoading=false;scheduleScan()}).catch(e=>{stateLoading=false;tell(e.message,'warning')});}
    const next=snapshot();
    if(!next){if(navigation)navigation.sawMissing=true;model=null;resetCandidate();loadNotice='Таблица FreshTunes обновляется…';render();return;}
    // Page labels can change before rows finish loading. Fail closed on ambiguous transitions.
    if(!navigation&&lastStable&&next.page!=='?'&&lastStable.page!=='?'&&next.page!==lastStable.page){
      navigation={target:next.page,from:lastStable,started:Date.now(),external:true};
    }
    if(navigation){
      const changed=next.dataKey!==navigation.from.dataKey||(navigation.sawMissing&&replaced(navigation.from,next));
      if(next.page!==navigation.target||!changed){
        model=null;resetCandidate();loadNotice='Переход на страницу '+navigation.target+'…';
        if(Date.now()-navigation.started>15000)loadNotice='Переход не подтверждён. Проверьте обычную страницу и обновите её. Загрузки остановлены.';
        render();return;
      }
    }
    if(model&&next.scope===model.scope&&!navigation){model=next;lastStable=next;render();return;}
    if(!candidate||candidate.scope!==next.scope||replaced(candidate,next)){candidate=next;stableSince=Date.now();model=null;loadNotice=navigation?'Переход на страницу '+navigation.target+'…':'Проверка таблицы…';render();return;}
    if(Date.now()-stableSince<400){model=null;render();return;}
    const arrived=!!navigation;model=next;lastStable=next;navigation=null;resetCandidate();loadNotice='';
    if(arrived)tell('Страница '+model.page+' загружена. Отметки восстановлены.','success');
    render();
  }
  function scheduleScan(){clearTimeout(scanTimer);scanTimer=setTimeout(scan,120);}
  function requestPage(action){
    if(!model||busy||state.pending||navigation)return;
    const current=snapshot();if(!current||current.scope!==model.scope){scheduleScan();return;}
    const entry=action==='page-prev'?current.paging.items.find(x=>x.direction===-1):action==='page-next'?current.paging.items.find(x=>x.direction===1):current.paging.items.find(x=>x.page===action.slice(5)&&!x.current);
    if(!entry||!nativeEnabled(entry.element))return;
    const target=entry.page||String(Number(current.page)+entry.direction);
    if(!/^\d+$/.test(target)||target===current.page||Number(target)<1)return;
    navigation={target,from:current,started:Date.now()};model=null;resetCandidate();loadNotice='Переход на страницу '+target+'…';journalOpen=false;tell(loadNotice);render();
    entry.element.click();scheduleScan();
  }
  // Chakra menus may be portalled outside the table and require a focused trigger.
  const menuSelector = 'button, a, [role="menuitem"], [role="option"], [role="button"], li[tabindex], .chakra-menu__menuitem';
  function formatLabel(n, format) {
    const expected = new Set(['детализация.'+format, 'детализация'+format, 'детализация('+format+')']);
    return [n.textContent, n.getAttribute('aria-label'), n.getAttribute('title')]
      .some(x => expected.has(norm(x).replace(/[\s\u200b\u200e\u200f\ufeff]+/gu, '')));
  }
  function findOption(format, trigger = null) {
    if (trigger?.getAttribute('aria-expanded') === 'false') return [];
    const roots = (trigger?.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)).filter(Boolean);
    const candidates = roots.length ? roots.flatMap(n => [...n.querySelectorAll(menuSelector)]) : [...document.querySelectorAll(menuSelector)];
    const hits = [...new Set(candidates)].filter(n => !own(n) && visible(n) && !n.closest('[hidden], [aria-hidden="true"]') && formatLabel(n, format) && !n.disabled && n.getAttribute('aria-disabled') !== 'true');
    return hits.filter(n=>!hits.some(x=>x!==n&&n.contains(x)));
  }
  async function openNativeMenu(native, format) {
    native.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
    native.focus({preventScroll:true});
    await wait(100);
    const keys = () => native.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', code:'ArrowDown', bubbles:true, cancelable:true, composed:true}));
    const click = () => native.click();
    const pointer = () => {
      const opts = {bubbles:true,cancelable:true,composed:true,button:0,buttons:1,pointerId:1,pointerType:'mouse',isPrimary:true};
      native.dispatchEvent(new PointerEvent('pointerdown',opts));
      native.dispatchEvent(new MouseEvent('mousedown',opts));
      native.dispatchEvent(new PointerEvent('pointerup',{...opts,buttons:0}));
      native.dispatchEvent(new MouseEvent('mouseup',{...opts,buttons:0}));
    };
    const isMenu = native.hasAttribute('aria-haspopup') || native.classList.contains('chakra-menu__menu-button');
    const actions = isMenu ? [keys,click,pointer] : [click,keys,pointer];
    for (const action of actions) {
      if (!native.isConnected || !visible(native)) throw Error('Кнопка скачивания исчезла.');
      // Do not toggle a menu which has already opened; allow its animation to finish.
      if (native.getAttribute('aria-expanded') !== 'true') action();
      for (let i=0;i<60;i++) {
        const options = findOption(format,native);
        if (options.length===1) return options[0];
        if (options.length>1) throw Error('Найдено несколько пунктов детализации. Пакет остановлен.');
        await wait(100);
        if (i>=7 && native.getAttribute('aria-expanded') !== 'true') break;
      }
      if (native.getAttribute('aria-expanded') === 'true') break;
      native.focus({preventScroll:true});
    }
    const opened=native.getAttribute('aria-expanded')==='true';
    throw Error(opened ? 'Меню открыто, но пункт «Детализация .'+format+'» не найден.' : 'Не удалось открыть меню «Скачать». Откройте его вручную для проверки или обновите страницу.');
  }
  function rowFor(report) {
    const m=snapshot();if(!m)return null;
    const i=m.reports.findIndex(r=>r.key===report.key);
    return i<0?null:{row:m.rows[i],report:m.reports[i],scope:m.scope};
  }
  async function downloadOne(report, format, confirmed=false, repeat=false) {
    await rpc('state');
    const current=H.statusOf(report,state);
    if(['downloaded','manual'].includes(current.status)&&!repeat)return 'skipped';
    if(repeat&&!confirmed)throw Error('Повторная загрузка требует подтверждения.');
    if(current.status!=='new'&&!confirmed)return 'review';
    if(state.pending)throw Error('Другая загрузка ещё не завершена.');
    const context=rowFor(report); if(!context)throw Error('Страница или фильтры изменились. Пакет остановлен.');
    const native=nativeButton(context.row);if(!native||!visible(native))throw Error('Штатная кнопка «Скачать» недоступна.');
    if(findOption('csv').length||findOption('xlsx').length)throw Error('Закройте открытое меню FreshTunes и повторите.');
    let option=await openNativeMenu(native,format);
    if(!rowFor(report))throw Error('Таблица изменилась перед скачиванием.');
    const begin=await rpc('begin',{report,format,confirmed,repeat});
    const ready=findOption(format,native);
    if(ready.length!==1)throw Error('Меню закрылось до запуска. Состояние будет проверено в журнале.');
    option=ready[0];
    tell(`Скачивается: ${report.platform} · ${report.period} (${format.toUpperCase()})`);
    option.click();
    // Let the service worker confirm the exact browser download; never count just a click.
    for(;;){
      await wait(750);await rpc('state');
      if(state.pending?.requestId===begin.requestId)continue;
      const rec=state.records[report.key];
      if(rec?.status==='downloaded'&&rec.requestId===begin.requestId){tell(`Скачан: ${rec.filename}`,'success');return 'downloaded';}
      throw Error(rec?.reason||'Загрузка не подтверждена. Проверьте журнал.');
    }
  }
  async function runBatch(repeat=false) {
    if(!stateReady||busy||state.pending)return;
    scan(); if(!model||navigation)return;
    const reports=model.reports.slice(), scope=model.scope, format=selectedFormat;
    if(!reports.length)return;
    if(repeat&&!confirm('Повторно скачать все '+reports.length+' отчётов текущей страницы в формате '+format.toUpperCase()+'? Уже имеющиеся файлы могут получить копии. Журнал не очищается.'))return;
    batch={scope, total:reports.length};busy=true;stopRequested=false;render();
    let n=0,skip=0,review=0;
    try{
      for(const report of reports){
        if(stopRequested)break;
        const cur=snapshot();if(!cur||cur.scope!==scope)throw Error('Страница или фильтры изменились. Пакет остановлен.');
        const r=await downloadOne(report,format,repeat,repeat);
        if(r==='downloaded')n++;else if(r==='skipped')skip++;else review++;
        if(r==='downloaded')await wait(400);
      }
      tell(`${stopRequested?'Остановлено':'Страница обработана'}: скачано ${n}, пропущено ранее отмеченных ${skip}, требуют сверки ${review}.`,review?'warning':'success');
    }catch(e){tell(`Пакет остановлен: ${e.message} Скачано в этом проходе: ${n}.`,'warning');}
    finally{busy=false;batch=null;stopRequested=false;scan();}
  }
  async function handleRow(action, report) {
    if(action==='show'){
      try{await rpc('show',{report});}catch(e){tell(e.message,'warning');}
      return;
    }
    if(!stateReady||busy||state.pending)return;
    busy=true;render();
    try{
      if(action==='manual'){
        if(!confirm(`Отметить «${report.platform} · ${report.period}» как уже скачанный вручную?`))return;
        await rpc('manual',{report});tell('Отчёт отмечен вручную.','success');
      }else if(action==='forget'){
        if(!confirm('Снять отметку с отчёта? Скачанный файл останется на диске. При новой загрузке возможен дубль.'))return;
        await rpc('forget',{report});tell('Отметка снята.');
      }else if(action==='repeat'){
        if(!confirm('Скачать отчёт «'+report.platform+' · '+report.period+'» заново? Уже имеющийся файл может получить копию.'))return;
        await downloadOne(report,selectedFormat,true,true);
      }else if(action==='download'){
        const st=H.statusOf(report,state).status;
        const confirmed=st==='new'||confirm('Отчёт требует сверки. Возможно, он уже скачан. Продолжить загрузку?');
        if(!confirmed)return;
        await downloadOne(report,selectedFormat,st!=='new');
      }
    }catch(e){tell(e.message,'warning');}
    finally{busy=false;scan();}
  }
  function csvCell(value) {
    let s=String(value??'');if(/^[=+\-@\t\r]/.test(s))s="'"+s;
    return '"'+s.replace(/"/g,'""')+'"';
  }
  function exportJournal() {
    if(busy||state.pending)return;
    const rows=[['Платформа','Дата начисления','Период','Сумма','Инвойс','Страница','Номер строки-дубля','Статус','Формат','Файл','Время','Причина']];
    for(const r of Object.values(state.records||{}).filter(x=>x.report.namespace===state.namespace))rows.push([r.report.platform,r.report.date,r.report.period,r.report.amount,r.report.invoice,r.report.page,r.report.ordinal,labels[r.status]||r.status,r.format,r.filename,r.updatedAt,r.reason]);
    const url=URL.createObjectURL(new Blob(['\uFEFF'+rows.map(x=>x.map(csvCell).join(';')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
    const a=el('a');a.href=url;a.download='FreshTunes_журнал_'+new Date().toISOString().slice(0,10)+'.csv';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),15000);
  }
  async function handlePanel(action) {
    try{
      if(action==='toggle'){if(busy||state.pending)return;compact=!compact;journalOpen=false;panel.classList.toggle('ftdl-normal',!compact);els.toggle.textContent=compact?'Обычный вид':'Компактная таблица';render();return;}
      if(action.startsWith('page-')){requestPage(action);return;}
      if(action==='all'){await runBatch();return;}
      if(action==='repeat-all'){await runBatch(true);return;}
      if(action==='stop'){stopRequested=true;tell('Остановка после текущей загрузки.');render();return;}
      if(action==='journal'){journalOpen=!journalOpen;render();return;}
      if(action==='export'){exportJournal();return;}
      if(action==='refresh'){await rpc('state');scan();if(!navigation)tell('Журнал обновлён.');return;}
      if(action==='profile'&&!busy&&!state.pending){
        const name=prompt('Название профиля журнала. Для другого аккаунта FreshTunes используйте отдельное имя.',state.namespace==='default'?'default':state.namespace);
        if(name?.trim()){await rpc('namespace',{name:name.trim()});scan();tell('Профиль журнала выбран.');}
      }
    }catch(e){tell(e.message,'warning');}
  }
  chrome.storage.onChanged.addListener((changes, area)=>{
    if(area!=='local'||!changes[H.STORAGE]?.newValue)return;
    const old=state.namespace;state=changes[H.STORAGE].newValue;stateReady=true;if(old!==state.namespace)scheduleScan();else render();
  });
  const observer=new MutationObserver(records=>{
    if(records.some(r=>!own(r.target)&&(r.type!=='childList'||[...r.addedNodes,...r.removedNodes].some(n=>!own(n)))))scheduleScan();
  });
  observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['aria-current','aria-busy','aria-label','hidden']});
  window.addEventListener('popstate',scheduleScan);
  setInterval(()=>{if(H.isFinance(location.href)){scan();if(state.pending&&!busy)rpc('state').catch(e=>tell(e.message,'warning'));}else if(panel?.isConnected)scan();},650);
  scheduleScan();
})();
