/* =====================================================================
 * Mawe Tatu Dairy — weaning.js (Calves tab: weaning plan and debudding, v5.12)
 * ---------------------------------------------------------------------
 * A "Calf care" card at the top of the Calves tab:
 *   • weaning steps (6 → 4 → 2 → 0 L/day at about 6, 9 and 12 weeks): amber a
 *     week before each step, red on the day until the feeding records show it
 *     was done, and red when a calf is still on more milk than the plan;
 *   • debudding: from about 1 week, best by 3 weeks; red when overdue. None for
 *     calves born polled or whose horns are recorded as removed;
 *   • a short table of every young calf (age, plan today, milk and pellets
 *     recorded, next step).
 * On the feeding form it shows the chosen calf's plan for today, and app.js
 * asks before saving more milk than the plan (checkFeed).
 *
 * Data: the herd list (db.animals), the sheet's calf feeding per calf per day
 * (listWeaning → kv 'weaningList', every phone) plus this phone's feedings not
 * uploaded yet. "Weaned" button → the calf's Weaned on date (herd.js).
 * The calculations (cvModel) are the same code as Weaning.gs, generated from
 * src/calfcare_model.js by build_calfcare.py.
 * Loaded by index.html after herd.js and growth.js, before app.js; defines
 * window.MaweWeaning.
 * ===================================================================== */

(() => {
  'use strict';

  /* ---- CALF CARE MODEL (shared: copied into Weaning.gs and weaning.js by build_calfcare.py — edit src/calfcare_model.js only) ----
   * cvModel(animals, feeds, today) → { calves: [...], alerts: [...], noDob: [...] }
   *   animals: farm animals [{ animalId, name, category, sex, status, dateOfBirth, bornPolled, hornsNow, weanedOn }]
   *   feeds:   one row per calf per day [{ calfId, date, milkL, pelletsKg }] (milk in litres)
   *   today:   'YYYY-MM-DD'
   *
   * WEANING (Richie's plan, 3 Dec 2026): 6 L/day of milk from birth; 4 L/day from about 6 weeks (day 42);
   *   2 L/day from about 9 weeks (day 63); no milk from about 12 weeks (day 84).
   *   • A step shows amber from 7 days before its date.
   *   • After its date it is red until the records show it was done (the latest recorded day of milk is at or
   *     below the plan + 0.5 L), for up to 14 days.
   *   • "Still on more milk": the last 3 recorded days, all after the step date, each more than 0.5 L above the plan.
   *   • Weaned: a "Weaned on" date in the herd list, or past day 84 with no milk recorded since day 84.
   *   • Ready to wean (information): at least 1 kg of pellets a day for 3 days in a row (common guidance:
   *     wean on starter intake as well as age).
   *
   * DEBUDDING (common good practice for dairy calves; your vet may adjust):
   *   horn buds can usually be felt from about 1 week; hot-iron debudding is best done by 3 weeks (small bud,
   *   quick healing), always with local anaesthetic and pain relief from the vet; it gets harder each week, and
   *   from about 2 months the horn attaches to the skull, so it becomes dehorning by a vet.
   *   No reminder for calves born polled, or whose horns are recorded as removed / no horns; none for a calf
   *   recorded as Horned once past 2 months (kept horns on purpose).
   */
  var WEAN_RULES = {
    steps: [{ day: 0, litres: 6 }, { day: 42, litres: 4 }, { day: 63, litres: 2 }, { day: 84, litres: 0 }],
    warnDays: 7, redDays: 14, tolerance: 0.5, overDays: 3, starterKg: 1, starterDays: 3, followDays: 120,
  };
  var DEBUD_RULES = { remindFrom: 4, from: 7, ideal: 21, late: 42, vet: 60, stopAfter: 180 };

  function cvDay(k) { var p = String(k).split('-'); return Math.round(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])) / 86400000); }
  function cvKey(n) { return new Date(n * 86400000).toISOString().slice(0, 10); }
  function cvAdd(k, d) { return cvKey(cvDay(k) + d); }
  var CV_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function cvFmt(k) { if (!k) return ''; var p = String(k).slice(0, 10).split('-'); return p[2] + '-' + CV_MON[Number(p[1]) - 1] + '-' + p[0].slice(2); }
  function cvR1(x) { return Math.round(x * 10) / 10; }

  /** The weaning step that applies at an age in days. */
  function cvStepAt(age) {
    var s = WEAN_RULES.steps, cur = s[0];
    for (var i = 0; i < s.length; i++) if (age >= s[i].day) cur = s[i];
    return cur;
  }
  /** Planned litres of milk a day at an age in days. */
  function cvPlanAt(age) { return cvStepAt(age).litres; }
  function cvWeeks(d) { return Math.round(d / 7); }

  function cvCalf(a, feedsByDay, today) {
    var R = WEAN_RULES, D = DEBUD_RULES;
    var out = { animalId: a.animalId, name: a.name, dob: a.dateOfBirth || '', ageDays: '', week: '', planL: '', next: null, weaned: false, weanedOn: a.weanedOn || '',
      autoWeaned: false, milk3: '', pellets3: '', ready: false, stage: '', alerts: [], debud: '', follow: false };
    if (!a.dateOfBirth) return out;
    var age = cvDay(today) - cvDay(a.dateOfBirth);
    if (age < 0) return out;
    out.ageDays = age; out.week = Math.floor(age / 7) + 1;
    var days = Object.keys(feedsByDay).sort();
    var before = days.filter(function (k) { return k < today; });
    var milkDays = before.filter(function (k) { return feedsByDay[k].milkL > 0; });
    var last3 = milkDays.slice(-3);
    if (last3.length) out.milk3 = cvR1(last3.reduce(function (t, k) { return t + feedsByDay[k].milkL; }, 0) / last3.length);
    var pel = before.filter(function (k) { return feedsByDay[k].pelletsKg > 0; }).slice(-R.starterDays);
    if (pel.length) out.pellets3 = cvR1(pel.reduce(function (t, k) { return t + feedsByDay[k].pelletsKg; }, 0) / pel.length);
    // Ready: the last N calendar days before today each with at least starterKg of pellets.
    var ok = true;
    for (var i = 1; i <= R.starterDays; i++) { var f = feedsByDay[cvAdd(today, -i)]; if (!f || !(f.pelletsKg >= R.starterKg)) { ok = false; break; } }
    out.ready = ok;
    var add = function (kind, level, text, date) { out.alerts.push({ animalId: a.animalId, name: a.name, kind: kind, level: level, text: text, date: date || '' }); };

    /* ---------- weaning ---------- */
    var wean = R.steps[R.steps.length - 1].day;
    if (a.weanedOn) {
      out.weaned = true; out.stage = 'Weaned ' + cvFmt(a.weanedOn);
      var after = milkDays.filter(function (k) { return k > a.weanedOn && cvDay(today) - cvDay(k) <= 7; });
      if (after.length) add('wean', 'red', 'Still getting milk (' + after.length + ' day' + (after.length === 1 ? '' : 's') + ' this week) after weaning on ' + cvFmt(a.weanedOn) + '.', a.weanedOn);
    } else {
      var cur = cvStepAt(age);
      out.planL = cur.litres;
      var nextStep = null;
      for (var j = 0; j < R.steps.length; j++) if (R.steps[j].day > age) { nextStep = R.steps[j]; break; }
      if (nextStep) out.next = { date: cvAdd(a.dateOfBirth, nextStep.day), litres: nextStep.litres, day: nextStep.day, daysAway: nextStep.day - age };
      out.follow = age <= R.followDays;
      var stepDate = cvAdd(a.dateOfBirth, cur.day);
      var since = milkDays.filter(function (k) { return k >= stepDate; });
      if (cur.litres === 0) {
        if (!since.length) { out.weaned = true; out.autoWeaned = true; out.stage = 'Weaned (no milk recorded since ' + cvFmt(stepDate) + ')'; }
        else if (age - cur.day <= 30) {
          out.stage = 'Due to be weaned';
          add('wean', 'red', 'Stop milk: weaning was due ' + cvFmt(stepDate) + ' (12 weeks). Still ' + feedsByDay[since[since.length - 1]].milkL + ' L on ' + cvFmt(since[since.length - 1]) + '.' + (out.ready ? ' Eating enough pellets.' : ''), stepDate);
        }
      } else {
        out.stage = cur.litres + ' L/day' + (cur.day ? ' since ' + cvFmt(stepDate) : '');
        if (cur.day > 0) {
          var lastS = since.slice(-R.overDays);
          var over = lastS.length === R.overDays && lastS.every(function (k) { return feedsByDay[k].milkL > cur.litres + R.tolerance; });
          if (over) add('wean', 'red', 'Still on ' + out.milk3 + ' L/day: the plan is ' + cur.litres + ' L/day since ' + cvFmt(stepDate) + ' (' + cvWeeks(cur.day) + ' weeks).', stepDate);
          else if (!since.length && age - cur.day <= R.redDays) add('wean', 'red', 'Cut to ' + cur.litres + ' L/day: due since ' + cvFmt(stepDate) + ' (' + cvWeeks(cur.day) + ' weeks). No milk feeding recorded since.', stepDate);
          else if (since.length && feedsByDay[since[since.length - 1]].milkL > cur.litres + R.tolerance && age - cur.day <= R.redDays)
            add('wean', 'red', 'Cut to ' + cur.litres + ' L/day: due since ' + cvFmt(stepDate) + '. Last recorded ' + feedsByDay[since[since.length - 1]].milkL + ' L on ' + cvFmt(since[since.length - 1]) + '.', stepDate);
        }
        if (out.next && out.next.daysAway <= R.warnDays) {
          var nd = out.next;
          add('wean', 'amber', nd.litres === 0
            ? 'Wean (stop milk) from ' + cvFmt(nd.date) + ' (12 weeks).' + (out.pellets3 !== '' ? ' Pellets ' + out.pellets3 + ' kg/day' + (out.ready ? ': ready.' : ' (aim for 1 kg/day for 3 days).') : ' Check she eats about 1 kg of pellets a day.')
            : 'Cut to ' + nd.litres + ' L/day from ' + cvFmt(nd.date) + ' (' + cvWeeks(nd.day) + ' weeks).', nd.date);
        }
      }
    }

    /* ---------- debudding ---------- */
    var horns = a.hornsNow || '';
    var skip = a.bornPolled === 'Yes' || horns === 'No horns (polled)' || horns === 'Debudded' || horns === 'Dehorned' || horns === 'Scurs' ||
      (horns === 'Horned' && age > D.vet) || age > D.stopAfter;
    if (a.bornPolled === 'Yes') out.debud = 'Born polled';
    else if (horns && horns !== 'Horned') out.debud = horns;
    if (!skip) {
      var best = cvAdd(a.dateOfBirth, D.ideal), start = cvAdd(a.dateOfBirth, D.from);
      if (age < D.remindFrom) out.debud = 'Debud from ' + cvFmt(start);
      else if (age < D.from) { out.debud = 'Debud from ' + cvFmt(start); add('debud', 'amber', 'Debud from ' + cvFmt(start) + ' (horn buds can be felt from about 1 week). Best done by ' + cvFmt(best) + '. Book your vet for anaesthetic and pain relief.', start); }
      else if (age <= D.ideal) { out.debud = 'Debud now (best by ' + cvFmt(best) + ')'; add('debud', 'amber', 'Debud now: best by ' + cvFmt(best) + ' (3 weeks), with anaesthetic and pain relief from your vet.', best); }
      else if (age <= D.late) { out.debud = 'Overdue'; add('debud', 'red', 'Debudding overdue (best by ' + cvFmt(best) + '): do it now. It gets harder each week as the bud grows.', best); }
      else if (age <= D.vet) { out.debud = 'Overdue: urgent'; add('debud', 'red', 'Debud urgently: from about 2 months (' + cvFmt(cvAdd(a.dateOfBirth, D.vet)) + ') the horn attaches to the skull and needs dehorning by a vet.', best); }
      else { out.debud = 'Needs dehorning (vet)'; add('debud', 'red', 'Horns are attached by now: dehorning by a vet. If you keep her horns, set "Horns now" to Horned in the Herd tab.', best); }
    }
    return out;
  }

  function cvModel(animals, feeds, today) {
    var byCalf = {};
    (feeds || []).forEach(function (f) {
      if (!f || !f.calfId || !f.date) return;
      var m = byCalf[f.calfId] || (byCalf[f.calfId] = {});
      var x = m[f.date] || (m[f.date] = { milkL: 0, pelletsKg: 0 });
      x.milkL = cvR1(x.milkL + (Number(f.milkL) || 0));
      x.pelletsKg = cvR1(x.pelletsKg + (Number(f.pelletsKg) || 0));
    });
    var calves = [], alerts = [], noDob = [];
    (animals || []).forEach(function (a) {
      if (!a || !/^MT-/.test(a.animalId) || a.status !== 'Active') return;
      var young = a.category === 'Calf' || (a.dateOfBirth && cvDay(today) - cvDay(a.dateOfBirth) <= DEBUD_RULES.stopAfter);
      if (!young) return;
      if (!a.dateOfBirth) { if (a.category === 'Calf') noDob.push({ animalId: a.animalId, name: a.name }); return; }
      var c = cvCalf(a, byCalf[a.animalId] || {}, today);
      if (c.ageDays === '') return;
      if (c.follow || c.alerts.length || c.ageDays <= DEBUD_RULES.stopAfter) calves.push(c);
      c.alerts.forEach(function (x) { alerts.push(x); });
    });
    calves.sort(function (x, y) { return x.ageDays - y.ageDays; });
    alerts.sort(function (x, y) { return (x.level === 'red' ? 0 : 1) - (y.level === 'red' ? 0 : 1) || (x.date < y.date ? -1 : x.date > y.date ? 1 : 0); });
    return { calves: calves, alerts: alerts, noDob: noDob };
  }
  /* ---- END CALF CARE MODEL ---- */

  const KG_PER_LITRE = 1.03;

  function create(deps) {
    const { db, SYNC_STATUS, getSession, todayLocal, esc, toast, callServer, herd } = deps;
    const $ = (s) => document.querySelector(s);
    const show = (el, v) => el && el.classList.toggle('hidden', !v);

    let animals = [];
    let logs = [];      // calf_logs on this phone
    let server = null;  // { feeds, serverTime }

    /** Calf feeding per calf per day: the sheet's (every phone) + this phone's not yet uploaded. */
    function feeds() {
      const out = ((server && server.feeds) || []).map((f) => ({ ...f }));
      const synced = !server; // no sheet copy yet: count everything on this phone
      logs.filter((l) => !l.voided && (synced || l.syncStatus !== SYNC_STATUS.SYNCED)).forEach((l) => {
        const q = Number(l.quantityKg) || 0;
        if (l.feedType === 'Milk') out.push({ calfId: l.calfId, date: l.date, milkL: l.unit === 'kg' ? q / KG_PER_LITRE : q, pelletsKg: 0 });
        else if (l.feedType === 'Pellets') out.push({ calfId: l.calfId, date: l.date, milkL: 0, pelletsKg: q });
      });
      return out;
    }
    function farm() { return animals.filter((a) => a.herd === 'farm'); }
    function model() { return cvModel(farm(), feeds(), todayLocal()); }

    async function refresh(loud) {
      if (!navigator.onLine || !getSession()) { if (loud) toast('Updates when online and signed in', 'info'); return false; }
      try {
        const r = await callServer({ action: 'listWeaning' });
        if (!Array.isArray(r.feeds)) throw new Error('reply has no feeding list');
        server = { feeds: r.feeds, serverTime: r.serverTime };
        await db.kv.put({ key: 'weaningList', value: server });
        render();
        if (loud) toast('Calf records updated', 'info');
        return true;
      } catch (err) {
        if (loud) toast('Could not update: ' + (err.message || err), 'error');
        return false;
      }
    }

    function render() {
      const el = $('#cv-care');
      if (!el) return;
      const m = model();
      const alerts = m.alerts;
      const calves = m.calves.filter((c) => !c.weaned || c.alerts.length || /Debud|Overdue|dehorn/i.test(c.debud));
      if (!alerts.length && !calves.length && !m.noDob.length) { show(el, false); renderPlan(); return; }
      show(el, true);
      const row = (x) => `<li class="flex items-start justify-between gap-2 rounded-xl px-3 py-2 text-xs ${x.level === 'red' ? 'bg-red-50 text-red-800' : 'bg-amber-50 text-amber-900'}">
          <span class="min-w-0"><b>${esc(x.name)}</b> <span class="opacity-70">${esc(x.animalId)}</span> · ${x.kind === 'wean' ? '🍼' : '🐮'} ${esc(x.text)}</span>
          ${x.kind === 'wean' && /Stop milk|Wean \(stop milk\)/.test(x.text) && herd ? `<button type="button" class="cv-weaned shrink-0 rounded-lg bg-white border border-current px-2 py-1 font-semibold" data-id="${esc(x.animalId)}">Weaned</button>` : ''}</li>`;
      el.innerHTML = `<div class="flex items-center justify-between mb-2"><h3 class="text-sm font-bold text-calf-700">Calf care</h3>
          <button type="button" id="cv-care-refresh" class="text-xs font-semibold text-calf-700 underline">Update</button></div>
        <ul class="space-y-1.5">${alerts.length ? alerts.map(row).join('') : '<li class="text-xs text-farm-800 px-1">Nothing due this week. 👍</li>'}</ul>
        ${calves.length ? `<div class="overflow-x-auto mt-3"><table class="w-full text-[11px] whitespace-nowrap"><thead><tr class="text-slate-500 text-right">
          <th class="text-left font-semibold">Calf</th><th>Week</th><th>Plan</th><th>Milk</th><th>Pellets</th><th class="text-left pl-2">Next</th></tr></thead><tbody>
          ${calves.map((c) => `<tr class="border-t border-slate-100 text-right"><td class="text-left py-1">${esc(c.name)}</td><td>${c.week}</td>
            <td>${c.weaned ? 'weaned' : c.planL === '' ? '' : c.planL + ' L'}</td><td>${c.milk3 === '' ? '–' : c.milk3 + ' L'}</td><td>${c.pellets3 === '' ? '–' : c.pellets3 + ' kg'}</td>
            <td class="text-left pl-2">${c.next && !c.weaned ? (c.next.litres === 0 ? 'wean' : c.next.litres + ' L') + ' ' + esc(cvFmt(c.next.date)) : ''}</td></tr>`).join('')}
          </tbody></table><p class="text-[10px] text-slate-400 mt-1">Plan = milk a day under the weaning plan (6 → 4 L at 6 weeks → 2 L at 9 weeks → none at 12 weeks). Milk and pellets = average of the last 3 recorded days.</p></div>` : ''}
        ${m.noDob.length ? `<p class="text-xs text-slate-500 mt-2">Add a date of birth in the Herd tab to get weaning and debudding dates for: ${m.noDob.map((x) => esc(x.name)).join(', ')}.</p>` : ''}`;
      renderPlan();
    }

    /** The plan line on the feeding form for the chosen calf. */
    function renderPlan() {
      const el = $('#calf-plan');
      if (!el) return;
      const id = $('#calf-calfId') ? $('#calf-calfId').value : '';
      const c = id ? model().calves.find((x) => x.animalId === id) : null;
      if (!c) { show(el, false); return; }
      const date = ($('#calf-date') && $('#calf-date').value) || todayLocal();
      const age = cvDay(date) - cvDay(c.dob);
      const todayMilk = feeds().filter((f) => f.calfId === id && f.date === date).reduce((t, f) => t + (f.milkL || 0), 0);
      let text;
      if (c.weaned) text = `${c.name} is weaned${c.weanedOn ? ' (' + cvFmt(c.weanedOn) + ')' : ''}: no milk.`;
      else {
        const plan = cvPlanAt(age);
        text = `Weaning plan for ${c.name} (week ${Math.floor(age / 7) + 1}): <b>${plan === 0 ? 'no milk (wean)' : plan + ' L of milk a day'}</b>` +
          (todayMilk ? ` · already recorded that day: ${Math.round(todayMilk * 10) / 10} L` : '') +
          (c.next ? ` · next: ${c.next.litres === 0 ? 'wean' : c.next.litres + ' L/day'} from ${cvFmt(c.next.date)}` : '');
      }
      el.innerHTML = text;
      show(el, true);
    }

    /**
     * For app.js before saving a milk feeding: '' when it fits the plan, else a warning.
     * litres = this feeding in litres.
     */
    async function checkFeed(calfId, date, litres) {
      const c = model().calves.find((x) => x.animalId === calfId);
      if (!c || !c.dob) return '';
      const age = cvDay(date) - cvDay(c.dob);
      if (age < 0) return '';
      const already = feeds().filter((f) => f.calfId === calfId && f.date === date).reduce((t, f) => t + (f.milkL || 0), 0);
      const total = Math.round((already + litres) * 10) / 10;
      if (c.weanedOn && date > c.weanedOn) return `${c.name} was weaned on ${cvFmt(c.weanedOn)}: no milk is planned.`;
      const plan = cvPlanAt(age);
      if (plan === 0) return `${c.name} is ${Math.floor(age / 7)} weeks old: the weaning plan is no milk from ${cvFmt(cvAdd(c.dob, WEAN_RULES.steps[WEAN_RULES.steps.length - 1].day))}.`;
      if (total > plan + WEAN_RULES.tolerance) return `That makes ${total} L of milk for ${c.name} on ${cvFmt(date)}. The weaning plan is ${plan} L a day (week ${Math.floor(age / 7) + 1}).`;
      return '';
    }

    async function markWeaned(id) {
      const a = animals.find((x) => x.animalId === id);
      if (!a || !herd) return;
      const d = prompt(`Date ${a.name}'s milk was stopped (YYYY-MM-DD):`, todayLocal());
      if (d === null) return;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d.trim()) || d.trim() > todayLocal()) { toast('Type the date like ' + todayLocal(), 'error'); return; }
      try { await herd.updateAnimal(id, { weanedOn: d.trim() }); toast(`${a.name}: weaned on ${cvFmt(d.trim())}`); } catch (err) { toast(err.message || String(err), 'error'); }
    }

    function init() {
      const card = $('#cv-care');
      if (card) card.addEventListener('click', (e) => {
        if (e.target.id === 'cv-care-refresh') { refresh(true); return; }
        const w = e.target.closest('.cv-weaned');
        if (w) markWeaned(w.dataset.id);
      });
      ['#calf-calfId', '#calf-feedType', '#calf-date'].forEach((s) => { const el = $(s); if (el) el.addEventListener('change', renderPlan); });
      Dexie.liveQuery(() => db.animals.toArray()).subscribe({ next: (a) => { animals = a; render(); } });
      Dexie.liveQuery(() => db.calf_logs.toArray()).subscribe({ next: (r) => { logs = r; render(); } });
      db.kv.get('weaningList').then((x) => { if (x && x.value) { server = x.value; render(); } }).catch(() => {});
    }

    return Object.freeze({ init, refresh, render, checkFeed, model });
  }

  window.MaweWeaning = Object.freeze({ create });
})();
