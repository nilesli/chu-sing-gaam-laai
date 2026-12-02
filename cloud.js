/**
 * 除法練習 — 本機成績 + Firebase 雲端上載
 * Classic script (not type=module) so file:// / tests / preview still boot.
 * Firebase ESM 11.10.0 loaded lazily via import() from gstatic.
 * Path: artifacts/chu-sing-gaam-laai-default/public/data/chu_sing_gaam_laai/sessions/entries/{id}
 * Upload after each completed question (not demo). Cloud failure does not drop local records.
 */
(function (global) {
  'use strict';

  const VERSION = '20261202d1';
  const STORAGE_KEY = 'chu_sing_gaam_laai_v1';
  const LS_PENDING = 'chu_sing_gaam_laai-pending';
  const APP_ID = 'chu-sing-gaam-laai-default';
  const DATA_NAME = 'chu_sing_gaam_laai';
  const BUCKET = 'sessions';
  const FIREBASE_APP_NAME = 'chu-sing-gaam-laai';
  const DEFAULT_TEACHER_CODE = 'niles';
  const FB_APP = 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
  const FB_AUTH = 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
  const FB_FS = 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
  const PATH_PREFIX = 'artifacts/' + APP_ID + '/public/data/' + DATA_NAME + '/' + BUCKET + '/entries';
  const DIFF_ZH = { basic: '基礎', advanced: '進階', expert: '高級' };

  const STRIP_KEYS = [
    'name', 'class', 'studentName', 'className', 'displayName',
    '姓名', '班別', '班', '學生姓名', 'nickname', 'fullName'
  ];

  let app = null;
  let auth = null;
  let db = null;
  let ready = false;
  let initPromise = null;
  let fbMods = null;
  let testUploader = null;

  function defaultState() {
    return { version: 1, lastStudentId: '', teacherCode: DEFAULT_TEACHER_CODE, records: [] };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const data = JSON.parse(raw);
      const state = Object.assign(defaultState(), data, {
        records: Array.isArray(data.records) ? data.records : []
      });
      if (!String(state.teacherCode || '').trim()) state.teacherCode = DEFAULT_TEACHER_CODE;
      return state;
    } catch (e) {
      return defaultState();
    }
  }

  function saveState(state) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (e) {
      return false;
    }
  }

  function validateStudentId(raw) {
    const value = String(raw == null ? '' : raw).trim();
    if (!value) return { ok: false, error: '請先輸入學號，才可以開始練習。' };
    if (value.length > 12) return { ok: false, error: '學號請不要超過 12 個字。' };
    if (value.length < 2) return { ok: false, error: '學號請至少輸入 2 個字元。' };
    if (/\s/.test(value)) return { ok: false, error: '學號請不要包含空格。' };
    if (value.indexOf('同學') !== -1) return { ok: false, error: '請輸入學號，不要輸入姓名。' };
    if (!/^[A-Za-z0-9\-]+$/.test(value)) {
      return { ok: false, error: '學號只可以是英文字母、數字或連字號。' };
    }
    return { ok: true, value: value };
  }

  function newId(prefix) {
    prefix = prefix || 'c';
    return prefix + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function setLastStudentId(id) {
    const state = loadState();
    state.lastStudentId = id;
    saveState(state);
  }

  function setTeacherCode(code) {
    const state = loadState();
    const v = String(code || '').trim() || DEFAULT_TEACHER_CODE;
    state.teacherCode = v;
    saveState(state);
    return v;
  }

  function teacherCodeMatches(input) {
    const state = loadState();
    const want = String(state.teacherCode || DEFAULT_TEACHER_CODE).trim();
    const got = String(input || '').trim();
    if (!got) return false;
    return got === want;
  }

  function addLocalRecord(record) {
    const state = loadState();
    if (record.studentId) state.lastStudentId = record.studentId;
    state.records.push(record);
    if (state.records.length > 800) state.records = state.records.slice(-700);
    saveState(state);
    return state;
  }

  function allLocalRecords() {
    const list = loadState().records || [];
    return list.slice().sort(function (a, b) {
      return String(b.finishedAt || b.startedAt || '').localeCompare(String(a.finishedAt || a.startedAt || ''));
    });
  }

  function filterRecords(records, filters) {
    filters = filters || {};
    const sid = String(filters.studentId || '').trim().toLowerCase();
    const diff = String(filters.difficulty || '').trim();
    return (records || []).filter(function (r) {
      if (sid && String(r.studentId || '').toLowerCase().indexOf(sid) === -1) return false;
      if (diff && r.difficulty !== diff) return false;
      return true;
    });
  }

  function formatHK(iso, withSeconds) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const opts = {
      timeZone: 'Asia/Hong_Kong',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    };
    if (withSeconds) opts.second = '2-digit';
    try {
      return d.toLocaleString('zh-HK', opts) + '（香港時間）';
    } catch (e) {
      return String(iso);
    }
  }

  function formatDuration(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m <= 0) return s + ' 秒';
    return m + ' 分 ' + s + ' 秒';
  }

  function difficultyZh(d) {
    return DIFF_ZH[d] || d || '—';
  }

  function questionLabel(r) {
    if (!r) return '—';
    if (r.questionText) return r.questionText;
    const rem = Number(r.remainder);
    if (r.dividend == null || r.divisor == null) return '—';
    if (rem === 0) return r.dividend + ' ÷ ' + r.divisor + ' = ' + r.quotient + '（除盡）';
    return r.dividend + ' ÷ ' + r.divisor + ' = ' + r.quotient + ' … ' + r.remainder;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderTable(records) {
    if (!records.length) {
      return '<p class="teacher-empty">尚未有本機紀錄。</p>';
    }
    let html = '<div class="teacher-table-wrap"><table class="teacher-table"><thead><tr>' +
      '<th>學號</th><th>完成時間</th><th>難度</th><th>題目</th><th>幫助</th><th>用時</th>' +
      '</tr></thead><tbody>';
    records.forEach(function (r) {
      html += '<tr>' +
        '<td>' + esc(r.studentId) + '</td>' +
        '<td>' + esc(formatHK(r.finishedAt || r.startedAt, false)) + '</td>' +
        '<td>' + esc(difficultyZh(r.difficulty)) + '</td>' +
        '<td>' + esc(questionLabel(r)) + '</td>' +
        '<td>' + esc(r.helpCount == null ? '—' : r.helpCount) + '</td>' +
        '<td>' + esc(formatDuration(r.durationSec)) + '</td></tr>';
    });
    html += '</tbody></table></div>';
    return html;
  }

  function getFirebaseConfig() {
    if (typeof global.CHU_FIREBASE_CONFIG === 'object' && global.CHU_FIREBASE_CONFIG && global.CHU_FIREBASE_CONFIG.apiKey) {
      return global.CHU_FIREBASE_CONFIG;
    }
    return null;
  }

  function isConfigured() {
    const c = getFirebaseConfig();
    return !!(c && c.apiKey && c.projectId && c.apiKey !== 'demo');
  }

  function readJsonArray(key) {
    try {
      if (typeof localStorage === 'undefined') return [];
      const raw = localStorage.getItem(key);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  function writeJsonArray(key, arr) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(key, JSON.stringify(arr.slice(-200)));
    } catch (e) { /* quota */ }
  }

  function appendPending(record) {
    const all = readJsonArray(LS_PENDING);
    all.push(record);
    writeJsonArray(LS_PENDING, all);
  }

  function stripForbidden(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    STRIP_KEYS.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) delete obj[k];
    });
    return obj;
  }

  function buildPayload(record) {
    record = record || {};
    const out = {
      id: String(record.id || newId()),
      studentId: String(record.studentId || '').trim(),
      difficulty: record.difficulty || '',
      dividend: Number(record.dividend),
      divisor: Number(record.divisor),
      quotient: Number(record.quotient),
      remainder: Number(record.remainder),
      helpCount: Number(record.helpCount) || 0,
      durationSec: Math.max(0, Math.round(Number(record.durationSec) || 0)),
      questionText: String(record.questionText || ''),
      startedAt: record.startedAt || '',
      finishedAt: record.finishedAt || '',
      whenIso: record.finishedAt || new Date().toISOString(),
      createdAtClient: Date.now(),
      appVersion: VERSION
    };
    return stripForbidden(out);
  }

  function loadFirebaseMods() {
    if (fbMods) return fbMods;
    fbMods = Promise.all([
      import(FB_APP),
      import(FB_AUTH),
      import(FB_FS)
    ]).then(function (mods) {
      return { app: mods[0], auth: mods[1], fs: mods[2] };
    }).catch(function (err) {
      console.warn('[ChuCloud] firebase import failed', err);
      fbMods = null;
      throw err;
    });
    return fbMods;
  }

  function sessionsPath(fs) {
    return fs.collection(db, 'artifacts', APP_ID, 'public', 'data', DATA_NAME, BUCKET, 'entries');
  }

  function ensureInit() {
    if (ready && db) return Promise.resolve(true);
    if (initPromise) return initPromise;
    initPromise = (function () {
      const cfg = getFirebaseConfig();
      if (!cfg || !cfg.apiKey || !cfg.projectId || cfg.apiKey === 'demo') {
        ready = false;
        return Promise.resolve(false);
      }
      return loadFirebaseMods().then(function (mods) {
        const initializeApp = mods.app.initializeApp;
        const getApp = mods.app.getApp;
        const getApps = mods.app.getApps;
        const getAuth = mods.auth.getAuth;
        const signInAnonymously = mods.auth.signInAnonymously;
        const getFirestore = mods.fs.getFirestore;
        if (getApps().some(function (a) { return a.name === FIREBASE_APP_NAME; })) {
          app = getApp(FIREBASE_APP_NAME);
        } else {
          app = initializeApp(cfg, FIREBASE_APP_NAME);
        }
        auth = getAuth(app);
        db = getFirestore(app);
        const signed = auth.currentUser ? Promise.resolve() : signInAnonymously(auth);
        return signed.then(function () {
          ready = !!(auth.currentUser && db);
          return ready;
        });
      }).catch(function (err) {
        console.warn('[ChuCloud] init failed', err);
        ready = false;
        db = null;
        return false;
      });
    })();
    return initPromise.then(function (ok) {
      if (!ok) initPromise = null;
      return ok;
    });
  }

  function uploadRecord(record) {
    if (typeof testUploader === 'function') {
      return Promise.resolve().then(function () { return testUploader(record); });
    }
    return ensureInit().then(function (ok) {
      if (!ok) throw new Error('cloud not ready');
      return loadFirebaseMods().then(function (mods) {
        const payload = Object.assign({}, record, { createdAt: mods.fs.serverTimestamp() });
        return mods.fs.addDoc(sessionsPath(mods.fs), payload);
      });
    });
  }

  /**
   * Always write locally first. Then try cloud; on failure queue pending.
   * @returns {Promise<'cloud'|'queued'|'local'>}
   */
  function saveRecord(partial) {
    const record = buildPayload(partial);
    addLocalRecord(record);
    return uploadRecord(record).then(function () {
      return 'cloud';
    }).catch(function (err) {
      console.warn('[ChuCloud] upload failed', err);
      appendPending(record);
      return 'queued';
    });
  }

  function flushPending() {
    const pending = readJsonArray(LS_PENDING);
    if (!pending.length) return Promise.resolve({ flushed: 0, left: 0 });
    const left = [];
    let flushed = 0;
    let chain = Promise.resolve();
    pending.forEach(function (rec) {
      chain = chain.then(function () {
        return uploadRecord(rec).then(function () { flushed += 1; }).catch(function () { left.push(rec); });
      });
    });
    return chain.then(function () {
      writeJsonArray(LS_PENDING, left);
      return { flushed: flushed, left: left.length };
    });
  }

  function mapCloudDoc(d) {
    const data = d.data ? d.data() : (d || {});
    const rec = Object.assign({}, data);
    if (d && d.id && !rec.docId) rec.docId = d.id;
    stripForbidden(rec);
    return rec;
  }

  function loadRecords(max) {
    max = max || 400;
    if (typeof testUploader === 'function') {
      return Promise.resolve({ source: 'none', records: [], error: 'test driver' });
    }
    return ensureInit().then(function (ok) {
      if (!ok) return { source: 'none', records: [], error: 'not configured / offline' };
      return loadFirebaseMods().then(function (mods) {
        const q = mods.fs.query(
          sessionsPath(mods.fs),
          mods.fs.orderBy('whenIso', 'desc'),
          mods.fs.limit(max)
        );
        return mods.fs.getDocs(q).then(function (snap) {
          const records = [];
          snap.forEach(function (d) { records.push(mapCloudDoc(d)); });
          return { source: 'cloud', records: records };
        }).catch(function (err) {
          console.warn('[ChuCloud] load orderBy failed', err);
          return mods.fs
            .getDocs(mods.fs.query(sessionsPath(mods.fs), mods.fs.limit(max)))
            .then(function (snap) {
              const records = [];
              snap.forEach(function (d) { records.push(mapCloudDoc(d)); });
              records.sort(function (a, b) {
                return String(b.whenIso || b.finishedAt || '').localeCompare(String(a.whenIso || a.finishedAt || ''));
              });
              return { source: 'cloud', records: records.slice(0, max) };
            })
            .catch(function (err2) {
              console.warn('[ChuCloud] load failed', err2);
              return { source: 'none', records: [], error: String(err2 && err2.message) };
            });
        });
      });
    });
  }

  function mergeRecords(local, cloud) {
    const map = {};
    (local || []).concat(cloud || []).forEach(function (s) {
      if (!s || !s.id) return;
      if (!map[s.id]) map[s.id] = Object.assign({}, s);
      else map[s.id] = Object.assign({}, map[s.id], s);
    });
    return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
      return String(b.finishedAt || b.whenIso || '').localeCompare(String(a.finishedAt || a.whenIso || ''));
    });
  }

  const api = {
    VERSION: VERSION,
    STORAGE_KEY: STORAGE_KEY,
    PATH_PREFIX: PATH_PREFIX,
    DEFAULT_TEACHER_CODE: DEFAULT_TEACHER_CODE,
    validateStudentId: validateStudentId,
    newId: newId,
    loadState: loadState,
    setLastStudentId: setLastStudentId,
    setTeacherCode: setTeacherCode,
    teacherCodeMatches: teacherCodeMatches,
    addLocalRecord: addLocalRecord,
    allLocalRecords: allLocalRecords,
    filterRecords: filterRecords,
    formatHK: formatHK,
    formatDuration: formatDuration,
    difficultyZh: difficultyZh,
    questionLabel: questionLabel,
    renderTable: renderTable,
    esc: esc,
    isConfigured: isConfigured,
    ensureInit: ensureInit,
    saveRecord: saveRecord,
    flushPending: flushPending,
    loadRecords: loadRecords,
    mergeRecords: mergeRecords,
    __setUploader: function (fn) { testUploader = fn; }
  };

  global.ChuCloud = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof global.document !== 'undefined') {
    try {
      ensureInit().then(function (ok) {
        if (ok) flushPending();
      });
    } catch (e) {
      console.warn('[ChuCloud] boot warm-up skipped', e);
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
