/* =====================================================================
 * Mawe Tatu Dairy — app.js
 * Local-first storage (Dexie) + Google Sign-In + sync engine + service worker
 * ---------------------------------------------------------------------
 * Loaded by index.html with <script src="app.js" defer>, AFTER herd.js, sales.js and reports.js.
 * Depends on: the global `Dexie` (dexie.js CDN), window.MaweHerd (herd.js,
 * the herd register), window.MaweSales (sales.js, the Sales tab),
 * window.MaweReports (reports.js, the Reports tab), window.MaweExpenses
 * (expenses.js, the Expenses tab) and, when
 * online, the Google Identity Services script (#gis-script in index.html).
 * Works with: sw.js (offline app shell) and Code.gs (Apps Script backend).
 *
 * Sections
 *   1. Configuration  ← paste your Apps Script URL and Google Client ID here
 *   2. Constants
 *   3. Database (Dexie / IndexedDB) setup
 *   4. Utility helpers
 *   5. Data-access layer
 *   6. Validation
 *   7. Form submit handlers
 *   8. Tab navigation (Milk / Calf Feed / Herd / Sales / Expenses / Reports)
 *   9. Status UI: sync badge, header detail, recent lists
 *  10. Authentication (Google Sign-In, offline session, logout)
 *  11. Sync engine  (IndexedDB <-> Apps Script <-> Google Sheets;
 *      animals are pushed AND pulled, log entries are pushed only)
 *  12. Service worker registration + update banner
 *  13. Boot
 * ===================================================================== */

(() => {
  'use strict';

  /* ------------------------------------------------------------------
   * 1. CONFIGURATION
   * ------------------------------------------------------------------
   * ENDPOINT_URL: your Apps Script deployment URL, ending in /exec
   *   (Deploy → Manage deployments → copy "Web app URL").
   * GOOGLE_CLIENT_ID: the OAuth 2.0 Web client ID from Google Cloud
   *   Console (APIs & Services → Credentials). It ends in
   *   .apps.googleusercontent.com. Put the SAME value in the Apps Script
   *   Script Property GOOGLE_CLIENT_ID.
   * ------------------------------------------------------------------ */

  const SYNC_CONFIG = Object.freeze({
    ENDPOINT_URL: 'https://script.google.com/macros/s/AKfycbzn6DoJlO7-8_Ci85lR4sB7X9pH88FVdrISkh3bQLePLVmjd79YpJJ3xPfm0yxyGda-/exec',

    BATCH_SIZE: 25,                 // records per POST (Apps Script handles this comfortably)
    REQUEST_TIMEOUT_MS: 30000,      // Apps Script cold starts can take several seconds
    INTERVAL_MS: 60000,             // routine check every 60 s while the app is open
    RETRY_BASE_MS: 30000,           // first retry after a failure…
    RETRY_MAX_MS: 15 * 60000,       // …doubling up to 15 minutes
    SAVE_DEBOUNCE_MS: 2000,         // wait 2 s after a save so quick entries go in one batch
    SYNCED_RETENTION_DAYS: 30,      // synced log rows are pruned after this (animals never are)
    HERD_PULL_INTERVAL_MS: 10 * 60000, // download the herd list at most every 10 min…
    HERD_OPEN_PULL_MS: 2 * 60000,      // …or every 2 min while the Herd tab is being opened
  });

  const AUTH_CONFIG = Object.freeze({
    GOOGLE_CLIENT_ID: '810514188486-sviqs36dl9na7rlk8o1k430fvq7v6ohh.apps.googleusercontent.com',

    // Google ID tokens live 1 hour. Treat a token as expired a little early
    // so it cannot run out between the check and the server receiving it.
    TOKEN_EXPIRY_MARGIN_MS: 5 * 60000,
    GIS_LOAD_TIMEOUT_MS: 15000,     // give up waiting for Google's script after 15 s
    VERIFY_TIMEOUT_MS: 15000,       // access check with Apps Script at sign-in
  });

  /* ------------------------------------------------------------------
   * 2. CONSTANTS
   * ------------------------------------------------------------------ */

  const DB_NAME = 'MaweTatuDairyDB';

  // Append-only log stores (pushed to the sheet, pruned after 30 days).
  const STORES = Object.freeze({
    MILK: 'milk_logs',
    CALF: 'calf_logs',
  });

  // The herd register store (managed by herd.js; pushed AND pulled, never pruned).
  const ANIMALS = 'animals';

  // Sales stores (managed by sales.js). Names match window.MaweSales.STORES.
  const SALES = Object.freeze({
    CUSTOMERS: 'customers', PRICES: 'prices', SALES: 'sales', PAYMENTS: 'payments', RETURNS: 'returns', KV: 'kv',
  });

  // Dairy expenses and feed batch costing (managed by expenses.js).
  const EXPENSES = 'expenses';
  const FEED_BATCHES = 'feed_batches';
  // v5.4 (expense-list.js): later payments on credit purchases (append),
  // corrections / cancellations and receipt photos (uploaded by expenses.syncExtras()).
  const EXPENSE_PAYMENTS = 'expense_payments';
  const EXPENSE_EDITS = 'expense_edits';
  const RECEIPTS = 'receipts';
  // v5.5 (fodder.js): silage / hay batches and feed-out.
  const FODDER_BATCHES = 'fodder_batches';
  const FODDER_FEEDOUT = 'fodder_feedout';
  // v5.6 (breeding.js): heats, services, pregnancy checks, dry-off, calvings.
  const BREEDING = 'breeding_events';
  // v5.7 (health.js): treatments, vaccinations, deworming, spraying, checks.
  const HEALTH = 'health_events';
  // v5.7: corrections and cancellations of uploaded breeding / health records (→ Corrections.gs).
  const CORRECTIONS = 'corrections';
  // v5.8 (milkuse.js): where the milk went and quality checks.
  const MILK_USE = 'milk_use';
  const MILK_QUALITY = 'milk_quality';
  // v5.9 (growth.js): calf and heifer weights. Kept on the phone (not pruned) so ADG works offline.
  const CALF_WEIGHTS = 'calf_weights';

  // Append-only stores, in upload order: prices before sales, sales before the
  // payments and returns that refer to them.
  const APPEND_STORES = Object.freeze([SALES.PRICES, STORES.MILK, STORES.CALF, SALES.SALES, SALES.PAYMENTS, SALES.RETURNS, EXPENSES, EXPENSE_PAYMENTS, FEED_BATCHES, FODDER_BATCHES, FODDER_FEEDOUT, BREEDING, HEALTH, MILK_USE, MILK_QUALITY, CALF_WEIGHTS]);
  // Synced rows of these are removed from the phone after 30 days (prices are
  // kept: the sheet's list replaces them on every download).
  const PRUNE_STORES = Object.freeze([STORES.MILK, STORES.CALF, SALES.SALES, SALES.PAYMENTS, SALES.RETURNS, EXPENSES, EXPENSE_PAYMENTS, FEED_BATCHES, EXPENSE_EDITS, FODDER_FEEDOUT, CORRECTIONS, MILK_USE, MILK_QUALITY]);

  // pending -> (upload) -> synced
  // pending -> (server rejected the record) -> failed -> retried each run
  const SYNC_STATUS = Object.freeze({
    PENDING: 'pending',
    SYNCED: 'synced',
    FAILED: 'failed',
  });

  // Store -> Google Sheet tab. Must match your spreadsheet and Code.gs SHEETS.
  const SHEET_FOR_STORE = Object.freeze({
    [STORES.MILK]: 'Milk_Production',
    [STORES.CALF]: 'Calf_Records',
    [SALES.PRICES]: 'Prices',
    [SALES.SALES]: 'Sales',
    [SALES.PAYMENTS]: 'Payments',
    [SALES.RETURNS]: 'Returns',
    [EXPENSES]: 'Expenses',
    [FEED_BATCHES]: 'Feed_Batches',
    [EXPENSE_PAYMENTS]: 'Expense_Payments',
    [FODDER_BATCHES]: 'Fodder_Batches',
    [FODDER_FEEDOUT]: 'Fodder_Feedout',
    [BREEDING]: 'Breeding_Events',
    [HEALTH]: 'Health_Events',
    [MILK_USE]: 'Milk_Use',
    [MILK_QUALITY]: 'Milk_Quality',
    [CALF_WEIGHTS]: 'Calf_Weights',
  });

  // Exactly which fields are sent to the server for each store.
  // recordedBy = email of the person signed in when the entry was saved;
  // Code.gs writes it to the Recorded_By column. cowName / calfName are the
  // animal's name at the time (CowName / CalfName columns, for readability).
  const PAYLOAD_FIELDS = Object.freeze({
    [STORES.MILK]: ['clientId', 'deviceId', 'date', 'cowId', 'cowName', 'session', 'litres', 'recordedBy', 'createdAt'],
    // v5.12: unit 'L' | 'kg' (milk in litres by default; pellets and hay in kg). quantityKg keeps its old name (sheet column QuantityKg).
    [STORES.CALF]: ['clientId', 'deviceId', 'date', 'calfId', 'calfName', 'feedType', 'quantityKg', 'unit', 'recordedBy', 'createdAt'],
    // Sales stores: the field lists live in sales.js (MaweSales.PAYLOAD).
    ...((window.MaweSales && window.MaweSales.PAYLOAD) || {}),
    // Expenses and feed batches: the field lists live in expenses.js (MaweExpenses.PAYLOAD).
    ...((window.MaweExpenses && window.MaweExpenses.PAYLOAD) || {}),
    ...((window.MaweExpenseList && window.MaweExpenseList.PAYLOAD) || {}),
    ...((window.MaweFodder && window.MaweFodder.PAYLOAD) || {}),
    ...((window.MaweBreeding && window.MaweBreeding.PAYLOAD) || {}),
    ...((window.MaweHealth && window.MaweHealth.PAYLOAD) || {}),
    ...((window.MaweMilkUse && window.MaweMilkUse.PAYLOAD) || {}),
    ...((window.MaweGrowth && window.MaweGrowth.PAYLOAD) || {}),
  });

  // The three daily milkings at Mawe Tatu: ~5:00 am, ~1:00 pm, ~8:30 pm.
  const MILK_SESSIONS = Object.freeze(['Morning', 'Afternoon', 'Evening']);
  const FEED_TYPES = Object.freeze(['Pellets', 'Hay', 'Milk']);
  /** v5.12: unit of a calf feeding — entries made before v5.12 have none: milk was measured in litres, pellets and hay in kg. */
  const unitOf = (r) => r.unit || (r.feedType === 'Milk' ? 'L' : 'kg');
  /** v5.12: every date shown as DD-MMM-YY (e.g. 02-Dec-26). */
  const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function fmtDay(k) {
    if (!k) return '';
    const [y, m, d] = String(k).slice(0, 10).split('-');
    return m ? `${d}-${MONTHS_SHORT[Number(m) - 1]}-${y.slice(2)}` : String(k);
  }

  const RECENT_LIMIT = 5;                   // rows shown under each form
  const TAB_KEY = 'mt_active_tab';          // localStorage: last-opened tab
  const DEVICE_KEY = 'mt_device_id';        // localStorage: this phone's ID
  const LAST_SYNC_KEY = 'mt_last_sync_at';  // localStorage: last successful sync time
  const SESSION_KEY = 'mt_session';         // localStorage: signed-in user + ID token
  const SYNC_LOCK_NAME = 'mawe-tatu-sync';  // Web Locks name (one sync across all tabs)
  const LAST_PULL_KEY = 'mt_last_herd_pull'; // localStorage: last herd + customer list download (ms)

  // Sync reasons that always download the herd list (others wait for the interval).
  const FORCED_PULL_REASONS = ['startup', 'manual', 'signed-in'];

  const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

  /* ------------------------------------------------------------------
   * 3. DATABASE SETUP (Dexie)
   * ------------------------------------------------------------------
   *   ++id                    auto-increment primary key (local only)
   *   &clientId               UNIQUE UUID made on the phone; Code.gs skips
   *                           clientIds it already has (no duplicate rows)
   *   syncStatus              finds pending/failed rows quickly
   *   [cowId+session+date]    duplicate-entry warning on the form
   * recordedBy, cowName and calfName are stored but not indexed.
   *
   * Version 2 (herd register) adds the `animals` store:
   *   animalId                primary key: MT-001 (farm) / X-001 (outside animal)
   *   syncStatus              finds animals with unsent edits
   *   herd, status, category  list filters and dropdowns
   *   damId                   offspring lookups
   * Existing milk and calf rows are untouched by the upgrades. Never edit
   * an old version block; add db.version(12) for the next schema change.
   * ------------------------------------------------------------------ */

  const db = new Dexie(DB_NAME);

  db.version(1).stores({
    [STORES.MILK]: '++id, &clientId, syncStatus, date, cowId, [cowId+session+date], createdAt',
    [STORES.CALF]: '++id, &clientId, syncStatus, date, calfId, [calfId+feedType+date], createdAt',
  });

  db.version(2).stores({
    [ANIMALS]: 'animalId, syncStatus, herd, status, category, damId, updatedAt',
  });

  /* Version 3 (sales) adds customers, prices, sales, payments, returns and a
   * small key-value store for the server's balances snapshot. */
  db.version(3).stores({
    [SALES.CUSTOMERS]: 'customerId, syncStatus, status, updatedAt',
    [SALES.PRICES]: '++id, &clientId, syncStatus, customerId, date',
    [SALES.SALES]: '++id, &clientId, syncStatus, date, customerId, saleId, createdAt',
    [SALES.PAYMENTS]: '++id, &clientId, syncStatus, date, customerId, paymentId, createdAt',
    [SALES.RETURNS]: '++id, &clientId, syncStatus, date, saleId, customerId, createdAt',
    [SALES.KV]: 'key',
  });

  /* Version 4 (expenses) adds the expenses store. */
  db.version(4).stores({
    [EXPENSES]: '++id, &clientId, syncStatus, date, category, expenseId, createdAt',
  });

  /* Version 5 (feed batch costing) adds feed_batches: one row per batch line
   * (ingredient, grinding, labour, transport, other), lines of one batch
   * share batchId. Uploaded to the Feed_Batches tab. */
  db.version(5).stores({
    [FEED_BATCHES]: '++id, &clientId, syncStatus, date, batchId, createdAt',
  });

  /* Version 6 (credit purchases, corrections, receipts — expense-list.js). */
  db.version(6).stores({
    [EXPENSE_PAYMENTS]: '++id, &clientId, syncStatus, date, expenseId, paymentId, createdAt',
    [EXPENSE_EDITS]: '++id, &clientId, syncStatus, expenseId, createdAt',
    [RECEIPTS]: '++id, &clientId, syncStatus, expenseId, createdAt',
  });

  /* Version 7 (silage / hay batches and feed-out — fodder.js). Batches are
   * kept on the phone (few, and the feed-out list needs them); feed-outs
   * are pruned 30 days after upload. */
  db.version(7).stores({
    [FODDER_BATCHES]: '++id, &clientId, syncStatus, date, batchId, createdAt',
    [FODDER_FEEDOUT]: '++id, &clientId, syncStatus, date, batchId, createdAt',
  });

  /* Version 8 (breeding and calving — breeding.js). Never pruned: a few dozen
   * events a year, and the breeding view needs the whole history. */
  db.version(8).stores({
    [BREEDING]: '++id, &clientId, syncStatus, date, animalId, eventId, createdAt',
  });

  /* Version 9 (animal health — health.js; corrections of uploaded breeding / health
   * records). Health events are never pruned; corrections are pruned 30 days after upload. */
  db.version(9).stores({
    [HEALTH]: '++id, &clientId, syncStatus, date, animalId, eventId, createdAt',
    [CORRECTIONS]: '++id, &clientId, syncStatus, sheet, recordId, createdAt',
  });

  /* Version 10 (milk use and quality — milkuse.js). Pruned 30 days after upload. */
  db.version(10).stores({
    [MILK_USE]: '++id, &clientId, syncStatus, date, useId, createdAt',
    [MILK_QUALITY]: '++id, &clientId, syncStatus, date, checkId, createdAt',
  });

  /* Version 11 (calf and heifer weights — growth.js). Never pruned. */
  db.version(11).stores({
    [CALF_WEIGHTS]: '++id, &clientId, syncStatus, date, animalId, createdAt',
  });

  /** The herd register module (herd.js). Created in init() once the DB is open. */
  let herd = null;
  /** The sales module (sales.js). Created in init(). */
  let sales = null;
  /** The reports module (reports.js). Created in init(). */
  let reports = null;
  /** The expenses module (expenses.js). Created in init(). */
  let expenses = null;
  /** The fodder module (fodder.js). Created in init(). */
  let fodder = null;
  /** The breeding module (breeding.js). Created in init(), after herd and expenses. */
  let breeding = null;
  /** The health module (health.js). Created in init(). */
  let health = null;
  /** The milk use module (milkuse.js). Created in init(). */
  let milkUse = null;
  /** The growth module (growth.js). Created in init(). */
  let growth = null;
  let weaning = null;  // v5.12: weaning plan and calf alerts (weaning.js)

  /* ------------------------------------------------------------------
   * 4. UTILITY HELPERS
   * ------------------------------------------------------------------ */

  const $ = (sel) => document.querySelector(sel);
  const show = (el, visible) => el.classList.toggle('hidden', !visible);

  /** Today's date as YYYY-MM-DD in the phone's local time zone. */
  function todayLocal() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /**
   * v5.12.3: a new day while the app stays open. Phones keep the app in the background, so a date limit
   * set when it started (yesterday) would refuse today's date and the date boxes would still show yesterday.
   *   • When the app comes back to the screen on a new day, it reloads (nothing is being typed then), so every
   *     screen, summary and date box starts from today. Records are safe: they are saved on the phone already.
   *   • If the app is on screen at midnight, the date limits move to the new day and the date boxes that showed
   *     "today" show the new day, without reloading (so nothing typed is lost).
   */
  const TODAY_FIELDS = ['milk-date', 'calf-date', 'exp-date', 'batch-date', 'mu-date', 'mq-date', 'ms-date', 'gw-date'];
  function watchDayChange(startDay) {
    let day = startDay;
    const check = (canReload) => {
      const now = todayLocal();
      if (now === day) return;
      const old = day;
      day = now;
      if (canReload) { location.reload(); return; }
      document.querySelectorAll('input[type="date"]').forEach((el) => {
        if (el.max === old) el.max = now;
        if (el.value === old && TODAY_FIELDS.includes(el.id)) { el.value = now; el.dispatchEvent(new Event('change', { bubbles: true })); }
      });
      const sess = $('#milk-session');
      if (sess) sess.value = guessMilkSession();
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(true); });
    window.addEventListener('pageshow', () => check(true));
    setInterval(() => check(document.visibilityState !== 'visible'), 60000);
  }

  /** Likely milking session from the clock (cut-offs halfway between milkings):
   *  before 9:00 → Morning (5 am) · 9:00–16:59 → Afternoon (1 pm) · 17:00+ → Evening (8:30 pm) */
  function guessMilkSession(now = new Date()) {
    const h = now.getHours();
    if (h < 9) return 'Morning';
    if (h < 17) return 'Afternoon';
    return 'Evening';
  }

  /** UUID for clientId (fallback for non-secure contexts without crypto.randomUUID). */
  function makeUUID() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  /** Safe localStorage access (it can throw in private mode). */
  function lsGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
  function lsSet(key, val) { try { localStorage.setItem(key, val); } catch { /* ignore */ } }
  function lsRemove(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } }

  /** A stable ID per phone, so you can tell which device logged a record. */
  function getDeviceId() {
    let id = lsGet(DEVICE_KEY);
    if (!id) { id = 'dev-' + makeUUID().slice(0, 8); lsSet(DEVICE_KEY, id); }
    return id;
  }

  /** Escape text before inserting into innerHTML. */
  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  const round1 = (n) => Math.round(n * 10) / 10;

  /** "21:42" for today, "28 Oct 21:42" otherwise. */
  function formatSyncTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const sameDay = d.toDateString() === new Date().toDateString();
    const p = (n) => String(n).padStart(2, '0');
    return sameDay ? time : `${fmtDay(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`)} ${time}`;
  }

  /** Small toast message at the bottom of the screen. */
  let toastTimer;
  function toast(message, type = 'success') {
    const el = $('#toast');
    const colours = { success: 'bg-farm-700', error: 'bg-red-600', info: 'bg-slate-700' };
    el.className = `fixed left-1/2 -translate-x-1/2 bottom-6 z-30 max-w-[90vw] rounded-xl px-4 py-3 text-sm font-semibold text-white shadow-lg ${colours[type] || colours.info}`;
    el.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function showFormError(prefix, message) {
    const el = $(`#${prefix}-error`);
    if (!message) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.textContent = message;
    el.classList.remove('hidden');
  }

  /* ------------------------------------------------------------------
   * 5. DATA-ACCESS LAYER
   * ------------------------------------------------------------------ */

  // Records currently being uploaded, as "store:id" — they cannot be
  // deleted mid-upload (they may already be in the sheet).
  const inFlight = new Set();
  const flightKey = (storeName, id) => `${storeName}:${id}`;

  function baseMeta() {
    const now = new Date().toISOString();
    return {
      clientId: makeUUID(),
      deviceId: getDeviceId(),
      recordedBy: session ? session.email : '',
      createdAt: now,
      updatedAt: now,
      syncStatus: SYNC_STATUS.PENDING,
      syncAttempts: 0,
      lastError: null,
      syncedAt: null,
    };
  }

  async function addMilkLog({ cowId, cowName = '', session: milkSession, litres, date }) {
    const record = { ...baseMeta(), cowId, cowName, session: milkSession, litres, date };
    record.id = await db[STORES.MILK].add(record);
    return record;
  }

  async function addCalfLog({ calfId, calfName = '', feedType, quantityKg, unit = '', date }) {
    const record = { ...baseMeta(), calfId, calfName, feedType, quantityKg, unit, date };
    record.id = await db[STORES.CALF].add(record);
    return record;
  }

  function findMilkDuplicate(cowId, milkSession, date) {
    // A cancelled entry (v5.8.2) is not a duplicate.
    return db[STORES.MILK].where('[cowId+session+date]').equals([cowId, milkSession, date]).filter((r) => !r.voided).first();
  }

  function findCalfDuplicate(calfId, feedType, date) {
    return db[STORES.CALF].where('[calfId+feedType+date]').equals([calfId, feedType, date]).first();
  }

  /** Records still needing upload (pending + failed), oldest first. */
  function getPending(storeName) {
    return db[storeName]
      .where('syncStatus').anyOf(SYNC_STATUS.PENDING, SYNC_STATUS.FAILED)
      .sortBy('createdAt');
  }

  /** Everything waiting to upload: entries, plus animals and customers with unsent edits. */
  async function countPending() {
    const statuses = [SYNC_STATUS.PENDING, SYNC_STATUS.FAILED];
    const counts = await Promise.all([ANIMALS, SALES.CUSTOMERS].concat(APPEND_STORES)
      .map((name) => db[name].where('syncStatus').anyOf(statuses).count()));
    const extras = (expenses ? await expenses.countPendingExtras() : 0) // expense corrections + receipts
      + await db[CORRECTIONS].where('syncStatus').anyOf(statuses).count(); // breeding / health corrections
    return counts.reduce((t, n) => t + n, 0) + extras;
  }

  /** Mark rows as uploaded — called ONLY after the server confirmed them. */
  function markSynced(storeName, ids) {
    if (!ids.length) return Promise.resolve(0);
    const now = new Date().toISOString();
    return db[storeName].where(':id').anyOf(ids).modify({
      syncStatus: SYNC_STATUS.SYNCED, syncedAt: now, updatedAt: now, lastError: null,
    });
  }

  /** Mark rows as failed; they stay in the queue and are retried next run. */
  function markFailed(storeName, ids, errorMessage) {
    if (!ids.length) return Promise.resolve(0);
    return db[storeName].where(':id').anyOf(ids).modify((rec) => {
      rec.syncStatus = SYNC_STATUS.FAILED;
      rec.syncAttempts = (rec.syncAttempts || 0) + 1;
      rec.lastError = String(errorMessage || 'Unknown error').slice(0, 200);
      rec.updatedAt = new Date().toISOString();
    });
  }

  /** Delete a record — only before it has been synced and not while uploading. */
  async function deleteUnsynced(storeName, id) {
    if (inFlight.has(flightKey(storeName, id))) {
      throw new Error('This entry is uploading right now. Try again in a moment.');
    }
    const rec = await db[storeName].get(id);
    if (!rec) return false;
    if (rec.syncStatus === SYNC_STATUS.SYNCED) {
      throw new Error('This record is already in Google Sheets; correct it there.');
    }
    await db[storeName].delete(id);
    return true;
  }

  /** Remove synced rows older than the retention window. Pending/failed rows are NEVER pruned. */
  function pruneSynced(storeName) {
    const cutoff = new Date(Date.now() - SYNC_CONFIG.SYNCED_RETENTION_DAYS * 86400000).toISOString();
    return db[storeName]
      .where('syncStatus').equals(SYNC_STATUS.SYNCED)
      .filter((r) => !!r.syncedAt && r.syncedAt < cutoff)
      .delete();
  }

  /* ------------------------------------------------------------------
   * 6. VALIDATION
   * ------------------------------------------------------------------ */

  const ID_PATTERN = /^[A-Z0-9][A-Z0-9\-_/ ]{0,19}$/;

  function validateDate(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Please pick a date.';
    if (date > todayLocal()) return 'Date cannot be in the future.';
    return null;
  }

  function validateMilk(form) {
    const cowId = form.cowId.value.trim().toUpperCase();
    const milkSession = form.session.value;
    const litres = parseFloat(form.litres.value);
    const date = form.date.value;

    if (!cowId) return { ok: false, error: 'Choose a cow.' };
    if (!ID_PATTERN.test(cowId)) return { ok: false, error: 'That cow ID is not valid.' };
    if (!MILK_SESSIONS.includes(milkSession)) return { ok: false, error: 'Choose Morning, Afternoon or Evening.' };
    if (!Number.isFinite(litres) || litres <= 0) return { ok: false, error: 'Enter litres greater than 0.' };
    if (litres > 60) return { ok: false, error: 'Litres look too high for one session (max 60).' };
    const dateErr = validateDate(date);
    if (dateErr) return { ok: false, error: dateErr };

    return { ok: true, data: { cowId, session: milkSession, litres: round1(litres), date } };
  }

  function validateCalf(form) {
    const calfId = form.calfId.value.trim().toUpperCase();
    const feedType = form.feedType.value;
    const quantityKg = parseFloat(form.quantityKg.value);
    const date = form.date.value;
    // v5.12: milk is measured in litres unless kg is chosen; pellets and hay are always kg.
    const unit = feedType === 'Milk' ? (form.unit && form.unit.value === 'kg' ? 'kg' : 'L') : 'kg';

    if (!calfId) return { ok: false, error: 'Choose a calf.' };
    if (!ID_PATTERN.test(calfId)) return { ok: false, error: 'That calf ID is not valid.' };
    if (!FEED_TYPES.includes(feedType)) return { ok: false, error: 'Choose a feed type.' };
    if (!Number.isFinite(quantityKg) || quantityKg <= 0) return { ok: false, error: 'Enter a quantity greater than 0.' };
    if (quantityKg > 50) return { ok: false, error: `Quantity looks too high (max 50 ${unit}).` };
    const dateErr = validateDate(date);
    if (dateErr) return { ok: false, error: dateErr };

    return { ok: true, data: { calfId, feedType, quantityKg: round1(quantityKg), unit, date } };
  }

  /* ------------------------------------------------------------------
   * 7. FORM SUBMIT HANDLERS
   * ------------------------------------------------------------------
   * validate -> herd check -> duplicate check -> save to IndexedDB -> reset -> queue sync.
   * Forms are only reachable while signed in (see section 10).
   * The animal's current name is saved with each entry (cowName / calfName).
   * ------------------------------------------------------------------ */

  async function handleMilkSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const btn = form.querySelector('button[type="submit"]');
    showFormError('milk', null);

    if (!session) { showAuthScreen('signin'); return; }

    const result = validateMilk(form);
    if (!result.ok) { showFormError('milk', result.error); return; }
    const { cowId, session: milkSession, date } = result.data;
    const cow = herd ? herd.getAnimal(cowId) : null;
    const who = cow ? cow.name : cowId;

    // A cow not marked Lactating may simply have calved since her status was
    // last updated, so warn rather than block.
    if (cow && cow.milkingStatus !== 'Lactating' &&
        !confirm(`${who} is marked "${cow.milkingStatus}" in the herd register.\nSave the milk anyway?\n\n(Update her milking status in the Herd tab after she calves.)`)) {
      return;
    }

    btn.disabled = true;
    try {
      const dup = await findMilkDuplicate(cowId, milkSession, date);
      if (dup && !confirm(`${who} already has ${dup.litres} L for ${milkSession} on ${fmtDay(date)}.\nSave another entry anyway?`)) {
        return;
      }

      await addMilkLog({ ...result.data, cowName: cow ? cow.name : '' });
      toast(`Saved: ${who} · ${result.data.litres} L (${milkSession})`);

      // Move on to the next milking cow so a whole session is quick to enter.
      form.cowId.value = herd ? herd.nextMilkingCow(cowId) : '';
      form.litres.value = '';
      (form.cowId.value ? form.litres : form.cowId).focus();

      requestSync('new-record', SYNC_CONFIG.SAVE_DEBOUNCE_MS);
    } catch (err) {
      console.error('Milk save failed:', err);
      toast('Could not save on this phone: ' + (err.message || err), 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleCalfSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const btn = form.querySelector('button[type="submit"]');
    showFormError('calf', null);

    if (!session) { showAuthScreen('signin'); return; }

    const result = validateCalf(form);
    if (!result.ok) { showFormError('calf', result.error); return; }
    const { calfId, feedType, date, unit } = result.data;
    const calfAnimal = herd ? herd.getAnimal(calfId) : null;
    const who = calfAnimal ? calfAnimal.name : calfId;

    // v5.12: more milk than the weaning plan for that day → ask first (weaning.js).
    if (feedType === 'Milk' && weaning) {
      const warn = await weaning.checkFeed(calfId, date, unit === 'kg' ? result.data.quantityKg / 1.03 : result.data.quantityKg);
      if (warn && !confirm(`${warn}\n\nSave anyway?`)) return;
    }

    btn.disabled = true;
    try {
      const dup = await findCalfDuplicate(calfId, feedType, date);
      // A second milk feeding the same day is normal (morning and evening): only pellets / hay are checked.
      if (dup && feedType !== 'Milk' && !confirm(`${who} already has ${dup.quantityKg} ${unitOf(dup)} of ${feedType} on ${fmtDay(date)}.\nSave another feeding anyway?`)) {
        return;
      }

      await addCalfLog({ ...result.data, calfName: calfAnimal ? calfAnimal.name : '' });
      toast(`Saved: ${who} · ${result.data.quantityKg} ${unit} ${feedType}`);

      form.calfId.value = '';
      form.quantityKg.value = '';
      form.calfId.focus();

      requestSync('new-record', SYNC_CONFIG.SAVE_DEBOUNCE_MS);
    } catch (err) {
      console.error('Calf save failed:', err);
      toast('Could not save on this phone: ' + (err.message || err), 'error');
    } finally {
      btn.disabled = false;
    }
  }

  /* ------------------------------------------------------------------
   * 8. TAB NAVIGATION
   * ------------------------------------------------------------------ */

  const TAB_STYLES = {
    milk: { active: ['bg-farm-700', 'text-white', 'shadow'], idle: ['text-slate-600', 'hover:bg-slate-100'] },
    calf: { active: ['bg-calf-600', 'text-white', 'shadow'], idle: ['text-slate-600', 'hover:bg-slate-100'] },
    herd: { active: ['bg-sky-700', 'text-white', 'shadow'], idle: ['text-slate-600', 'hover:bg-slate-100'] },
    sales: { active: ['bg-violet-700', 'text-white', 'shadow'], idle: ['text-slate-600', 'hover:bg-slate-100'] },
    reports: { active: ['bg-teal-700', 'text-white', 'shadow'], idle: ['text-slate-600', 'hover:bg-slate-100'] },
    expenses: { active: ['bg-rose-700', 'text-white', 'shadow'], idle: ['text-slate-600', 'hover:bg-slate-100'] },
    fodder: { active: ['bg-lime-700', 'text-white', 'shadow'], idle: ['text-slate-600', 'hover:bg-slate-100'] },
  };

  function activateTab(name) {
    if (!TAB_STYLES[name]) name = 'milk';
    if (isViewer()) name = 'reports'; // v5.11: view-only users see the Reports tab only

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const tab = btn.dataset.tab;
      const isActive = tab === name;
      const styles = TAB_STYLES[tab];
      btn.classList.remove(...styles.active, ...styles.idle);
      btn.classList.add(...(isActive ? styles.active : styles.idle));
      btn.setAttribute('aria-selected', String(isActive));
      $(`#panel-${tab}`).classList.toggle('hidden', !isActive);
    });

    lsSet(TAB_KEY, name);

    // Opening the Herd or Sales tab refreshes the lists and balances from the sheet (throttled).
    if ((name === 'herd' || name === 'sales') && session && navigator.onLine &&
        Date.now() - lastPullAt() > SYNC_CONFIG.HERD_OPEN_PULL_MS) {
      sync.forcePull = true;
      requestSync('herd-open', 0);
    }
  }

  /* ------------------------------------------------------------------
   * 9. STATUS UI
   * ------------------------------------------------------------------
   * One state object drives the header badge and detail line.
   *   sync: 'idle' | 'syncing' | 'error' | 'unconfigured' | 'auth'
   *   ('auth' = records are waiting but a fresh Google sign-in is needed)
   * ------------------------------------------------------------------ */

  const status = {
    pending: 0,
    online: navigator.onLine,
    sync: 'idle',
    lastError: null,
    lastSyncAt: lsGet(LAST_SYNC_KEY),
  };

  function setStatus(patch) {
    Object.assign(status, patch);
    renderStatus();
  }

  const DOT_CLASSES = ['bg-slate-300', 'bg-green-300', 'bg-red-400', 'bg-yellow-200', 'bg-orange-300', 'animate-pulse'];
  const BADGE_BG = ['bg-white/15', 'bg-calf-500', 'bg-farm-600'];

  function renderStatus() {
    const { pending, online, sync: syncState, lastError, lastSyncAt } = status;
    const plural = pending === 1 ? '' : 's';

    let dot, label, detail;
    if (syncState === 'unconfigured') {
      dot = ['bg-slate-300']; label = 'Not set up';
      detail = 'Add the Apps Script URL in app.js to start uploading';
    } else if (!online) {
      dot = ['bg-red-400']; label = 'Offline';
      detail = pending ? 'Saved on this phone · uploads when back online' : 'Offline · everything is uploaded';
    } else if (syncState === 'auth') {
      dot = ['bg-orange-300']; label = 'Sign in';
      detail = lastError || `Tap to sign in again and upload ${pending} record${plural}`;
    } else if (syncState === 'syncing') {
      dot = ['bg-yellow-200', 'animate-pulse']; label = 'Syncing…';
      detail = pending ? `Uploading ${pending} record${plural}…` : 'Updating the herd and customer lists…';
    } else if (syncState === 'error') {
      dot = ['bg-orange-300']; label = 'Sync error';
      detail = lastError ? `Will retry · ${lastError}` : 'Will retry automatically';
    } else {
      dot = ['bg-green-300']; label = 'Online';
      detail = lastSyncAt ? `Last sync ${formatSyncTime(lastSyncAt)}` : 'Not synced yet';
    }

    const dotEl = $('#network-dot');
    dotEl.classList.remove(...DOT_CLASSES);
    dotEl.classList.add(...dot);
    $('#network-label').textContent = label;
    $('#pending-count').textContent = pending;
    $('#sync-detail').textContent = detail;

    const badge = $('#sync-badge');
    badge.classList.remove(...BADGE_BG);
    badge.classList.add(pending > 0 ? 'bg-calf-500' : 'bg-farm-600');
    badge.title = `${detail}. Tap to sync now.`;
    badge.setAttribute('aria-label', `${label}. ${pending} pending. ${detail}. Tap to sync now.`);
  }

  const STATUS_CHIP = {
    pending: '<span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-calf-100 text-calf-700">Pending</span>',
    failed: '<span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700">Retrying</span>',
    synced: '<span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-farm-100 text-farm-800">Synced</span>',
  };

  /** editable (milk only, v5.8.2): an Edit button on every entry; cancelled entries are struck through. */
  function renderRecent(listEl, records, describe, storeName, editable = false) {
    if (!records.length) {
      listEl.innerHTML = '<li class="text-sm text-slate-400 px-1">No entries yet.</li>';
      return;
    }
    listEl.innerHTML = records.map((r) => {
      if (r.voided) {
        return `
        <li class="flex items-center justify-between gap-3 bg-white/60 rounded-xl px-4 py-3 shadow-sm">
          <div class="min-w-0 line-through text-slate-400">
            <p class="font-semibold text-sm truncate">${describe(r)}</p>
            <p class="text-xs">${esc(fmtDay(r.date))}</p>
          </div>
          <span class="shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-500">Cancelled</span>
        </li>`;
      }
      const canDelete = r.syncStatus !== SYNC_STATUS.SYNCED;
      const errorLine = r.syncStatus === SYNC_STATUS.FAILED && r.lastError
        ? `<p class="text-xs text-red-600 truncate" title="${esc(r.lastError)}">${esc(r.lastError)}</p>`
        : '';
      return `
        <li class="flex items-center justify-between gap-3 bg-white rounded-xl px-4 py-3 shadow-sm">
          <div class="min-w-0">
            <p class="font-semibold text-sm truncate">${describe(r)}</p>
            <p class="text-xs text-slate-500">${esc(fmtDay(r.date))}</p>
            ${errorLine}
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${r.corrected ? '<span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">Corrected</span>' : STATUS_CHIP[r.syncStatus] || ''}
            ${editable ? `<button type="button" class="edit-btn text-xs font-semibold text-farm-700 underline px-1" data-id="${r.id}" aria-label="Edit entry">Edit</button>` : ''}
            ${canDelete ? `<button type="button" class="del-btn text-slate-400 hover:text-red-600 text-lg leading-none px-1"
                 data-store="${storeName}" data-id="${r.id}" aria-label="Delete entry">&times;</button>` : ''}
          </div>
        </li>`;
    }).join('');
  }

  const MILK_MORE_LIMIT = 40;
  let milkRecentRows = [];
  let milkShowAll = false;
  function renderMilkRecent() {
    const rows = milkShowAll ? milkRecentRows : milkRecentRows.slice(0, RECENT_LIMIT);
    renderRecent($('#milk-recent'), rows,
      (r) => `${esc(r.cowName || r.cowId)} · ${r.litres} L <span class="font-normal text-slate-500">${esc(r.session)}</span>`,
      STORES.MILK, true);
    const more = $('#milk-more');
    if (more) {
      more.classList.toggle('hidden', milkRecentRows.length <= RECENT_LIMIT);
      more.textContent = milkShowAll ? 'Show fewer' : `Show more (last ${milkRecentRows.length})`;
    }
  }

  /** liveQuery re-runs whenever the tables it read change, so the UI
   *  never needs manual refresh. */
  function startLiveViews() {
    const { liveQuery } = Dexie;

    liveQuery(countPending).subscribe({
      next: (pending) => setStatus({ pending }),
      error: (e) => console.error('Badge query failed:', e),
    });

    // Milk: the last MILK_MORE_LIMIT entries are read; RECENT_LIMIT shown until "Show more".
    liveQuery(() => db[STORES.MILK].orderBy('createdAt').reverse().limit(MILK_MORE_LIMIT).toArray())
      .subscribe({
        next: (rows) => { milkRecentRows = rows; renderMilkRecent(); },
        error: (e) => console.error('Milk list query failed:', e),
      });

    liveQuery(() => db[STORES.CALF].orderBy('createdAt').reverse().limit(RECENT_LIMIT).toArray())
      .subscribe({
        next: (rows) => renderRecent($('#calf-recent'), rows,
          (r) => `${esc(r.calfName || r.calfId)} · ${r.quantityKg} ${unitOf(r)} <span class="font-normal text-slate-500">${esc(r.feedType)}</span>`,
          STORES.CALF),
        error: (e) => console.error('Calf list query failed:', e),
      });

    // The cow and calf dropdowns are filled by herd.js from the herd register.
  }

  async function handleListClick(event) {
    const edit = event.target.closest('.edit-btn');
    if (edit) {
      if (milkUse) milkUse.openEdit(Number(edit.dataset.id));
      else toast('Editing needs milkuse.js: reload the app', 'error');
      return;
    }
    const btn = event.target.closest('.del-btn');
    if (!btn) return;
    if (!confirm('Delete this entry from the phone? It has not been uploaded yet.')) return;
    try {
      await deleteUnsynced(btn.dataset.store, Number(btn.dataset.id));
      toast('Entry deleted', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  /* ------------------------------------------------------------------
   * 10. AUTHENTICATION (Google Identity Services)
   * ------------------------------------------------------------------
   * Two separate jobs:
   *
   * A) Opening the app (works offline). After the first online sign-in,
   *    the user's name/email and Google ID token are kept in localStorage
   *    (SESSION_KEY). On later launches — even with no signal — the app
   *    opens straight to the forms. This is a convenience lock for the
   *    phone, NOT the security boundary: anyone holding the phone is
   *    treated as the signed-in user until they log out.
   *
   * B) Writing to Google Sheets (the real security). Every upload carries
   *    the Google ID token. Code.gs asks Google to verify it, checks it
   *    was issued for YOUR client ID, and checks the email is on the
   *    ALLOWED_EMAILS list. Nobody else can add rows, even if they read
   *    this file.
   *
   * ID tokens expire after 1 hour. Entries saved offline are uploaded
   * later, so when a token has expired the app first tries a silent
   * re-sign-in (Google One Tap with auto-select). If Google needs a tap,
   * the badge turns orange ("Sign in") and the records wait safely on the
   * phone until the user signs in again.
   * ------------------------------------------------------------------ */

  /** Current session: { email, name, givenName, sub, idToken, tokenExp (ms), signedInAt } */
  let session = null;

  const auth = {
    gisPromise: null,        // resolves to google.accounts.id once loaded
    gisInitialized: false,
    silentRefreshTried: false,
    screenMode: null,        // null (hidden) | 'signin' | 'reauth'
  };

  function isClientIdConfigured() {
    const id = AUTH_CONFIG.GOOGLE_CLIENT_ID.trim();
    return /^[\w-]+\.apps\.googleusercontent\.com$/.test(id) && !id.startsWith('YOUR_');
  }

  function loadSession() {
    try {
      const s = JSON.parse(lsGet(SESSION_KEY) || 'null');
      if (!s || typeof s.email !== 'string' || !s.email.includes('@')) return null;
      return s;
    } catch {
      return null;
    }
  }

  function saveSession(s) { lsSet(SESSION_KEY, JSON.stringify(s)); }

  function hasFreshToken() {
    return !!(session && session.idToken && Number(session.tokenExp) - Date.now() > AUTH_CONFIG.TOKEN_EXPIRY_MARGIN_MS);
  }

  /** Mark the stored token as expired (e.g. the server rejected it). */
  function expireToken() {
    if (!session) return;
    session.tokenExp = 0;
    saveSession(session);
  }

  /** Decode the middle (payload) part of a JWT. Base64url + UTF-8 safe,
   *  so names with accents or non-Latin letters display correctly.
   *  NOTE: this only READS the token; the signature is verified on the
   *  server by Code.gs, which is what actually grants access. */
  function decodeJwtPayload(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) throw new Error('Not a JWT');
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    b64 += '='.repeat((4 - (b64.length % 4)) % 4);
    const binary = atob(b64);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  /** Basic local sanity checks on the token claims. Returns an error message or null. */
  function checkClaims(c) {
    if (!c || typeof c !== 'object') return 'Google returned an unreadable sign-in.';
    if (!GOOGLE_ISSUERS.includes(c.iss)) return 'This sign-in did not come from Google.';
    if (c.aud !== AUTH_CONFIG.GOOGLE_CLIENT_ID.trim()) return 'This sign-in was issued for a different app.';
    if (c.email_verified !== true) return 'Your Google email address is not verified.';
    if (typeof c.email !== 'string' || !c.email.includes('@')) return 'Google did not share an email address.';
    if (!Number.isFinite(c.exp) || c.exp * 1000 <= Date.now()) return 'This sign-in has already expired. Please try again.';
    return null;
  }

  /** Load Google's script. The <script id="gis-script"> tag in index.html
   *  records success/failure in data attributes; if it failed (e.g. the app
   *  was opened offline) a fresh copy is injected once we are online. */
  function loadGis() {
    if (auth.gisPromise) return auth.gisPromise;

    auth.gisPromise = new Promise((resolve, reject) => {
      const api = () => window.google && window.google.accounts && window.google.accounts.id;
      if (api()) { resolve(api()); return; }
      if (!navigator.onLine) { reject(new Error('offline')); return; }

      let el = document.getElementById('gis-script');
      if (!el || el.dataset.failed === '1') {
        if (el) el.remove();
        el = document.createElement('script');
        el.id = 'gis-script';
        el.src = 'https://accounts.google.com/gsi/client';
        el.async = true;
        document.head.appendChild(el);
      }

      const timer = setTimeout(() => reject(new Error('timeout')), AUTH_CONFIG.GIS_LOAD_TIMEOUT_MS);
      el.addEventListener('load', () => {
        clearTimeout(timer);
        if (api()) resolve(api()); else reject(new Error('Google Sign-In loaded without its API'));
      }, { once: true });
      el.addEventListener('error', () => {
        clearTimeout(timer);
        el.dataset.failed = '1';
        reject(new Error('Could not load Google Sign-In'));
      }, { once: true });
    });

    // Allow a later retry if this attempt failed.
    auth.gisPromise.catch(() => { auth.gisPromise = null; });
    return auth.gisPromise;
  }

  async function initGis() {
    const gid = await loadGis();
    if (!auth.gisInitialized) {
      gid.initialize({
        client_id: AUTH_CONFIG.GOOGLE_CLIENT_ID.trim(),
        callback: handleCredentialResponse,
        auto_select: true,             // returning users are signed in without a tap where Google allows
        cancel_on_tap_outside: false,
        itp_support: true,
        use_fedcm_for_prompt: true,    // Chrome's FedCM sign-in sheet (Google's current recommendation)
        context: 'signin',
      });
      auth.gisInitialized = true;
    }
    return gid;
  }

  /* ---------- Sign-in screen ---------- */

  function setAuthMessage(text) { $('#auth-message').textContent = text; }

  function setAuthError(text) {
    const el = $('#auth-error');
    el.textContent = text || '';
    show(el, !!text);
  }

  function setAuthBusy(text) {
    const el = $('#auth-status');
    el.textContent = text || '';
    show(el, !!text);
  }

  /** mode 'signin': nobody is signed in (forms hidden, no way past).
   *  mode 'reauth': signed in, but uploads need a fresh Google sign-in;
   *                 "Not now" returns to the forms. */
  async function showAuthScreen(mode) {
    auth.screenMode = mode;
    show($('#app-main'), false);
    show($('#auth-screen'), true);
    show($('#auth-cancel'), mode === 'reauth');
    setAuthError('');
    setAuthBusy('');

    $('#auth-title').textContent = mode === 'reauth' ? 'Sign in again to upload' : 'Sign in to Mawe Tatu Dairy';
    setAuthMessage(mode === 'reauth'
      ? 'For security, Google sign-ins last one hour. Your records are safe on this phone and will upload as soon as you sign in.'
      : 'Use your Google account. You need internet for this first sign-in; after that the app works offline.');

    await renderGoogleButton();
  }

  async function renderGoogleButton() {
    const holder = $('#g-signin-btn');
    holder.innerHTML = '';

    if (!isClientIdConfigured()) {
      setAuthError('Google Sign-In is not set up yet: add your Client ID in app.js (AUTH_CONFIG.GOOGLE_CLIENT_ID).');
      return;
    }
    if (!navigator.onLine) {
      setAuthBusy('You are offline. Connect to the internet to sign in.');
      return;
    }

    setAuthBusy('Loading Google Sign-In…');
    try {
      const gid = await initGis();
      setAuthBusy('');
      holder.innerHTML = '';
      gid.renderButton(holder, {
        type: 'standard', theme: 'filled_blue', size: 'large',
        text: 'signin_with', shape: 'pill', logo_alignment: 'left',
        width: Math.min(300, holder.clientWidth || 300),
      });
      gid.prompt(); // also offer One Tap / account chooser
    } catch (err) {
      console.warn('Google Sign-In unavailable:', err);
      setAuthBusy('');
      setAuthError(navigator.onLine
        ? 'Could not load Google Sign-In. Check your connection and try again.'
        : 'You are offline. Connect to the internet to sign in.');
    }
  }

  function hideAuthScreen() {
    auth.screenMode = null;
    show($('#auth-screen'), false);
  }

  /** Show the logging app for the signed-in user. */
  function enterApp() {
    hideAuthScreen();
    show($('#app-main'), true);
    const first = session.givenName || session.name || session.email;
    $('#user-name').textContent = first;
    $('#user-bar').title = session.email;
    $('#user-email').textContent = session.email;
    applyRole();
  }

  /* ---------- Roles (v5.11) ----------
   * The sheet decides (Code.gs: ALLOWED_EMAILS = full access, VIEWER_EMAILS = view only, OWNER_EMAILS = may
   * manage users) and refuses any write from a view-only email. The app only mirrors it: a viewer sees the
   * Reports tab alone, and an owner gets the Users button. The role comes with verifySession at sign-in and
   * at start-up, and a READ_ONLY reply switches the phone to view-only at once.
   */
  const isViewer = () => !!(session && session.role === 'viewer');
  function applyRole() {
    const viewer = isViewer();
    const nav = document.querySelector('nav[aria-label="Choose a section"]');
    show(nav, !viewer);
    show($('#ro-banner'), viewer);
    show($('#users-btn'), !!(session && session.owner && !viewer));
    if (viewer) activateTab('reports');
  }
  /** Ask the sheet for this person's current role (when online with a fresh sign-in). */
  async function refreshRole() {
    if (!session || !hasFreshToken() || !navigator.onLine) return;
    const v = await verifyWithServer(session.idToken);
    if (v.result === 'forbidden') { endSession(); await showAuthScreen('signin'); setAuthError(`${session ? session.email : 'This account'} no longer has access. Ask the farm owner.`); return; }
    if (v.result !== 'ok' || !session) return;
    if (v.role !== session.role || !!v.owner !== !!session.owner) {
      const was = session.role;
      session.role = v.role; session.owner = !!v.owner;
      saveSession(session);
      applyRole();
      if (was && was !== v.role) toast(v.role === 'viewer' ? 'Your access is now view only' : 'You now have full access', 'info');
      if (v.role === 'editor' && was === 'viewer') activateTab('milk');
    }
  }

  /* ---------- Users screen (owners only, v5.11) ---------- */
  function usersError(m) { const el = $('#users-error'); el.textContent = m || ''; show(el, !!m); }
  function renderUsers(u) {
    const row = (email, role) => {
      const owner = (u.owners || []).includes(email);
      return `<li class="flex items-center justify-between gap-2 border-t border-slate-100 py-2 first:border-0">
        <span class="min-w-0 text-sm truncate">${esc(email)}${owner ? ' <span class="text-[11px] font-semibold text-farm-800">(owner)</span>' : ''}</span>
        ${owner ? '<span class="text-xs text-slate-500 shrink-0">Full access</span>' : `<select class="users-role hf-input !w-auto !py-1.5 text-sm shrink-0" data-email="${esc(email)}">
          <option value="editor"${role === 'editor' ? ' selected' : ''}>Full access</option>
          <option value="viewer"${role === 'viewer' ? ' selected' : ''}>View only</option>
          <option value="none">Remove</option></select>`}
      </li>`;
    };
    $('#users-list').innerHTML = (u.editors || []).map((e) => row(e, 'editor')).join('') + (u.viewers || []).map((e) => row(e, 'viewer')).join('')
      || '<li class="text-sm text-slate-400">No users.</li>';
  }
  async function openUsers() {
    usersError('');
    show($('#users-sheet'), true);
    $('#users-list').innerHTML = '<li class="text-sm text-slate-400">Loading…</li>';
    if (!navigator.onLine) { usersError('Managing users needs internet.'); return; }
    try { renderUsers(await callServer({ action: 'listUsers' })); } catch (err) { usersError(err.message || String(err)); }
  }
  async function setRole(email, role) {
    usersError('');
    const label = { editor: 'full access', viewer: 'view only', none: 'no access' }[role];
    if (!confirm(`Give ${email} ${label}?`)) { openUsers(); return; }
    try {
      renderUsers(await callServer({ action: 'setUserRole', email, role }));
      toast(`${email}: ${label}. It applies the next time they open the app.`, 'success');
    } catch (err) { usersError(err.message || String(err)); openUsers(); }
  }

  /* ---------- Google callback ---------- */

  /** Called by Google with { credential: <ID token JWT> } after a button
   *  click, One Tap or a silent auto-select. */
  async function handleCredentialResponse(response) {
    const token = response && response.credential;
    let claims;
    try {
      claims = decodeJwtPayload(token);
    } catch {
      reportAuthProblem('Google returned an unreadable sign-in. Please try again.');
      return;
    }
    const problem = checkClaims(claims);
    if (problem) { reportAuthProblem(problem); return; }

    // Ask the server whether this account may use the farm app, so a
    // stranger gets a clear message now rather than failed uploads later.
    if (auth.screenMode) setAuthBusy('Checking access…');
    const verdict = await verifyWithServer(token);
    setAuthBusy('');

    if (verdict.result === 'forbidden') {
      try { window.google.accounts.id.disableAutoSelect(); } catch { /* ignore */ }
      if (session && session.email === claims.email.toLowerCase()) {
        // An existing user was removed from the allowed list: sign them out.
        endSession();
      }
      if (!auth.screenMode) await showAuthScreen('signin');
      setAuthError(`${claims.email} is not allowed to use this farm app. Ask the farm owner to add it.`);
      return;
    }
    if (verdict.result === 'invalid') {
      reportAuthProblem(verdict.message || 'The farm server could not confirm this sign-in.');
      return;
    }
    // 'ok' or 'unknown' (server unreachable / not set up): accept the sign-in.
    // The server still checks every upload, so nothing is weakened.

    const isNewUser = !session || session.email !== claims.email.toLowerCase();
    session = {
      email: claims.email.toLowerCase(),
      name: claims.name || claims.email,
      givenName: claims.given_name || '',
      sub: claims.sub,
      idToken: token,
      tokenExp: claims.exp * 1000,
      signedInAt: new Date().toISOString(),
      // v5.11: role from the sheet; offline sign-in keeps the last known role for this person.
      role: verdict.result === 'ok' ? verdict.role : (!isNewUser && session && session.role) || 'editor',
      owner: verdict.result === 'ok' ? verdict.owner : !!(!isNewUser && session && session.owner),
    };
    saveSession(session);
    auth.silentRefreshTried = false;

    enterApp();
    toast(isNewUser ? `Welcome, ${session.givenName || session.name}` : 'Signed in · uploading records', 'success');

    sync.consecutiveFailures = 0;
    requestSync('signed-in', 0);
  }

  function reportAuthProblem(message) {
    if (auth.screenMode) {
      setAuthError(message);
    } else {
      // Happened during a silent refresh: keep working, show it on the badge.
      setStatus({ sync: 'auth', lastError: message });
    }
  }

  /** Check the token with Apps Script (action: verifySession).
   *  Returns { result: 'ok' | 'forbidden' | 'invalid' | 'unknown', message? }. */
  async function verifyWithServer(idToken) {
    if (!isEndpointConfigured() || !navigator.onLine) return { result: 'unknown' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUTH_CONFIG.VERIFY_TIMEOUT_MS);
    try {
      const res = await fetch(SYNC_CONFIG.ENDPOINT_URL.trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'verifySession', idToken }),
        redirect: 'follow',
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
      });
      if (!res.ok) return { result: 'unknown' };
      const data = JSON.parse(await res.text());
      if (data.status === 'success') return { result: 'ok', role: data.role === 'viewer' ? 'viewer' : 'editor', owner: !!data.owner };
      if (data.code === 'AUTH_FORBIDDEN') return { result: 'forbidden', message: data.message };
      if (data.code === 'AUTH_INVALID') return { result: 'invalid', message: data.message };
      return { result: 'unknown' };
    } catch {
      return { result: 'unknown' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Try to get a fresh token without bothering the user (One Tap
   *  auto-select). At most once per app visit; if Google needs a tap,
   *  the badge shows "Sign in" instead. */
  async function trySilentRefresh() {
    if (auth.silentRefreshTried || !navigator.onLine || !isClientIdConfigured()) return;
    auth.silentRefreshTried = true;
    try {
      const gid = await initGis();
      gid.prompt(); // on success Google calls handleCredentialResponse
    } catch (err) {
      console.warn('Silent sign-in refresh unavailable:', err);
    }
  }

  /* ---------- Logout ---------- */

  function endSession() {
    lsRemove(SESSION_KEY);
    session = null;
    clearTimeout(sync.timer);
  }

  async function handleLogout() {
    const pending = status.pending;
    const message = pending
      ? `${pending} record${pending === 1 ? ' has' : 's have'} not uploaded yet. ` +
        'They stay safely on this phone and will upload after the next sign-in.\n\nLog out now?'
      : 'Log out of Mawe Tatu Dairy?';
    if (!confirm(message)) return;

    endSession();
    try {
      // Stop Google from silently signing the same account back in.
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
    } catch { /* ignore */ }

    setStatus({ sync: isEndpointConfigured() ? 'idle' : 'unconfigured', lastError: null });
    await showAuthScreen('signin');
    toast('Logged out', 'info');
  }

  /* ------------------------------------------------------------------
   * 11. SYNC ENGINE
   * ------------------------------------------------------------------
   * When it runs: app start, back online, app back in the foreground,
   * 2 s after a save, every 60 s, after signing in, badge tap, and on a
   * backoff schedule (30 s → 15 min) after failures.
   *
   * A run, in order:
   *   1. Animals with unsent edits → upsertAnimals (batches of 25). Animals
   *      go first so a cow added offline is in the sheet before her milk.
   *   2. Milk and calf entries → appendRecords (batches of 25).
   *   3. When due, download the herd list → listAnimals → herd.mergePulled.
   *      Due = startup, sign-in, badge tap, Herd tab opened (≥ 2 min since
   *      the last download), every 10 min, or after a 'stale' upload.
   * Only server-confirmed rows/animals are marked synced.
   *   • network error (offline/timeout): rows untouched, retry later
   *   • server error: rows marked failed with the reason, retried
   *   • auth error (token expired / not allowed): rows untouched, the
   *     badge asks the user to sign in; no pointless retries meanwhile
   * Resending is safe: Code.gs skips clientIds it already has, and for
   * animals keeps whichever version has the newer updatedAt.
   *
   * Server contract (Code.gs):
   *   Request (POST, text/plain to avoid a CORS preflight):
   *     { action: 'appendRecords', idToken, sheet, records: [ {...}, … ] }
   *     { action: 'upsertAnimals', idToken, records: [ {...}, … ] }
   *     { action: 'listAnimals', idToken }
   *   Response:
   *     { status: 'success', results: [ { clientId, status: 'saved'|'duplicate'|'rejected', error? } ] }
   *     { status: 'success', results: [ { animalId, status: 'saved'|'duplicate'|'stale'|'rejected', error? } ] }
   *     { status: 'success', animals: [ {...}, … ] }
   *     { status: 'error', code?, message }   code: AUTH_EXPIRED | AUTH_INVALID | AUTH_FORBIDDEN
   * ------------------------------------------------------------------ */

  class SyncError extends Error {
    /** kind: 'network' (retry later) | 'server' (rows marked failed) | 'auth' (needs sign-in) */
    constructor(message, kind) {
      super(message);
      this.name = 'SyncError';
      this.kind = kind;
    }
  }

  const AUTH_ERROR_CODES = ['AUTH_EXPIRED', 'AUTH_INVALID', 'AUTH_FORBIDDEN'];

  const sync = {
    timer: null,
    running: false,
    rerunRequested: false,
    consecutiveFailures: 0,
    forcePull: false,        // download the herd list on the next run regardless of the interval
  };

  function isEndpointConfigured() {
    return /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(SYNC_CONFIG.ENDPOINT_URL.trim());
  }

  /** Schedule a sync run after `delayMs`. A newer request replaces an older one. */
  function requestSync(reason, delayMs = 0) {
    if (FORCED_PULL_REASONS.includes(reason)) sync.forcePull = true;
    clearTimeout(sync.timer);
    sync.timer = setTimeout(() => runSync(reason), delayMs);
  }

  /** When the herd list was last downloaded (ms since epoch, 0 = never). */
  function lastPullAt() { return Number(lsGet(LAST_PULL_KEY)) || 0; }

  function isPullDue() {
    return sync.forcePull || Date.now() - lastPullAt() > SYNC_CONFIG.HERD_PULL_INTERVAL_MS;
  }

  function backoffDelay(failures) {
    const exp = Math.min(SYNC_CONFIG.RETRY_MAX_MS, SYNC_CONFIG.RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
    return Math.round(exp * (0.8 + Math.random() * 0.4)); // ±20 % jitter
  }

  /** Run fn under a cross-tab lock so two open tabs never upload the same rows. */
  async function withSyncLock(fn) {
    if (navigator.locks && typeof navigator.locks.request === 'function') {
      return navigator.locks.request(SYNC_LOCK_NAME, { ifAvailable: true }, async (lock) => {
        if (!lock) return { skipped: true };
        return fn();
      });
    }
    return fn();
  }

  async function runSync(reason) {
    clearTimeout(sync.timer);

    if (!isEndpointConfigured()) {
      setStatus({ sync: 'unconfigured' });
      return;
    }
    if (!navigator.onLine) {
      setStatus({ online: false });
      return; // the 'online' event restarts syncing
    }
    if (sync.running) {
      sync.rerunRequested = true;
      return;
    }

    sync.running = true;
    let nextDelay = SYNC_CONFIG.INTERVAL_MS;
    let schedule = true;

    try {
      const pendingNow = await countPending();
      const pullDue = isPullDue();
      const herdEmpty = (!!herd && herd.isEmpty()) || (!!sales && sales.isEmpty());

      if (pendingNow === 0 && !pullDue) {
        setStatus({ sync: 'idle', lastError: null });
      } else if (!session) {
        // Signed out: records wait until somebody signs in.
        if (pendingNow > 0) {
          setStatus({ sync: 'auth', lastError: `Sign in to upload ${pendingNow} record${pendingNow === 1 ? '' : 's'}` });
          schedule = false;
        } else {
          setStatus({ sync: 'idle', lastError: null });
        }
      } else if (!hasFreshToken()) {
        if (pendingNow > 0 || herdEmpty) {
          setStatus({ sync: 'auth', lastError: pendingNow > 0 ? null : 'Sign in again to download the herd and customer lists' });
          trySilentRefresh(); // on success, handleCredentialResponse restarts sync
          schedule = false;
        } else {
          // Only a routine herd refresh is due: it can wait for the next sign-in.
          setStatus({ sync: 'idle' });
        }
      } else {
        setStatus({ sync: 'syncing' });
        const outcome = await withSyncLock(async () => {
          const totals = await syncAllStores();
          // A 'stale' animal or customer means the sheet holds a newer version: fetch it now.
          if (pullDue || totals.stale > 0) {
            totals.pulled = await pullAnimals();
            await pullSales();
            // Feed prices for batch costing. Not essential: an older Apps Script
            // without listFeedPrices just means the batch form uses this phone's prices.
            if (expenses) await expenses.refreshPrices(false);
            if (fodder) await fodder.refresh(false);
            if (breeding) await breeding.refresh(false);
            if (health) await health.refresh(false);
            if (milkUse) await milkUse.refresh(false);
            if (growth) await growth.refresh(false);
            if (weaning) await weaning.refresh(false); // v5.12: calf milk from every phone, for the weaning plan
          }
          return totals;
        });

        if (!outcome.skipped) {
          const now = new Date().toISOString();
          lsSet(LAST_SYNC_KEY, now);
          sync.consecutiveFailures = 0;

          if (outcome.rejected > 0) {
            setStatus({
              sync: 'error',
              lastSyncAt: now,
              lastError: `${outcome.rejected} record${outcome.rejected === 1 ? ' was' : 's were'} rejected — see the red notes`,
            });
          } else {
            setStatus({ sync: 'idle', lastSyncAt: now, lastError: null });
          }
          if (outcome.stale > 0) {
            toast(`${outcome.stale} record${outcome.stale === 1 ? ' was' : 's were'} changed elsewhere: kept the newer version`, 'info');
          } else if (outcome.uploaded > 0 && reason === 'manual') {
            toast(`Uploaded ${outcome.uploaded} record${outcome.uploaded === 1 ? '' : 's'}`);
          } else if (reason === 'manual' && outcome.pulled && (outcome.pulled.added + outcome.pulled.updated) > 0) {
            toast('Herd list updated', 'info');
          }
        } else {
          setStatus({ sync: 'idle' });
        }
      }

      await Promise.all(PRUNE_STORES.map(pruneSynced));
    } catch (err) {
      if (err instanceof SyncError && err.kind === 'auth') {
        // Wait for a sign-in instead of retrying with a token that will fail again.
        setStatus({ sync: 'auth', lastError: err.message });
        if (err.code !== 'AUTH_FORBIDDEN') trySilentRefresh();
        schedule = false;
      } else {
        sync.consecutiveFailures += 1;
        nextDelay = backoffDelay(sync.consecutiveFailures);
        const msg = err instanceof SyncError ? err.message : `Unexpected error: ${err.message || err}`;
        console.warn(`Sync failed (${reason}); retry in ${Math.round(nextDelay / 1000)} s:`, err);
        setStatus({ sync: 'error', lastError: msg });
        if (reason === 'manual') toast(`Sync failed: ${msg}`, 'error');
      }
    } finally {
      sync.running = false;
    }

    if (sync.rerunRequested) {
      sync.rerunRequested = false;
      requestSync('rerun', 0);
    } else if (schedule && navigator.onLine) {
      requestSync('interval', nextDelay);
    }
  }

  /* ------------------------------------------------------------------
   * Corrections of uploaded breeding / health records (v5.7)
   * ------------------------------------------------------------------ */

  /** Save a correction on the phone; it uploads with the next sync (correctRecords). */
  async function queueCorrection({ sheet, id, changes, void: isVoid = false, reason = '', extra = null }) {
    const now = new Date().toISOString();
    await db[CORRECTIONS].add({
      // extra (v5.10): additional fields for the sheet, e.g. { payMethod, payRef } when a sale becomes cash.
      clientId: makeUUID(), deviceId: getDeviceId(), sheet, recordId: id, changes: changes || {}, void: !!isVoid, reason, extra: extra || null,
      updatedBy: session ? session.email : '', createdAt: now, updatedAt: now,
      syncStatus: SYNC_STATUS.PENDING, syncAttempts: 0, lastError: null, syncedAt: null,
    });
    requestSync('new-record', SYNC_CONFIG.SAVE_DEBOUNCE_MS);
  }

  /** Upload pending corrections, oldest first. A refused one is kept with its reason and shown in a toast. */
  async function syncCorrections() {
    const totals = { uploaded: 0, rejected: 0 };
    const pending = await db[CORRECTIONS].where('syncStatus').anyOf([SYNC_STATUS.PENDING, SYNC_STATUS.FAILED]).sortBy('createdAt');
    const todo = pending.filter((c) => (c.syncAttempts || 0) < 5 || c.syncStatus === SYNC_STATUS.PENDING);
    if (!todo.length) return totals;
    const reply = await callServer({ action: 'correctRecords', records: todo.map((c) => ({ ...(c.extra || {}), clientId: c.clientId, sheet: c.sheet, id: c.recordId, changes: c.changes,
      void: c.void, reason: c.reason, updatedBy: c.updatedBy, deviceId: c.deviceId, updatedAt: c.createdAt })) });
    if (!Array.isArray(reply.results)) throw new SyncError('Apps Script reply is missing the results list', 'server');
    const now = new Date().toISOString();
    for (const c of todo) {
      const res = reply.results.find((r) => r.clientId === c.clientId);
      if (!res) continue;
      if (res.status === 'saved' || res.status === 'duplicate') {
        await db[CORRECTIONS].update(c.id, { syncStatus: SYNC_STATUS.SYNCED, syncedAt: now, lastError: null });
        totals.uploaded++;
      } else {
        await db[CORRECTIONS].update(c.id, { syncStatus: SYNC_STATUS.FAILED, lastError: res.error || 'rejected', syncAttempts: (c.syncAttempts || 0) + 1 });
        totals.rejected++;
        toast(`Correction to ${c.recordId} refused: ${res.error}`, 'error');
      }
    }
    return totals;
  }

  async function syncAllStores() {
    // 1. Animals and customers first, so a cow or customer added offline
    //    exists before the entries that refer to them.
    const herdTotals = await syncAnimals();
    const custTotals = await syncCustomers();
    const totals = {
      uploaded: herdTotals.uploaded + custTotals.uploaded,
      rejected: herdTotals.rejected + custTotals.rejected,
      stale: herdTotals.stale + custTotals.stale,
    };
    // 2. Append-only entries, in APPEND_STORES order.
    for (const storeName of APPEND_STORES) {
      const { uploaded, rejected } = await syncStore(storeName);
      totals.uploaded += uploaded;
      totals.rejected += rejected;
    }
    // 3. Expense corrections and receipt photos (their expenses are in the sheet by now).
    if (expenses) {
      const x = await expenses.syncExtras();
      totals.uploaded += x.uploaded;
      totals.rejected += x.rejected;
    }
    // 4. Corrections and cancellations of breeding / health records.
    const c = await syncCorrections();
    totals.uploaded += c.uploaded;
    totals.rejected += c.rejected;
    return totals;
  }

  async function syncStore(storeName) {
    // Snapshot once per run, so a row the server keeps rejecting cannot loop forever.
    const rows = await getPending(storeName);
    const totals = { uploaded: 0, rejected: 0 };

    for (let i = 0; i < rows.length; i += SYNC_CONFIG.BATCH_SIZE) {
      const batch = rows.slice(i, i + SYNC_CONFIG.BATCH_SIZE);
      const keys = batch.map((r) => flightKey(storeName, r.id));
      keys.forEach((k) => inFlight.add(k));

      try {
        // Re-read: a row may have been deleted while earlier batches uploaded.
        const live = (await db[storeName].bulkGet(batch.map((r) => r.id)))
          .filter((r) => r && r.syncStatus !== SYNC_STATUS.SYNCED);
        if (!live.length) continue;

        let results;
        try {
          results = await postBatch(storeName, live);
        } catch (err) {
          if (err instanceof SyncError && err.kind === 'server') {
            await markFailed(storeName, live.map((r) => r.id), err.message);
          }
          throw err; // stop this run; runSync decides what happens next
        }

        const { uploaded, rejected } = await applyResults(storeName, live, results);
        totals.uploaded += uploaded;
        totals.rejected += rejected;
      } finally {
        keys.forEach((k) => inFlight.delete(k));
      }
    }
    return totals;
  }

  /**
   * Push animals with unsent edits (upsertAnimals). herd.inFlight blocks
   * renumbering or deleting an animal while its upload is under way.
   */
  async function syncAnimals() {
    const totals = { uploaded: 0, rejected: 0, stale: 0 };
    if (!herd) return totals;
    const rows = await herd.getPendingAnimals();

    for (let i = 0; i < rows.length; i += SYNC_CONFIG.BATCH_SIZE) {
      const batch = rows.slice(i, i + SYNC_CONFIG.BATCH_SIZE);
      batch.forEach((r) => herd.inFlight.add(r.animalId));

      try {
        // Re-read: an animal may have been edited, renumbered or deleted meanwhile.
        const live = (await db[ANIMALS].bulkGet(batch.map((r) => r.animalId)))
          .filter((r) => r && r.syncStatus !== SYNC_STATUS.SYNCED);
        if (!live.length) continue;

        let data;
        try {
          data = await callServer({ action: 'upsertAnimals', records: live.map(herd.toPayload) });
        } catch (err) {
          if (err instanceof SyncError && err.kind === 'server') {
            // Note the reason on each animal WITHOUT touching updatedAt (it is the version).
            const msg = String(err.message || 'Server error').slice(0, 200);
            await db[ANIMALS].where(':id').anyOf(live.map((r) => r.animalId)).modify((rec) => {
              rec.syncStatus = SYNC_STATUS.FAILED;
              rec.syncAttempts = (rec.syncAttempts || 0) + 1;
              rec.lastError = msg;
            });
          }
          throw err;
        }
        if (!Array.isArray(data.results)) {
          throw new SyncError('Apps Script reply is missing the results list', 'server');
        }

        const t = await herd.applyPushResults(live, data.results);
        totals.uploaded += t.uploaded;
        totals.rejected += t.rejected;
        totals.stale += t.stale;
      } finally {
        batch.forEach((r) => herd.inFlight.delete(r.animalId));
      }
    }
    return totals;
  }

  /** Download the herd list from the Animals sheet and merge it (listAnimals). */
  async function pullAnimals() {
    if (!herd) return { added: 0, updated: 0, removed: 0 };
    const data = await callServer({ action: 'listAnimals' });
    if (!Array.isArray(data.animals)) {
      throw new SyncError('Apps Script reply is missing the animals list', 'server');
    }
    const result = await herd.mergePulled(data.animals);
    lsSet(LAST_PULL_KEY, String(Date.now()));
    sync.forcePull = false;
    return result;
  }

  /** Push customers with unsent edits (upsertCustomers), like syncAnimals. */
  async function syncCustomers() {
    const totals = { uploaded: 0, rejected: 0, stale: 0 };
    if (!sales) return totals;
    const rows = await sales.getPendingCustomers();
    for (let i = 0; i < rows.length; i += SYNC_CONFIG.BATCH_SIZE) {
      const batch = rows.slice(i, i + SYNC_CONFIG.BATCH_SIZE);
      batch.forEach((r) => sales.inFlightCustomers.add(r.customerId));
      try {
        const live = (await db[SALES.CUSTOMERS].bulkGet(batch.map((r) => r.customerId)))
          .filter((r) => r && r.syncStatus !== SYNC_STATUS.SYNCED);
        if (!live.length) continue;
        let data;
        try {
          data = await callServer({ action: 'upsertCustomers', records: live.map(sales.customerPayload) });
        } catch (err) {
          if (err instanceof SyncError && err.kind === 'server') {
            const msg = String(err.message || 'Server error').slice(0, 200);
            await db[SALES.CUSTOMERS].where(':id').anyOf(live.map((r) => r.customerId)).modify((rec) => {
              rec.syncStatus = SYNC_STATUS.FAILED;
              rec.syncAttempts = (rec.syncAttempts || 0) + 1;
              rec.lastError = msg;
            });
          }
          throw err;
        }
        if (!Array.isArray(data.results)) throw new SyncError('Apps Script reply is missing the results list', 'server');
        const t = await sales.applyCustomerResults(live, data.results);
        totals.uploaded += t.uploaded;
        totals.rejected += t.rejected;
        totals.stale += t.stale;
      } finally {
        batch.forEach((r) => sales.inFlightCustomers.delete(r.customerId));
      }
    }
    return totals;
  }

  /** Download customers, prices, balances and recent sales (listCustomers). */
  async function pullSales() {
    if (!sales) return null;
    const data = await callServer({ action: 'listCustomers' });
    if (!Array.isArray(data.customers)) throw new SyncError('Apps Script reply is missing the customer list', 'server');
    return sales.mergeSnapshot(data);
  }

  /** Build the minimal payload for one row. Rows saved before sign-in
   *  existed have no recordedBy; Code.gs then uses the uploader's email. */
  function toPayload(storeName, record) {
    const out = {};
    for (const field of PAYLOAD_FIELDS[storeName]) out[field] = record[field] ?? '';
    return out;
  }

  /** POST one batch of log entries. Returns the server's results array or throws SyncError. */
  async function postBatch(storeName, records) {
    const data = await callServer({
      action: 'appendRecords',
      sheet: SHEET_FOR_STORE[storeName],
      records: records.map((r) => toPayload(storeName, r)),
    });
    if (!Array.isArray(data.results)) {
      throw new SyncError('Apps Script reply is missing the results list', 'server');
    }
    return data.results;
  }

  /**
   * POST any action to Apps Script with the current ID token.
   * Returns the parsed { status: 'success', … } reply or throws a SyncError:
   *   'network' (offline, timeout, 5xx) · 'server' (bad reply or server-side
   *   error) · 'auth' (token expired / not allowed).
   */
  async function callServer(payload) {
    if (!hasFreshToken()) throw new SyncError('Sign in again to upload', 'auth');

    const body = JSON.stringify({ ...payload, idToken: session.idToken });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SYNC_CONFIG.REQUEST_TIMEOUT_MS);

    let response;
    try {
      response = await fetch(SYNC_CONFIG.ENDPOINT_URL.trim(), {
        method: 'POST',
        // text/plain keeps this a "simple" CORS request (no OPTIONS preflight).
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body,
        redirect: 'follow',  // Apps Script answers via a 302 to googleusercontent.com
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') throw new SyncError('Server took too long to answer', 'network');
      // TypeError: no connection, DNS failure — or the deployment is not
      // shared with "Anyone" (Google redirects to a sign-in page, which the
      // browser blocks as a CORS failure).
      // Show the end of the address in use, so a wrong or old deployment is easy to spot.
      const tail = (SYNC_CONFIG.ENDPOINT_URL.trim().match(/\/s\/([\w-]+)\/exec/) || [, ''])[1].slice(-6);
      throw new SyncError(`Could not reach Google Sheets (address …${tail})`, 'network');
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      const kind = response.status >= 500 || response.status === 429 ? 'network' : 'server';
      throw new SyncError(`Server replied HTTP ${response.status}`, kind);
    }

    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new SyncError('Unexpected reply from Apps Script (check the deployment)', 'server');
    }

    if (data && data.status === 'error') {
      if (AUTH_ERROR_CODES.includes(data.code)) {
        if (data.code !== 'AUTH_FORBIDDEN') expireToken();
        const err = new SyncError(
          data.code === 'AUTH_FORBIDDEN'
            ? `${session ? session.email : 'This account'} is not allowed to upload`
            : 'Sign in again to upload',
          'auth',
        );
        err.code = data.code;
        throw err;
      }
      // v5.11: this email has view-only access (changed by the owner): switch the phone to view-only.
      if (data.code === 'READ_ONLY') {
        if (session && session.role !== 'viewer') { session.role = 'viewer'; session.owner = false; saveSession(session); applyRole(); }
        throw new SyncError('View-only access: nothing can be saved from this account', 'server');
      }
      // The Apps Script project is older than this app: a script file is missing or it was not redeployed.
      if (/^Unknown (action|sheet)/.test(String(data.message || ''))) {
        throw new SyncError('Apps Script needs updating: add the missing script files, then Deploy → Manage deployments → ✏️ → New version (' + String(data.message) + ')', 'server');
      }
      throw new SyncError(data.message || 'Apps Script reported an error', 'server');
    }
    if (!data || data.status !== 'success') {
      throw new SyncError('Unexpected reply from Apps Script', 'server');
    }
    return data;
  }

  /** Apply per-row results. Only explicitly confirmed rows become 'synced'. */
  async function applyResults(storeName, records, results) {
    const byClientId = new Map(
      results.filter((r) => r && typeof r.clientId === 'string').map((r) => [r.clientId, r]),
    );

    const syncedIds = [];
    const rejected = []; // [id, message]
    const unconfirmedIds = [];

    // The sheet already had this Sale / Payment / Return ID: take the one it gave.
    for (const rec of records) {
      const res = byClientId.get(rec.clientId);
      if (res && res.renamed && (res.status === 'saved' || res.status === 'duplicate')) {
        if (storeName === EXPENSES && expenses) await expenses.applyRename(storeName, rec, res.renamed);
        else if (storeName === EXPENSE_PAYMENTS && expenses) await expenses.applyPaymentRename(rec, res.renamed);
        else if (storeName === FODDER_BATCHES && fodder) await fodder.applyRename(storeName, rec, res.renamed);
        else if (storeName === BREEDING && breeding) await breeding.applyRename(storeName, rec, res.renamed);
        else if (storeName === HEALTH && health) await health.applyRename(storeName, rec, res.renamed);
        else if ((storeName === MILK_USE || storeName === MILK_QUALITY) && milkUse) await milkUse.applyRename(storeName, rec, res.renamed);
        else if (sales) await sales.applyRename(storeName, rec, res.renamed);
      }
    }

    for (const rec of records) {
      const res = byClientId.get(rec.clientId);
      if (!res) unconfirmedIds.push(rec.id);
      else if (res.status === 'saved' || res.status === 'duplicate') syncedIds.push(rec.id);
      else if (res.status === 'rejected') rejected.push([rec.id, res.error || 'Rejected by server']);
      else unconfirmedIds.push(rec.id);
    }

    await db.transaction('rw', db[storeName], async () => {
      await markSynced(storeName, syncedIds);
      for (const [id, message] of rejected) await markFailed(storeName, [id], message);
      await markFailed(storeName, unconfirmedIds, 'Server did not confirm this record');
    });

    return { uploaded: syncedIds.length, rejected: rejected.length + unconfirmedIds.length };
  }

  /* ---------- Connectivity & lifecycle events ---------- */

  function handleOnline() {
    setStatus({ online: true });
    sync.consecutiveFailures = 0;
    auth.silentRefreshTried = false;
    if (auth.screenMode) renderGoogleButton(); // offline sign-in screen can now load Google
    requestSync('online', 0);
  }

  function handleOffline() {
    clearTimeout(sync.timer);
    setStatus({ online: false });
  }

  function handleVisibility() {
    if (document.visibilityState === 'visible') {
      setStatus({ online: navigator.onLine });
      auth.silentRefreshTried = false;
      requestSync('foreground', 0);
      checkForAppUpdate();
    }
  }

  function handleBadgeTap() {
    if (!isEndpointConfigured()) {
      toast('Sync is not set up yet: add the Apps Script URL in app.js', 'info');
      return;
    }
    if (!navigator.onLine) {
      toast('You are offline. Records are safe on this phone.', 'info');
      return;
    }
    if (!session) {
      showAuthScreen('signin');
      return;
    }
    if (status.sync === 'auth' && (status.pending > 0 || (herd && herd.isEmpty()) || (sales && sales.isEmpty()))) {
      showAuthScreen('reauth');
      return;
    }
    sync.consecutiveFailures = 0;
    requestSync('manual', 0);
  }

  /* ------------------------------------------------------------------
   * 12. SERVICE WORKER REGISTRATION + UPDATE BANNER
   * ------------------------------------------------------------------
   * sw.js caches the app shell so the app opens with no signal at all.
   * When you change any app file, bump CACHE_VERSION in sw.js; phones
   * then show a "Reload" banner and switch only when the user taps it.
   * ------------------------------------------------------------------ */

  let swRegistration = null;
  let userAcceptedUpdate = false;

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      console.warn('Service workers not supported: the app will not open offline.');
      return;
    }
    if (!window.isSecureContext) {
      console.warn('Service worker needs HTTPS (or localhost): the app will not open offline.');
      return;
    }

    try {
      swRegistration = await navigator.serviceWorker.register('./sw.js', {
        scope: './',
        updateViaCache: 'none',
      });
    } catch (err) {
      console.error('Service worker registration failed:', err);
      return;
    }
    if (!swRegistration) return; // some browsers / privacy modes refuse service workers

    if (swRegistration.waiting && navigator.serviceWorker.controller) {
      showUpdateBanner(swRegistration.waiting);
    }

    swRegistration.addEventListener('updatefound', () => {
      const incoming = swRegistration.installing;
      if (!incoming) return;
      incoming.addEventListener('statechange', () => {
        if (incoming.state === 'installed' && navigator.serviceWorker.controller) {
          showUpdateBanner(incoming);
        }
      });
    });

    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!userAcceptedUpdate || reloading) return;
      reloading = true;
      window.location.reload();
    });

    setInterval(checkForAppUpdate, 60 * 60 * 1000);
  }

  function checkForAppUpdate() {
    if (swRegistration && navigator.onLine) {
      swRegistration.update().catch(() => { /* offline or server down: try later */ });
    }
  }

  function showUpdateBanner(waitingWorker) {
    const banner = $('#update-banner');
    banner.classList.remove('hidden');
    $('#update-reload').onclick = () => {
      userAcceptedUpdate = true;
      banner.classList.add('hidden');
      waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    };
  }

  /* ------------------------------------------------------------------
   * Public API for the browser console, e.g.
   *   await FarmDB.getPending('milk_logs')   ·   FarmDB.syncNow()
   * ------------------------------------------------------------------ */
  window.FarmDB = Object.freeze({
    get breeding() { return breeding; },
    get health() { return health; },
    get milkUse() { return milkUse; },
    get growth() { return growth; },
    db, STORES, SYNC_STATUS, SHEET_FOR_STORE, MILK_SESSIONS, FEED_TYPES,
    addMilkLog, addCalfLog, getPending, countPending,
    markSynced, markFailed, deleteUnsynced,
    syncNow: () => requestSync('manual', 0),
    currentUser: () => (session ? { email: session.email, name: session.name } : null),
    get herd() { return herd; },   // e.g. FarmDB.herd.getAnimal('MT-001')
    get sales() { return sales; }, // e.g. FarmDB.sales.balanceOf('C-001')
    get reports() { return reports; },
    get expenses() { return expenses; },
  });

  /* ------------------------------------------------------------------
   * 13. BOOT
   * ------------------------------------------------------------------ */

  async function init() {
    registerServiceWorker();

    if (typeof Dexie === 'undefined') {
      toast('Storage library failed to load. Connect once to set up the app.', 'error');
      return;
    }

    try {
      await db.open();
    } catch (err) {
      console.error('IndexedDB open failed:', err);
      toast('This browser blocked local storage. Avoid private/incognito mode.', 'error');
      return;
    }

    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().then((granted) => {
        console.info('Persistent storage:', granted ? 'granted' : 'not granted (best-effort)');
      });
    }

    // Herd register (herd.js): list, form and the cow / calf dropdowns.
    if (!window.MaweHerd) {
      toast('herd.js did not load. Connect once to finish setting up the app.', 'error');
      return;
    }
    herd = window.MaweHerd.create({
      db,
      logStores: STORES,
      SYNC_STATUS,
      getSession: () => session,
      getDeviceId,
      makeUUID,
      todayLocal,
      esc,
      toast,
      requestSync,
      activateTab,
      saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS,
    });
    herd.init();

    // Sales tab (sales.js): sale, payment, return and customer forms.
    if (!window.MaweSales) {
      toast('sales.js did not load. Connect once to finish setting up the app.', 'error');
      return;
    }
    sales = window.MaweSales.create({
      db,
      SYNC_STATUS,
      getSession: () => session,
      getDeviceId,
      makeUUID,
      todayLocal,
      esc,
      toast,
      requestSync,
      saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS,
      isInFlight: (storeName, id) => inFlight.has(flightKey(storeName, id)),
      queueCorrection, // v5.10: edit / cancel uploaded sales
    });
    sales.init();

    // Expenses tab (expenses.js).
    if (window.MaweExpenses) {
      expenses = window.MaweExpenses.create({
        db,
        SYNC_STATUS,
        getSession: () => session,
        getDeviceId,
        makeUUID,
        todayLocal,
        esc,
        toast,
        requestSync,
        saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS,
        isInFlight: (storeName, id) => inFlight.has(flightKey(storeName, id)),
        callServer,                                  // listFeedPrices, listExpenses, updateExpenses, uploadReceipt
        SyncError,
      });
      expenses.init();
    } else {
      console.warn('expenses.js did not load: the Expenses tab is unavailable.');
    }

    // Fodder tab (fodder.js): silage / hay batches, costs, feed-out.
    if (window.MaweFodder) {
      fodder = window.MaweFodder.create({
        db, SYNC_STATUS, getSession: () => session, getDeviceId, makeUUID, todayLocal, esc, toast, requestSync,
        saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS, callServer,
      });
      fodder.init();
    } else {
      console.warn('fodder.js did not load: the Fodder tab is unavailable.');
    }

    // Breeding view in the Herd tab (breeding.js): uses herd.js to update cows and add calves,
    // and expenses.js numbering for the AI cost.
    if (window.MaweBreeding && herd) {
      breeding = window.MaweBreeding.create({
        db, SYNC_STATUS, getSession: () => session, getDeviceId, makeUUID, todayLocal, esc, toast, requestSync,
        saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS, callServer, herd, expenses, queueCorrection,
      });
      breeding.init();
    } else {
      console.warn('breeding.js did not load: the Breeding view is unavailable.');
    }

    // Health view in the Herd tab (health.js): treatments and milk withdrawal (banners on Milk and Sales).
    if (window.MaweHealth) {
      health = window.MaweHealth.create({
        db, SYNC_STATUS, getSession: () => session, getDeviceId, makeUUID, todayLocal, esc, toast, requestSync,
        saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS, callServer, expenses, queueCorrection, herd, // v5.12: herd for "Horns now"
      });
      health.init();
    } else {
      console.warn('health.js did not load: the Health view is unavailable.');
    }

    // Milk tab: summary, Use & quality (milkuse.js). Uses health.js for "withheld".
    if (window.MaweMilkUse) {
      milkUse = window.MaweMilkUse.create({
        db, SYNC_STATUS, getSession: () => session, getDeviceId, makeUUID, todayLocal, esc, toast, requestSync,
        saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS, callServer, queueCorrection, getHealth: () => health,
        isMilkInFlight: (id) => inFlight.has(flightKey(STORES.MILK, id)),
      });
      milkUse.init();
    } else {
      console.warn('milkuse.js did not load: the milk summary is unavailable.');
    }

    // Calves tab → Growth (growth.js): weights and ADG.
    if (window.MaweGrowth) {
      growth = window.MaweGrowth.create({
        db, SYNC_STATUS, getSession: () => session, getDeviceId, makeUUID, todayLocal, esc, toast, requestSync,
        saveDebounceMs: SYNC_CONFIG.SAVE_DEBOUNCE_MS, callServer, queueCorrection,
        isInFlight: (id) => inFlight.has(flightKey(CALF_WEIGHTS, id)),
      });
      growth.init();
    } else {
      console.warn('growth.js did not load: calf weights are unavailable.');
    }

    // Calves tab → weaning plan and debudding reminders (weaning.js, v5.12).
    if (window.MaweWeaning) {
      weaning = window.MaweWeaning.create({ db, SYNC_STATUS, getSession: () => session, todayLocal, esc, toast, callServer, herd });
      weaning.init();
    } else {
      console.warn('weaning.js did not load: weaning alerts are unavailable.');
    }

    // Reports tab → Payments (payreport.js, v5.10): payments received between chosen dates.
    if (window.MawePayReport) {
      window.MawePayReport.create({ db, callServer, esc, toast, todayLocal, getSession: () => session }).init();
    } else {
      console.warn('payreport.js did not load: the payments report is unavailable.');
    }

    // Reports tab → Milk balance (balreport.js, v5.12.1): daily balance for chosen dates, PDF / Excel.
    if (window.MaweBalReport) {
      window.MaweBalReport.create({ callServer, esc, toast, todayLocal, getSession: () => session }).init();
    } else {
      console.warn('balreport.js did not load: the milk balance report is unavailable.');
    }

    // Reports tab (reports.js): customer sales, milk output and expenses for chosen dates.
    if (window.MaweReports) {
      reports = window.MaweReports.create({
        db,
        callServer,                                  // POST an action with the sign-in token (section 11)
        requestSignIn: () => showAuthScreen('reauth'),
        getSession: () => session,
        todayLocal,
        esc,
        toast,
      });
      reports.init();
    } else {
      console.warn('reports.js did not load: the Reports tab is unavailable.');
    }

    const today = todayLocal();
    ['#milk-date', '#calf-date'].forEach((sel) => {
      const el = $(sel);
      el.value = today;
      el.max = today;
    });
    $('#milk-session').value = guessMilkSession();
    watchDayChange(today); // v5.12.3

    $('#milk-form').addEventListener('submit', handleMilkSubmit);
    $('#calf-form').addEventListener('submit', handleCalfSubmit);
    // v5.12: milk can be litres (default) or kg; pellets and hay are kg only.
    const syncCalfUnit = () => {
      const milkFeed = $('#calf-feedType').value === 'Milk';
      const u = $('#calf-unit');
      if (!milkFeed) u.value = 'kg'; else if (u.disabled) u.value = 'L';
      u.disabled = !milkFeed;
    };
    $('#calf-feedType').addEventListener('change', syncCalfUnit);
    syncCalfUnit();
    document.querySelectorAll('.tab-btn').forEach((btn) =>
      btn.addEventListener('click', () => activateTab(btn.dataset.tab)));
    $('#milk-recent').addEventListener('click', handleListClick);
    $('#milk-more').addEventListener('click', () => { milkShowAll = !milkShowAll; renderMilkRecent(); });
    $('#calf-recent').addEventListener('click', handleListClick);
    $('#sync-badge').addEventListener('click', handleBadgeTap);
    $('#logout-btn').addEventListener('click', handleLogout);
    // v5.11: Users screen (owners).
    $('#users-btn').addEventListener('click', openUsers);
    $('#users-close').addEventListener('click', () => show($('#users-sheet'), false));
    $('#users-sheet').addEventListener('click', (e) => { if (e.target.id === 'users-sheet') show($('#users-sheet'), false); });
    $('#users-list').addEventListener('change', (e) => { const sel = e.target.closest('.users-role'); if (sel) setRole(sel.dataset.email, sel.value); });
    $('#users-add').addEventListener('submit', (e) => {
      e.preventDefault();
      const email = $('#users-email').value.trim().toLowerCase();
      if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) { usersError('Type a valid email address.'); return; }
      setRole(email, $('#users-newrole').value).then(() => { $('#users-email').value = ''; });
    });
    $('#auth-cancel').addEventListener('click', () => { if (session) enterApp(); });
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    activateTab(lsGet(TAB_KEY) || 'milk');
    setStatus({ online: navigator.onLine, sync: isEndpointConfigured() ? 'idle' : 'unconfigured' });
    startLiveViews();

    // Signed in before (even offline)? Go straight to the forms.
    session = loadSession();
    if (session) {
      enterApp();
      refreshRole(); // v5.11: pick up a role change made by the owner
    } else {
      await showAuthScreen('signin');
    }

    requestSync('startup', 0);
  }

  init();
})();
