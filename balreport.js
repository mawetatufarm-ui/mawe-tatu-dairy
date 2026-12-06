/* =====================================================================
 * Mawe Tatu Dairy — balreport.js (Reports → Milk balance, v5.12.1)
 * ---------------------------------------------------------------------
 * The daily milk balance for dates you choose, on screen and as a PDF or
 * Excel file:
 *   produced (milkings) = sold (net of returns) + fed to calves + home use
 *   + withheld (treatment) + spoilt + rejected + other + unaccounted.
 * Totals for the period, the unaccounted share and what it is worth at the
 * period's average selling price. Days with a note (more than 5 %
 * unaccounted, or more used than produced) are highlighted.
 * Milk kept overnight and sold the next day shows as + one day and − the
 * next; the period total is the figure to judge.
 *
 * Data: { action: 'milkBalanceReport', from, to } (MilkUse.gs).
 * Adds its own button (.rep-bal-btn) and panel (#balrep-view) to the
 * Reports tab, like payreport.js. Libraries as reports.js (lazy CDN).
 * Loaded by index.html before app.js; defines window.MaweBalReport.
 * ===================================================================== */

(() => {
  'use strict';

  const LIBS = {
    xlsx: 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js',
    jspdf: 'https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js',
    autotable: 'https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.2/dist/jspdf.plugin.autotable.min.js',
  };
  const loaded = {};
  function loadScript(url) {
    if (loaded[url]) return loaded[url];
    loaded[url] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url; s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { delete loaded[url]; reject(new Error('Could not download the file maker. Check the internet connection.')); };
      document.head.appendChild(s);
    });
    return loaded[url];
  }

  function create(deps) {
    const { callServer, esc, toast, todayLocal, getSession } = deps;
    const $ = (s) => document.querySelector(s);
    const show = (el, v) => el && el.classList.toggle('hidden', !v);
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fmt = (k) => { if (!k) return ''; const [y, m, d] = String(k).slice(0, 10).split('-'); return `${d}-${MON[Number(m) - 1]}-${y.slice(2)}`; };
    const r1 = (x) => (x === '' || x === undefined || x === null ? '' : Math.round(Number(x) * 10) / 10);
    const money = (x) => Number(x || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 });
    const pct = (x) => (x === '' || x === undefined ? '' : `${Math.round(x * 100)}%`);
    let last = null;

    function activate(on) {
      show($('#balrep-view'), on);
      const b = $('.rep-bal-btn');
      b.classList.toggle('bg-teal-700', on); b.classList.toggle('text-white', on); b.classList.toggle('text-slate-600', !on);
      b.setAttribute('aria-selected', String(on));
      if (!on) return;
      show($('#rep-form-card'), false); show($('#rep-result'), false); show($('#payrep-view'), false);
      document.querySelectorAll('.rep-view-btn, .rep-pay-btn').forEach((x) => { x.classList.remove('bg-teal-700', 'text-white'); x.classList.add('text-slate-600'); x.setAttribute('aria-selected', 'false'); });
    }

    function quick(range) {
      const t = todayLocal();
      const [y, m] = t.split('-').map(Number);
      const key = (d) => d.toISOString().slice(0, 10);
      let from = t, to = t;
      if (range === 'this') from = `${t.slice(0, 7)}-01`;
      else if (range === 'last') { from = key(new Date(Date.UTC(y, m - 2, 1))); to = key(new Date(Date.UTC(y, m - 1, 0))); }
      else if (range === '7') from = key(new Date(Date.UTC(y, m - 1, Number(t.slice(8, 10)) - 6)));
      else if (range === 'year') from = `${y}-01-01`;
      $('#balrep-from').value = from; $('#balrep-to').value = to;
      $('#balrep-xlsx').disabled = true; $('#balrep-pdf').disabled = true;
    }
    function setError(m) { const el = $('#balrep-error'); el.textContent = m || ''; show(el, !!m); }

    async function run() {
      setError('');
      const from = $('#balrep-from').value, to = $('#balrep-to').value;
      if (!from || !to) { setError('Choose the From and To dates.'); return; }
      if (from > to) { setError('The From date is after the To date.'); return; }
      if (!navigator.onLine) { setError('Reports need internet: the full history is kept in Google Sheets.'); return; }
      if (!getSession()) { setError('Sign in first.'); return; }
      const btn = $('#balrep-run');
      btn.disabled = true; btn.textContent = 'Getting the report…';
      try {
        const r = await callServer({ action: 'milkBalanceReport', from, to });
        if (!Array.isArray(r.days)) throw new Error(r.message || 'the reply has no balance');
        last = r;
        render(r);
        $('#balrep-xlsx').disabled = false; $('#balrep-pdf').disabled = false;
      } catch (err) {
        setError('Could not get the report: ' + (err.message || err));
      } finally {
        btn.disabled = false; btn.textContent = 'Show report';
      }
    }

    const today = () => todayLocal();
    function summaryLine(r) {
      const t = r.totals;
      return `${fmt(r.from)} to ${fmt(r.to)} · ${t.days} day(s). Produced ${r1(t.produced)} L = sold ${r1(t.sold)} + calves ${r1(t.calves)} + home ${r1(t.home)}` +
        `${t.withheld ? ' + withheld ' + r1(t.withheld) : ''}${t.spoilt ? ' + spoilt ' + r1(t.spoilt) : ''}${t.rejected ? ' + rejected ' + r1(t.rejected) : ''}${t.other ? ' + other ' + r1(t.other) : ''}` +
        ` + unaccounted ${r1(t.unaccounted)} L${t.pct !== '' ? ` (${pct(t.pct)})` : ''}.`;
    }

    function render(r) {
      const t = r.totals;
      const bad = t.produced > 0 && Math.abs(t.unaccounted) > t.produced * 0.05;
      const card = (label, value, cls = '') => `<div class="rounded-xl bg-white shadow-sm px-3 py-2"><p class="text-[11px] uppercase tracking-wide text-slate-400">${esc(label)}</p><p class="text-base font-bold ${cls}">${esc(value)}</p></div>`;
      $('#balrep-result').innerHTML = `
        <p class="text-xs text-slate-500 px-1">${esc(fmt(r.from))} to ${esc(fmt(r.to))} · ${t.days} day(s)</p>
        <div class="grid grid-cols-2 gap-2">
          ${card('Produced', r1(t.produced) + ' L')}
          ${card('Sold (net of returns)', r1(t.sold) + ' L')}
          ${card('Calves · home', `${r1(t.calves)} L · ${r1(t.home)} L`)}
          ${card('Withheld · spoilt · rejected · other', `${r1(t.withheld)} · ${r1(t.spoilt)} · ${r1(t.rejected)} · ${r1(t.other)} L`)}
          ${card('Unaccounted', `${r1(t.unaccounted)} L${t.pct !== '' ? ' (' + pct(t.pct) + ')' : ''}`, bad ? 'text-red-700' : 'text-farm-800')}
          ${card('Worth (at average price)', r.unaccountedKes !== '' ? `KES ${money(r.unaccountedKes)}` : '—', bad ? 'text-red-700' : '')}
        </div>
        <p class="text-xs text-slate-500 px-1">${r.avgPrice !== '' ? `Average selling price in the period: KES ${r.avgPrice}/L. ` : ''}Milk kept overnight and sold the next day shows as + one day and − the next; judge losses on the total.${r.flagged ? ` ${r.flagged} day(s) highlighted.` : ''}</p>
        <div class="overflow-x-auto rounded-xl bg-white shadow-sm"><table class="min-w-full text-[11px] whitespace-nowrap">
          <thead class="bg-teal-700 text-white"><tr class="text-right"><th class="text-left px-2 py-2">Day</th><th class="px-1">Made</th><th class="px-1">Sold</th><th class="px-1">Calf</th><th class="px-1">Home</th><th class="px-1">Held</th><th class="px-1">Lost</th><th class="px-1">Other</th><th class="px-1">Store</th><th class="px-2">Left</th></tr></thead>
          <tbody>${r.days.slice().reverse().map((d) => { const so = d.date === today(); return `<tr class="text-right border-t border-slate-100 ${so ? 'text-slate-400' : d.note ? 'bg-amber-50' : ''}">
            <td class="text-left px-2 py-1">${esc(fmt(d.date))}${so ? ' <i>so far</i>' : ''}</td><td class="px-1">${r1(d.produced)}</td><td class="px-1">${r1(d.sold)}</td><td class="px-1">${r1(d.calves)}</td><td class="px-1">${r1(d.home)}</td>
            <td class="px-1">${d.withheld ? r1(d.withheld) : ''}</td><td class="px-1">${d.spoilt + d.rejected ? r1(d.spoilt + d.rejected) : ''}</td><td class="px-1">${d.other ? r1(d.other) : ''}</td><td class="px-1">${d.closing === '' || d.closing === undefined ? '' : r1(d.closing) + (d.stockUsed ? '' : '*')}</td>
            <td class="px-2 ${d.note && !so ? 'text-amber-800 font-semibold' : ''}">${r1(d.unaccounted)}</td></tr>`; }).join('')}
            <tr class="text-right border-t-2 border-teal-700 font-bold"><td class="text-left px-2 py-1">Total</td><td class="px-1">${r1(t.produced)}</td><td class="px-1">${r1(t.sold)}</td><td class="px-1">${r1(t.calves)}</td><td class="px-1">${r1(t.home)}</td><td class="px-1">${r1(t.withheld)}</td><td class="px-1">${r1(t.spoilt + t.rejected)}</td><td class="px-1">${r1(t.other)}</td><td class="px-1"></td><td class="px-2">${r1(t.unaccounted)}</td></tr>
          </tbody></table></div>
        <p class="text-[10px] text-slate-400 px-1">Litres. Calf = fed to calves · Held = withheld after treatment · Lost = spoilt or rejected · Store = milk in store that night · Left = unaccounted. A day uses the store only when that night and the night before were counted (* = the night before was not). Amber = more than 5% unaccounted, or more used than produced.</p>
        ${t.counted ? `<p class="text-xs text-slate-500 px-1">Store counted on ${t.counted} night(s); ${t.stockDays} day(s) use it.</p>` : '<p class="text-xs text-slate-500 px-1">No night-time store counts in this period: record them in Milk → Use &amp; quality → Milk in store tonight.</p>'}
        ${r.days.some((d) => d.oldMilk) ? `<p class="text-xs text-amber-800 px-1">Milk kept more than one night on: ${r.days.filter((d) => d.oldMilk).map((d) => esc(fmt(d.date))).join(', ')}.</p>` : ''}`;
    }

    const fileName = (ext) => `Milk_balance_${last.from}_to_${last.to}.${ext}`;

    async function toPdf() {
      if (!last) return;
      try {
        await loadScript(LIBS.jspdf);
        await loadScript(LIBS.autotable);
        const doc = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4' });
        const t = last.totals;
        doc.setFillColor(22, 101, 52); doc.rect(0, 0, 210, 22, 'F');
        doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.text('MAWE TATU FARM', 14, 10);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.text(`Daily milk balance, ${fmt(last.from)} to ${fmt(last.to)}`, 14, 17);
        doc.setTextColor(40); doc.setFontSize(9);
        doc.text(summaryLine(last).replace(/[–—]/g, '-'), 14, 29, { maxWidth: 182 });
        doc.text((last.avgPrice !== '' ? `Average selling price KES ${last.avgPrice}/L; unaccounted milk worth about KES ${money(last.unaccountedKes || 0)}. ` : '') +
          (t.counted ? `Night-time store counted on ${t.counted} night(s); a day uses it when that night and the night before were counted (* = the night before was not).` : 'No night-time store counts in this period: milk kept overnight shows as + one day and - the next, so judge losses on the total.'), 14, 39, { maxWidth: 182 });
        const store = (d) => (d.closing === '' || d.closing === undefined ? '' : r1(d.closing) + (d.stockUsed ? '' : '*'));
        const body = last.days.map((d) => [fmt(d.date) + (d.date === today() ? ' (so far)' : ''), r1(d.produced), r1(d.sold), r1(d.calves), r1(d.home), d.withheld ? r1(d.withheld) : '', d.spoilt ? r1(d.spoilt) : '', d.rejected ? r1(d.rejected) : '', d.other ? r1(d.other) : '', store(d), r1(d.unaccounted), d.produced > 0 && d.pct !== '' ? pct(d.pct) : '', [d.note, d.stockNote].filter(Boolean).join('. ')]);
        body.push(['TOTAL', r1(t.produced), r1(t.sold), r1(t.calves), r1(t.home), r1(t.withheld), r1(t.spoilt), r1(t.rejected), r1(t.other), '', r1(t.unaccounted), pct(t.pct), '']);
        const right = { halign: 'right' };
        doc.autoTable({ startY: 48, head: [['Day', 'Produced', 'Sold', 'Calves', 'Home', 'Withheld', 'Spoilt', 'Rejected', 'Other', 'In store at night', 'Unaccounted', '%', 'Note']], body,
          styles: { fontSize: 7.5, cellPadding: 1.3 }, headStyles: { fillColor: [22, 101, 52], textColor: 255 }, margin: { left: 10, right: 10 },
          columnStyles: { 1: right, 2: right, 3: right, 4: right, 5: right, 6: right, 7: right, 8: right, 9: right, 10: { halign: 'right', fontStyle: 'bold' }, 11: right, 12: { cellWidth: 38 } },
          didParseCell: (h) => {
            if (h.section !== 'body') return;
            if (h.row.index === body.length - 1) { h.cell.styles.fontStyle = 'bold'; h.cell.styles.fillColor = [236, 253, 245]; }
            else if (last.days[h.row.index] && last.days[h.row.index].note) h.cell.styles.fillColor = [255, 244, 214];
          } });
        const n = doc.getNumberOfPages();
        for (let i = 1; i <= n; i++) { doc.setPage(i); doc.setFontSize(7); doc.setTextColor(120); doc.text(`Litres. Mawe Tatu Farm, Nangili - made ${fmt(todayLocal())} by the Mawe Tatu Dairy app`, 10, 290); doc.text(`Page ${i} of ${n}`, 200, 290, { align: 'right' }); }
        doc.save(fileName('pdf'));
        toast('PDF downloaded');
      } catch (err) { toast('PDF failed: ' + (err.message || err), 'error'); }
    }

    async function toExcel() {
      if (!last) return;
      try {
        await loadScript(LIBS.xlsx);
        const X = window.XLSX;
        const t = last.totals;
        const date = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
        const aoa = [['Mawe Tatu Farm — daily milk balance'], [`${fmt(last.from)} to ${fmt(last.to)}`], [summaryLine(last)], [],
          ['Date', 'Produced (L)', 'Sold, net (L)', 'Calves (L)', 'Home (L)', 'Withheld (L)', 'Spoilt (L)', 'Rejected (L)', 'Other (L)', 'In store that night (L)', 'Unaccounted (L)', 'Unaccounted %', 'Note']]
          .concat(last.days.map((d) => [date(d.date), d.produced, d.sold, d.calves, d.home, d.withheld, d.spoilt, d.rejected, d.other, d.closing, d.unaccounted, d.pct, [d.note, d.stockNote].filter(Boolean).join('. ')]))
          .concat([['TOTAL', t.produced, t.sold, t.calves, t.home, t.withheld, t.spoilt, t.rejected, t.other, '', t.unaccounted, t.pct, ''],
            [], ['Average selling price (KES/L)', last.avgPrice], ['Unaccounted milk worth (KES)', last.unaccountedKes]]);
        const ws = X.utils.aoa_to_sheet(aoa, { cellDates: true });
        Object.keys(ws).forEach((k) => { if (k[0] === '!') return; if (ws[k].t === 'd') ws[k].z = 'dd-mmm-yy'; else if (ws[k].t === 'n' && /^L\d+$/.test(k)) ws[k].z = '0%'; });
        ws['!cols'] = [12, 12, 12, 10, 10, 11, 10, 11, 10, 14, 14, 13, 44].map((w) => ({ wch: w }));
        const wb = X.utils.book_new();
        X.utils.book_append_sheet(wb, ws, 'Milk balance');
        X.writeFile(wb, fileName('xlsx'));
      } catch (err) { toast('Excel failed: ' + (err.message || err), 'error'); }
    }

    function init() {
      if (!$('#balrep-view')) return;
      quick('this');
      $('.rep-bal-btn').addEventListener('click', () => activate(true));
      document.querySelectorAll('.rep-view-btn, .rep-pay-btn').forEach((b) => b.addEventListener('click', () => activate(false)));
      document.querySelectorAll('.balrep-quick').forEach((b) => b.addEventListener('click', () => quick(b.dataset.range)));
      $('#balrep-run').addEventListener('click', run);
      $('#balrep-pdf').addEventListener('click', toPdf);
      $('#balrep-xlsx').addEventListener('click', toExcel);
      ['#balrep-from', '#balrep-to'].forEach((s) => $(s).addEventListener('change', () => { $('#balrep-xlsx').disabled = true; $('#balrep-pdf').disabled = true; }));
    }

    return Object.freeze({ init });
  }

  window.MaweBalReport = Object.freeze({ create });
})();
