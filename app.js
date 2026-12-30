/* ==========================================================================
   Bible Selah · 한영 성경 읽기 & 영문법 학습 앱 (Full 66-Book Edition)
   - Lazy-loads ./data/bible/<book_id>.json (66 books · 1,189 chapters)
   - Public-domain defaults: WEB (English) + 개역한글판 1961 (Korean)
   - Dedicated BYOT (IndexedDB local-only) slots for 새번역 & ESV + custom JSON
   ========================================================================== */

const CONTACT_EMAIL = "off.wooseok@gmail.com"; // ← 문의 수신 이메일 주소 (여기서 쉽게 변경 가능)
const STORAGE_KEY = 'bible_selah_v1';
const SYNC_CFG_KEY = 'bible_selah_sync_cfg_v1';
const FIREBASE_OVERRIDE_KEY = 'bible_selah_firebase_cfg_v1';
const SYNC_GIST_FILENAME = 'bible-selah-sync.json';
const IDB_NAME = 'bible_selah_byot_v1';
const IDB_STORE = 'translations';

const defaultState = {
  theme: 'sepia',
  layout: 'stacked', // stacked | side | en | ko
  studyMode: 'clean', // clean | chunk | grammar
  fontSize: 17,
  ttsRate: 1.0,
  showHighlights: true,
  showRedLetter: true,
  activeTab: 'read', // read | notes | vocab | review | add
  activeBookId: 'genesis',
  activeChapterNum: 1,
  completedVerses: {},
  bookmarkedVerses: {},
  notes: {},
  savedVocabIds: ['for-conj', 'overcome', 'lack', 'let-there-be'],
  mastery: {},
  customPassages: [],
  customVocab: {},
  readChapters: {}, // { bookId: [1, 2, ...] }
  recentChapters: [], // [{ bookId, chapter }] max 5
  completedRounds: 0, // 이전 완료 통독 수 (0이면 현재 1독 중)
  readingHistory: [], // [{ id, round, date, note }]
  updatedAt: 0,
  activeKoTranslationId: 'krv', // 'krv' | 'slot-rnksv' | local id
  activeEnTranslationId: 'web', // 'web' | 'slot-esv' | local id
  localTranslationsMeta: [] // [{ id, name, lang, count, addedAt }]
};

function loadState() {
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) ||
      localStorage.getItem('bilingual_bible_study_v2') ||
      localStorage.getItem('bilingual_bible_study_v1');
    if (!raw) return structuredClone(defaultState);
    const parsed = JSON.parse(raw);
    return { ...structuredClone(defaultState), ...parsed };
  } catch (e) {
    return structuredClone(defaultState);
  }
}

function saveState(opts = {}) {
  try {
    if (!opts.skipTimestamp) {
      state.updatedAt = Date.now();
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    // Ignore storage errors in restricted contexts
  }
  if (!opts.skipSync && typeof scheduleCloudPush === 'function') {
    scheduleCloudPush();
  }
}

// =========================================================================
// IndexedDB Helper for BYOT Full-Bible Local Translations (no 5MB limit!)
// =========================================================================
const memTranslations = {}; // Fallback if IndexedDB unavailable

function openByotDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error('No IndexedDB'));
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPutTranslation(record) {
  memTranslations[record.id] = record;
  try {
    const db = await openByotDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    // Fallback to in-memory only
  }
}

async function idbGetTranslation(id) {
  if (memTranslations[id]) return memTranslations[id];
  try {
    const db = await openByotDb();
    const rec = await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const r = tx.objectStore(IDB_STORE).get(id);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
    if (rec) memTranslations[id] = rec;
    return rec;
  } catch (e) {
    return null;
  }
}

async function idbDeleteTranslation(id) {
  delete memTranslations[id];
  try {
    const db = await openByotDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {}
}

// Runtime stores
const STUDY_BOOK_IDS = new Set(['revelation']);
let booksCatalog = { books: [] };
let loadedBooksCache = {}; // { bookId: rawBookWithMergedGrammar }
let loadedBookStudyCache = {}; // { bookId: per-book study json map }
let VOCAB_DICT = {};
let VOCAB_SINGLE_INDEX = new Map();
let VOCAB_PHRASE_INDEX = new Map();
let VOCAB_SCOPED_SINGLE = new Map();
let GRAMMAR_MAP = {};
let RED_LETTER_MAP = {};

let state = loadState();
let openGrammarMap = {};
let verseViewOverrides = {}; // { [verseId]: 'clean' | 'chunk' | 'grammar' }
let focusedVerseId = null;
let activeVocabId = null;
let pendingPlainWord = null;
let activePopKey = null;
let popStep = 1;
let popVerse = null;
let vocabFilter = 'saved';
let vocabQuery = '';
let vocabVisibleLimit = 40;
let notesFilter = 'all'; // all | memo | bookmark
let notesQuery = '';
let notesEditingVerseId = null;
let notesRenderSeq = 0;
let searchScope = 'all'; // all | OT | NT | current
let searchLang = 'both'; // both | ko | en
let searchResultsCache = [];
let searchVisibleLimit = 50;
let searchLastTerms = [];
let searchInProgress = false;
let searchRunSeq = 0;
let deferredPwaPrompt = null;
let offlineDownloadRunning = false;
let reviewMode = 'flashcard';
let reviewSource = 'all';
let flashcardIndex = 0;
let flashcardFlipped = false;
let quizState = { list: [], index: 0, score: 0, answered: false, selected: null, finished: false };
let pendingConfirmCallback = null;
let bookModalTab = 'all';
let drawerBookId = null;
let drawerCheckMode = false;
let roundHistoryOpen = false;
let bookModalQuery = '';
let bookModalMobileView = 'books'; // 'books' | 'chapters' (on < 768px)
let quickJumpTarget = null; // { bookId, chapter, label }
let ttsPlayingVerseId = null;
let ttsChapterPlaying = false;
let ttsSessionToken = 0;
let activeWordEl = null;
let hoverTipShowTimer = null;
let hoverTipHideTimer = null;
let hoverTipTargetEl = null;

function setActiveWordHighlight(el) {
  if (activeWordEl) activeWordEl.classList.remove('is-word-active');
  activeWordEl = el || null;
  if (activeWordEl) activeWordEl.classList.add('is-word-active');
}

// =========================================================================
// DATA LOADING (Lazy per-book fetch for instant mobile startup)
// =========================================================================
async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.json();
}

function showStatusBanner(html, isError = false) {
  const banner = document.getElementById('app-status-banner');
  banner.innerHTML = html;
  banner.style.backgroundColor = isError ? 'var(--warn-bg)' : 'var(--accent-soft)';
  banner.style.color = isError ? 'var(--warn-text)' : 'var(--text)';
  banner.classList.remove('hidden');
}

function hideStatusBanner() {
  document.getElementById('app-status-banner').classList.add('hidden');
}

function mergeGrammarIntoBook(bookJson, bookStudyMap = null) {
  const chapters = (bookJson.chapters || []).map(ch => ({
    chapter: ch.chapter,
    verses: (ch.verses || []).map(v => {
      const g = (bookStudyMap && bookStudyMap[v.id]) || GRAMMAR_MAP[v.id] || {};
      return {
        id: v.id,
        num: v.num,
        en: v.en,
        ko: v.ko,
        vocabIds: g.vocabIds || [],
        grammarTags: g.grammarTags || [],
        clauses: g.clauses || [],
        grammarNote: g.grammarNote || '',
        chunks: g.chunks || [],
        grammarSegments: g.grammarSegments || []
      };
    })
  }));
  return {
    id: bookJson.id,
    title: bookJson.title,
    enTitle: bookJson.enTitle,
    category: bookJson.category,
    focus: bookJson.focus,
    chapters
  };
}

async function ensureBookLoaded(bookId) {
  if (loadedBooksCache[bookId]) return loadedBooksCache[bookId];
  const meta = (booksCatalog.books || []).find(b => b.id === bookId && b.available && b.file);
  if (!meta) return null;
  const tasks = [fetchJson(meta.file)];
  if (STUDY_BOOK_IDS.has(bookId) && !loadedBookStudyCache[bookId]) {
    tasks.push(fetchJson(`./data/study/books/${bookId}.json?v=20261225-10`).catch(() => null));
  }
  const [bookJson, bookStudyMap] = await Promise.all(tasks);
  if (bookStudyMap) loadedBookStudyCache[bookId] = bookStudyMap;
  const merged = mergeGrammarIntoBook(bookJson, loadedBookStudyCache[bookId] || null);
  loadedBooksCache[bookId] = merged;
  return merged;
}

async function warmActiveTranslations() {
  if (state.activeKoTranslationId && state.activeKoTranslationId !== 'krv') {
    await idbGetTranslation(state.activeKoTranslationId);
  }
  if (state.activeEnTranslationId && state.activeEnTranslationId !== 'web') {
    await idbGetTranslation(state.activeEnTranslationId);
  }
}

async function bootstrapData() {
  try {
    const [catalog, vocab, grammar, redLetter] = await Promise.all([
      fetchJson('./data/books.json'),
      fetchJson('./data/study/vocab.json?v=20261225-3'),
      fetchJson('./data/study/grammar.json'),
      fetchJson('./data/study/red-letter.json?v=20261225-21').catch(() => ({}))
    ]);
    booksCatalog = catalog;
    VOCAB_DICT = vocab;
    buildVocabIndex();
    GRAMMAR_MAP = grammar;
    RED_LETTER_MAP = redLetter || {};

    await warmActiveTranslations();

    if (!isCustomActive()) {
      const exists = (catalog.books || []).some(b => b.id === state.activeBookId);
      if (!exists) state.activeBookId = 'genesis';
      await ensureBookLoaded(state.activeBookId);
    }

    hideStatusBanner();
    switchTab(state.activeTab || 'read', { isInit: true });

    // Check pairing hash (#selah-sync=...) and auto-pull from Firebase / GitHub Gist if connected
    const pairedNow = consumeSyncPairingHash();
    initFirebaseAuthIfConfigured();
    renderSyncUi();
    if (getSyncConfig()) {
      syncWithCloud({ silent: !pairedNow });
    }
  } catch (err) {
    showStatusBanner(
      `<strong>데이터 파일을 불러오지 못했습니다.</strong><br/>` +
      `보안 정책상 <code>file://</code>로 직접 열면 <code>fetch()</code>가 차단됩니다. ` +
      `GitHub Pages에 올리거나 로컬 서버(예: <code>python3 -m http.server</code>)로 실행해 주세요.`,
      true
    );
    document.getElementById('header-subtitle').textContent = '로컬 서버 또는 GitHub Pages에서 열어주세요';
    refreshIcons();
  }
}

// =========================================================================
// HELPERS
// =========================================================================
function isCustomActive() {
  return (state.customPassages || []).some(p => p.id === state.activeBookId);
}

function getAllVocabMap() {
  return { ...VOCAB_DICT, ...(state.customVocab || {}) };
}

function getActiveTranslationName(lang) {
  const id = lang === 'ko' ? (state.activeKoTranslationId || 'krv') : (state.activeEnTranslationId || 'web');
  if (lang === 'ko' && id === 'krv') return { id: 'krv', name: '개역한글판', isLocal: false };
  if (lang === 'en' && id === 'web') return { id: 'web', name: 'WEB', isLocal: false };
  const meta = (state.localTranslationsMeta || []).find(t => t.id === id);
  return meta ? { ...meta, isLocal: true } : (lang === 'ko' ? { id: 'krv', name: '개역한글판', isLocal: false } : { id: 'web', name: 'WEB', isLocal: false });
}

function getVerseKoText(verse) {
  const id = state.activeKoTranslationId || 'krv';
  if (id !== 'krv' && memTranslations[id] && memTranslations[id].verses && memTranslations[id].verses[verse.id]) {
    return memTranslations[id].verses[verse.id];
  }
  return verse.ko;
}

function getVerseEnText(verse) {
  const id = state.activeEnTranslationId || 'web';
  if (id !== 'web' && memTranslations[id] && memTranslations[id].verses && memTranslations[id].verses[verse.id]) {
    return memTranslations[id].verses[verse.id];
  }
  return verse.en;
}

function getActiveChapterContext() {
  if (isCustomActive()) {
    const p = state.customPassages.find(x => x.id === state.activeBookId);
    if (!p) return null;
    return {
      isCustom: true,
      bookId: p.id,
      bookTitle: p.title,
      enTitle: p.enTitle || 'Custom Verse',
      chapterNum: 1,
      totalChapters: 1,
      focus: p.focus || '직접 추가한 한영 구절',
      title: p.title,
      verses: p.verses || []
    };
  }
  const book = loadedBooksCache[state.activeBookId];
  if (!book) return null;
  const chNum = Math.max(1, Math.min(book.chapters.length, Number(state.activeChapterNum) || 1));
  const chObj = book.chapters.find(c => c.chapter === chNum) || book.chapters[0];
  const unit = book.id === 'psalms' ? '편' : '장';
  return {
    isCustom: false,
    bookId: book.id,
    bookTitle: book.title,
    enTitle: `${book.enTitle} ${chObj.chapter}`,
    chapterNum: chObj.chapter,
    totalChapters: book.chapters.length,
    focus: book.focus,
    title: `${book.title} ${chObj.chapter}${unit}`,
    verses: chObj.verses || []
  };
}

function getVerseById(verseId) {
  if (!verseId) return null;
  const ctx = getActiveChapterContext();
  if (ctx) {
    const found = ctx.verses.find(v => v.id === verseId);
    if (found) return { verse: found, title: ctx.title };
  }
  return null;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 2200);
}

function openConfirm(title, desc, onConfirm) {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-desc').textContent = desc;
  pendingConfirmCallback = onConfirm;
  const modal = document.getElementById('confirm-modal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeConfirm() {
  const modal = document.getElementById('confirm-modal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
  pendingConfirmCallback = null;
}

function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}

// =========================================================================
// ENGLISH PRONUNCIATION / SPEECH SYNTHESIS (TTS · 0 KB overhead)
// =========================================================================
function getTtsRate() {
  const r = Number(state.ttsRate);
  return [0.8, 1.0, 1.2].includes(r) ? r : 1.0;
}

function cleanSpeechText(raw) {
  return String(raw || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\.\.\./g, ' ')
    .replace(/[“”"‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickEnglishVoice() {
  if (!('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  if (!voices.length) return null;
  const preferred = [
    v => /en[-_]US/i.test(v.lang) && /(Google US English|Natural|Samantha|Aria|Jenny|Guy|Alex)/i.test(v.name),
    v => /en[-_]US/i.test(v.lang),
    v => /^en/i.test(v.lang)
  ];
  for (const pred of preferred) {
    const found = voices.find(pred);
    if (found) return found;
  }
  return null;
}

function syncTtsUi() {
  const chapterBtn = document.getElementById('btn-tts-chapter');
  if (chapterBtn) {
    chapterBtn.innerHTML = ttsChapterPlaying
      ? `<i data-lucide="square" class="h-3 w-3"></i><span>정지</span>`
      : `<i data-lucide="volume-2" class="h-3.5 w-3.5"></i><span>듣기</span>`;
    chapterBtn.style.backgroundColor = ttsChapterPlaying ? 'var(--accent)' : '';
    chapterBtn.style.color = ttsChapterPlaying ? 'var(--accent-text)' : '';
    chapterBtn.style.borderColor = ttsChapterPlaying ? 'var(--accent)' : '';
  }
  const rateBtn = document.getElementById('btn-tts-rate');
  if (rateBtn) {
    rateBtn.textContent = `${getTtsRate().toFixed(1)}x`;
  }
  document.querySelectorAll('[data-verse-row], [data-verse-card]').forEach(el => {
    const vid = el.dataset.verseRow || el.dataset.verseCard;
    el.classList.toggle('is-speaking', !!ttsPlayingVerseId && vid === ttsPlayingVerseId);
  });
  refreshIcons();
}

function stopSpeech() {
  ttsSessionToken++;
  ttsPlayingVerseId = null;
  ttsChapterPlaying = false;
  if ('speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch (e) {}
  }
  syncTtsUi();
}

function speakEnglishText(text, opts = {}) {
  if (!('speechSynthesis' in window)) {
    showToast('이 브라우저에서는 음성 듣기를 지원하지 않습니다.');
    return;
  }
  const cleaned = cleanSpeechText(text);
  if (!cleaned) return;
  const token = ++ttsSessionToken;
  ttsChapterPlaying = !!opts.isChapter;
  ttsPlayingVerseId = opts.verseId || null;
  try { window.speechSynthesis.cancel(); } catch (e) {}

  const utter = new SpeechSynthesisUtterance(cleaned);
  utter.lang = 'en-US';
  const voice = pickEnglishVoice();
  if (voice) utter.voice = voice;
  utter.rate = opts.rate != null ? opts.rate : getTtsRate();

  utter.onend = () => {
    if (token !== ttsSessionToken) return;
    if (typeof opts.onDone === 'function') {
      opts.onDone();
    } else {
      ttsPlayingVerseId = null;
      ttsChapterPlaying = false;
      syncTtsUi();
    }
  };
  utter.onerror = () => {
    if (token !== ttsSessionToken) return;
    ttsPlayingVerseId = null;
    ttsChapterPlaying = false;
    syncTtsUi();
  };

  syncTtsUi();
  if (opts.scrollToVerse && opts.verseId) {
    const target = document.querySelector(`[data-verse-row="${CSS.escape(opts.verseId)}"], [data-verse-card="${CSS.escape(opts.verseId)}"]`);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  window.speechSynthesis.speak(utter);
}

function speakSingleVerse(verseId) {
  if (ttsPlayingVerseId === verseId && !ttsChapterPlaying) {
    stopSpeech();
    return;
  }
  const found = getVerseById(verseId);
  if (!found || !found.verse) return;
  const enTxt = getVerseEnText(found.verse);
  if (!enTxt) return;
  speakEnglishText(enTxt, { verseId, isChapter: false });
}

function playChapterAudio() {
  if (ttsChapterPlaying) {
    stopSpeech();
    return;
  }
  const ctx = getActiveChapterContext();
  if (!ctx || !ctx.verses || !ctx.verses.length) return;
  const verses = ctx.verses.filter(v => !!getVerseEnText(v));
  if (!verses.length) return;

  let idx = 0;
  if (focusedVerseId) {
    const foundIdx = verses.findIndex(v => v.id === focusedVerseId);
    if (foundIdx >= 0) idx = foundIdx;
  }

  const speakNext = () => {
    if (idx >= verses.length) {
      ttsPlayingVerseId = null;
      ttsChapterPlaying = false;
      syncTtsUi();
      showToast(`${ctx.title} 듣기를 마쳤습니다.`);
      return;
    }
    const v = verses[idx++];
    speakEnglishText(getVerseEnText(v), {
      verseId: v.id,
      isChapter: true,
      scrollToVerse: true,
      onDone: speakNext
    });
  };
  speakNext();
}

if ('speechSynthesis' in window) {
  try { window.speechSynthesis.onvoiceschanged = () => { pickEnglishVoice(); }; } catch (e) {}
}

// =========================================================================
// O(1) GLOBAL VOCAB INDEX & LIGHTWEIGHT LEMMATIZER (Zero per-word RegExp!)
// =========================================================================
function buildVocabIndex() {
  VOCAB_SINGLE_INDEX = new Map();
  VOCAB_PHRASE_INDEX = new Map();
  VOCAB_SCOPED_SINGLE = new Map();

  const allEntries = [
    ...Object.entries(state.customVocab || {}),
    ...Object.entries(VOCAB_DICT || {})
  ];

  for (const [id, entry] of allEntries) {
    if (!entry || !entry.word) continue;
    const scopedOnly = !!entry.scopedOnly;
    const cleanHead = String(entry.word || '')
      .replace(/\s*\([^)]*\)/g, '')
      .replace(/\s*\.\.\.\s*from/g, '')
      .trim()
      .toLowerCase();

    const parts = cleanHead.split(/\s+/).filter(Boolean);
    if (parts.length > 1) {
      const first = parts[0];
      if (!VOCAB_PHRASE_INDEX.has(first)) VOCAB_PHRASE_INDEX.set(first, []);
      VOCAB_PHRASE_INDEX.get(first).push({ words: parts, id, scopedOnly });
    } else if (parts.length === 1) {
      if (scopedOnly) {
        if (!VOCAB_SCOPED_SINGLE.has(parts[0])) VOCAB_SCOPED_SINGLE.set(parts[0], id);
      } else {
        if (!VOCAB_SINGLE_INDEX.has(parts[0])) VOCAB_SINGLE_INDEX.set(parts[0], id);
      }
    }

    if (Array.isArray(entry.forms)) {
      const targetMap = scopedOnly ? VOCAB_SCOPED_SINGLE : VOCAB_SINGLE_INDEX;
      for (const f of entry.forms) {
        const lf = String(f).toLowerCase();
        if (!targetMap.has(lf)) targetMap.set(lf, id);
      }
    }
  }

  for (const arr of VOCAB_PHRASE_INDEX.values()) {
    arr.sort((a, b) => b.words.length - a.words.length);
  }
}

function lookupGlobalVocabId(low) {
  if (VOCAB_SINGLE_INDEX.has(low)) return VOCAB_SINGLE_INDEX.get(low);
  if (low.length < 4) return null;

  if (low.endsWith('ies') && low.length > 4) {
    const c = low.slice(0, -3) + 'y';
    if (VOCAB_SINGLE_INDEX.has(c)) return VOCAB_SINGLE_INDEX.get(c);
  }
  if (low.endsWith('es') && low.length > 4) {
    const c1 = low.slice(0, -2);
    if (VOCAB_SINGLE_INDEX.has(c1)) return VOCAB_SINGLE_INDEX.get(c1);
    const c2 = low.slice(0, -1);
    if (VOCAB_SINGLE_INDEX.has(c2)) return VOCAB_SINGLE_INDEX.get(c2);
  }
  if (low.endsWith('s') && !low.endsWith('ss')) {
    const c = low.slice(0, -1);
    if (VOCAB_SINGLE_INDEX.has(c)) return VOCAB_SINGLE_INDEX.get(c);
  }
  if (low.endsWith('ied') && low.length > 4) {
    const c = low.slice(0, -3) + 'y';
    if (VOCAB_SINGLE_INDEX.has(c)) return VOCAB_SINGLE_INDEX.get(c);
  }
  if (low.endsWith('ed') && low.length > 4) {
    const base = low.slice(0, -2);
    if (VOCAB_SINGLE_INDEX.has(base)) return VOCAB_SINGLE_INDEX.get(base);
    if (VOCAB_SINGLE_INDEX.has(base + 'e')) return VOCAB_SINGLE_INDEX.get(base + 'e');
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      const undoubled = base.slice(0, -1);
      if (VOCAB_SINGLE_INDEX.has(undoubled)) return VOCAB_SINGLE_INDEX.get(undoubled);
    }
  }
  if (low.endsWith('ing') && low.length > 5) {
    const base = low.slice(0, -3);
    if (VOCAB_SINGLE_INDEX.has(base)) return VOCAB_SINGLE_INDEX.get(base);
    if (VOCAB_SINGLE_INDEX.has(base + 'e')) return VOCAB_SINGLE_INDEX.get(base + 'e');
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      const undoubled = base.slice(0, -1);
      if (VOCAB_SINGLE_INDEX.has(undoubled)) return VOCAB_SINGLE_INDEX.get(undoubled);
    }
  }
  if (low.endsWith('ily') && low.length > 5) {
    const c = low.slice(0, -3) + 'y';
    if (VOCAB_SINGLE_INDEX.has(c)) return VOCAB_SINGLE_INDEX.get(c);
  }
  if (low.endsWith('ly') && low.length > 5) {
    const c = low.slice(0, -2);
    if (VOCAB_SINGLE_INDEX.has(c)) return VOCAB_SINGLE_INDEX.get(c);
  }
  return null;
}

function renderHighlightedEnglish(enText, vocabIds) {
  if (!enText) return '';
  if (!state.showHighlights) {
    return escapeHtml(enText);
  }

  const tokens = enText.match(/[A-Za-z]+(?:['\u2019-][A-Za-z]+)*|[^A-Za-z]+/g);
  if (!tokens) return escapeHtml(enText);

  const scopedSet = (vocabIds && vocabIds.length) ? new Set(vocabIds) : null;
  const savedSet = new Set(state.savedVocabIds || []);
  const customMap = state.customVocab || null;
  const out = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const chCode = tok.charCodeAt(0);
    const isWord = (chCode >= 65 && chCode <= 90) || (chCode >= 97 && chCode <= 122);
    if (!isWord) {
      out.push(escapeHtml(tok));
      continue;
    }

    const low = tok.toLowerCase();

    // 1) Multi-word phrase check (O(1) first-word index, longest-first)
    let matchedPhrase = null;
    const phraseCands = VOCAB_PHRASE_INDEX.get(low);
    if (phraseCands) {
      for (const cand of phraseCands) {
        if (cand.scopedOnly && (!scopedSet || !scopedSet.has(cand.id))) continue;
        const need = cand.words.length;
        const endIdx = i + (need - 1) * 2;
        if (endIdx >= tokens.length) continue;
        let ok = true;
        for (let k = 1; k < need; k++) {
          const sep = tokens[i + k * 2 - 1];
          const nextWord = tokens[i + k * 2];
          if (!/^\s+$/.test(sep) || nextWord.toLowerCase() !== cand.words[k]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matchedPhrase = { id: cand.id, endIdx };
          break;
        }
      }
    }

    if (matchedPhrase) {
      const phraseText = tokens.slice(i, matchedPhrase.endIdx + 1).join('');
      const isSaved = savedSet.has(matchedPhrase.id);
      out.push(`<button type="button" data-vocab-id="${matchedPhrase.id}" class="vocab-word ${isSaved ? 'is-saved' : ''}">${escapeHtml(phraseText)}</button>`);
      i = matchedPhrase.endIdx;
      continue;
    }

    // 2) Curated verse-scoped single word (e.g. for-conj, called, life)
    let vocabId = null;
    if (scopedSet && VOCAB_SCOPED_SINGLE.has(low)) {
      const sid = VOCAB_SCOPED_SINGLE.get(low);
      if (scopedSet.has(sid)) vocabId = sid;
    }

    // 3) Global O(1) dictionary + lightweight stemmer
    if (!vocabId) {
      vocabId = lookupGlobalVocabId(low);
    }

    if (vocabId) {
      const isSaved = savedSet.has(vocabId);
      out.push(`<button type="button" data-vocab-id="${vocabId}" class="vocab-word ${isSaved ? 'is-saved' : ''}">${escapeHtml(tok)}</button>`);
      continue;
    }

    // 4) User-added custom vocabulary
    const cleanKey = low.replace(/[^a-z0-9]/g, '');
    if (cleanKey && customMap && customMap['u-' + cleanKey]) {
      out.push(`<button type="button" data-vocab-id="u-${cleanKey}" class="vocab-word is-saved">${escapeHtml(tok)}</button>`);
      continue;
    }

    // 5) Plain interactive word
    out.push(`<span class="plain-word" data-plain-word="${escapeHtml(tok)}">${escapeHtml(tok)}</span>`);
  }

  return out.join('');
}

// =========================================================================
// REAL-TIME RULE-BASED ENGLISH CHUNKER (0 KB data overhead, all 66 books)
// Breath-length clause chunking (2–4 natural chunks, never over-fragmented)
// =========================================================================
const CHUNK_CLAUSE_STARTERS = new Set([
  'and', 'but', 'for', 'nor', 'or', 'yet', 'so',
  'because', 'although', 'though', 'unless', 'until', 'while', 'when', 'where',
  'whereas', 'lest', 'since', 'that', 'which', 'who', 'whom', 'whose',
  'whoever', 'whatever', 'before', 'after', 'if'
]);

function autoChunkEnglish(enText) {
  const clean = String(enText || '').trim();
  if (!clean) return [];

  // Pass 1: Split only at strong sentence/clause punctuation (. ? ! ; : —), NOT every comma
  const rawSegments = clean
    .replace(/([.!?;:—][”"'’)\]]*)\s+/g, '$1\n')
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean);

  // Merge tiny fragments (<= 3 words) so short intros like "God said," don't dangle alone
  const merged = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    const wordCount = (seg.match(/[A-Za-z]+/g) || []).length;
    const isSentenceEnd = /[.?!][”"'’)\]]*$/.test(seg);
    if (wordCount <= 3 && !isSentenceEnd && i + 1 < rawSegments.length) {
      rawSegments[i + 1] = seg + ' ' + rawSegments[i + 1];
    } else if (wordCount <= 2 && merged.length > 0 && !/[.?!][”"'’)\]]*$/.test(merged[merged.length - 1])) {
      merged[merged.length - 1] += ' ' + seg;
    } else {
      merged.push(seg);
    }
  }

  // Pass 2: Gently split only long segments (>= 13 words) at commas or major clause conjunctions
  function splitLongSegment(seg) {
    const words = seg.split(/\s+/);
    if (words.length < 13) return [seg];

    const result = [];
    let start = 0;

    while (words.length - start >= 13) {
      let splitAt = -1;
      const minLeft = start + 5;
      const maxScan = Math.min(words.length - 5, start + 14);
      const target = start + Math.min(9, Math.floor((words.length - start) / 2));

      // Priority 1: Comma closest to natural mid-point
      let bestDist = Infinity;
      for (let i = minLeft; i <= maxScan; i++) {
        if (/[,][”"'’)\]]*$/.test(words[i - 1])) {
          const dist = Math.abs(i - target);
          if (dist < bestDist) {
            bestDist = dist;
            splitAt = i;
          }
        }
      }

      // Priority 2: Major clause conjunction closest to mid-point
      if (splitAt === -1) {
        for (let i = minLeft; i <= maxScan; i++) {
          const w = words[i].toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
          if (!CHUNK_CLAUSE_STARTERS.has(w)) continue;
          if ((w === 'and' || w === 'or') && words.length - i < 5) continue;
          const dist = Math.abs(i - target);
          if (dist < bestDist) {
            bestDist = dist;
            splitAt = i;
          }
        }
      }

      if (splitAt === -1) break;
      result.push(words.slice(start, splitAt).join(' '));
      start = splitAt;
    }

    if (start < words.length) {
      result.push(words.slice(start).join(' '));
    }
    return result;
  }

  const finalChunks = [];
  for (const seg of merged) {
    for (const part of splitLongSegment(seg)) {
      finalChunks.push(part);
    }
  }
  return finalChunks;
}

// =========================================================================
// PROGRESS & TONGDOK HELPERS
// =========================================================================
function getReadChapters(bookId) {
  return (state.readChapters && Array.isArray(state.readChapters[bookId])) ? state.readChapters[bookId] : [];
}

function getTongdokStats() {
  const books = booksCatalog.books || [];
  let totalCh = 0, readCh = 0, otRead = 0, ntRead = 0, completedBooks = 0;
  books.forEach(b => {
    totalCh += b.chapters || 0;
    const capped = Math.min(getReadChapters(b.id).length, b.chapters || 0);
    readCh += capped;
    if (b.testament === 'OT') otRead += capped;
    else ntRead += capped;
    if (b.chapters > 0 && capped >= b.chapters) completedBooks++;
  });
  const pct = totalCh > 0 ? Math.round((readCh / totalCh) * 1000) / 10 : 0;
  return { totalCh, readCh, otRead, ntRead, completedBooks, totalBooks: books.length, pct };
}

function getCompletedRounds() {
  const n = Number(state.completedRounds);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function getCurrentRound() {
  return getCompletedRounds() + 1;
}

function updateOverallProgress() {
  const stats = getTongdokStats();
  const curRound = getCurrentRound();
  document.getElementById('top-progress-bar').style.width = `${Math.min(100, stats.pct)}%`;
  document.getElementById('header-subtitle').textContent = `${curRound}독 중 · ${stats.readCh.toLocaleString()}/${stats.totalCh.toLocaleString()}장 (${stats.pct}%)`;
}

function toggleSingleChapterRead(bookId, chNum) {
  state.readChapters = state.readChapters || {};
  const list = [...getReadChapters(bookId)];
  const idx = list.indexOf(chNum);
  if (idx >= 0) {
    list.splice(idx, 1);
    showToast('읽음 표시를 해제했습니다.');
  } else {
    list.push(chNum);
    list.sort((a, b) => a - b);
    showToast('통독 기록에 저장했습니다.');
  }
  state.readChapters[bookId] = list;
  saveState();
}

function toggleWholeBookRead(bookId) {
  const meta = (booksCatalog.books || []).find(b => b.id === bookId);
  if (!meta) return;
  state.readChapters = state.readChapters || {};
  const current = getReadChapters(bookId);
  if (current.length >= meta.chapters) {
    state.readChapters[bookId] = [];
    showToast(`${meta.koName} 전체 체크를 해제했습니다.`);
  } else {
    state.readChapters[bookId] = Array.from({ length: meta.chapters }, (_, i) => i + 1);
    showToast(`${meta.koName} (${meta.chapters}장) 통독 완료!`);
  }
  saveState();
}

function recordRecentChapter(bookId, chNum) {
  if (!bookId || !chNum) return;
  const list = Array.isArray(state.recentChapters) ? state.recentChapters : [];
  const filtered = list.filter(x => !(x.bookId === bookId && Number(x.chapter) === Number(chNum)));
  filtered.unshift({ bookId, chapter: Number(chNum) });
  state.recentChapters = filtered.slice(0, 6);
}

function renderRecentChaptersBar() {
  const bar = document.getElementById('recent-chapters-bar');
  if (!bar) return;
  const books = booksCatalog.books || [];
  const list = (Array.isArray(state.recentChapters) ? state.recentChapters : [])
    .filter(x => !(!isCustomActive() && x.bookId === state.activeBookId && Number(x.chapter) === Number(state.activeChapterNum)))
    .slice(0, 4);
  if (!list.length) {
    bar.classList.add('hidden');
    bar.classList.remove('flex');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.classList.add('flex');
  bar.innerHTML = `<span class="shrink-0 font-semibold" style="color: var(--text-soft);">최근</span>` + list.map(item => {
    const meta = books.find(b => b.id === item.bookId);
    if (!meta) return '';
    const unit = meta.id === 'psalms' ? '편' : '장';
    return `<button type="button" data-recent-jump="${escapeHtml(item.bookId)}:${item.chapter}"
      class="shrink-0 rounded-full border px-2.5 py-0.5 font-medium transition-colors"
      style="border-color: var(--border); background-color: var(--bg-elevated); color: var(--text-muted);">${escapeHtml(meta.koName)} ${item.chapter}${unit}</button>`;
  }).join('');
}

async function navigateToBookChapter(bookId, chNum = 1, opts = {}) {
  stopSpeech();
  if (!isCustomActive() && state.activeBookId && state.activeChapterNum) {
    recordRecentChapter(state.activeBookId, state.activeChapterNum);
  }
  await ensureBookLoaded(bookId);
  state.activeBookId = bookId;
  state.activeChapterNum = chNum;
  recordRecentChapter(bookId, chNum);
  verseViewOverrides = {};
  focusedVerseId = opts.focusVerseId || null;
  if (opts.openMemo && opts.focusVerseId) {
    openGrammarMap[opts.focusVerseId] = true;
  }
  saveState();
  switchTab('read', { skipScrollTop: !!opts.skipScrollTop });
}

function getAdjacentChapterTarget(ctx, delta) {
  if (!ctx || ctx.isCustom) return null;
  const books = booksCatalog.books || [];
  if (delta < 0) {
    if (ctx.chapterNum > 1) return { bookId: ctx.bookId, chapterNum: ctx.chapterNum - 1 };
    const idx = books.findIndex(b => b.id === ctx.bookId);
    if (idx > 0) {
      const prev = books[idx - 1];
      return { bookId: prev.id, chapterNum: prev.chapters || 1 };
    }
    return null;
  }
  if (ctx.chapterNum < ctx.totalChapters) return { bookId: ctx.bookId, chapterNum: ctx.chapterNum + 1 };
  const idx = books.findIndex(b => b.id === ctx.bookId);
  if (idx >= 0 && idx + 1 < books.length) {
    return { bookId: books[idx + 1].id, chapterNum: 1 };
  }
  return null;
}

async function navigateAdjacentChapter(delta) {
  const ctx = getActiveChapterContext();
  const target = getAdjacentChapterTarget(ctx, delta);
  if (target) await navigateToBookChapter(target.bookId, target.chapterNum);
}

// =========================================================================
// THEME / TAB / RENDER
// =========================================================================
function applyThemeAndTypography() {
  document.documentElement.setAttribute('data-theme', state.theme);
  const themeColors = { sepia: '#F5EFE4', light: '#F8F7F4', dark: '#15171A' };
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', themeColors[state.theme] || '#F5EFE4');
  document.getElementById('font-size-label').textContent = `${state.fontSize}px`;
  document.getElementById('settings-font-val').textContent = `${state.fontSize}px`;
  document.getElementById('settings-font-range').value = state.fontSize;
  document.getElementById('toggle-vocab-highlights').checked = state.showHighlights;
  const rlToggle = document.getElementById('toggle-red-letter');
  if (rlToggle) rlToggle.checked = state.showRedLetter !== false;
  const rateBtn = document.getElementById('btn-tts-rate');
  if (rateBtn) rateBtn.textContent = `${getTtsRate().toFixed(1)}x`;

  document.querySelectorAll('.theme-choice-btn').forEach(btn => {
    const active = btn.dataset.themeChoice === state.theme;
    btn.style.borderColor = active ? 'var(--accent)' : 'var(--border)';
    btn.style.backgroundColor = active ? 'var(--accent-soft)' : 'var(--bg-elevated)';
    btn.style.color = active ? 'var(--accent)' : 'var(--text)';
  });

  document.querySelectorAll('.layout-btn').forEach(btn => {
    const active = btn.dataset.layout === state.layout;
    btn.classList.toggle('pill-active', active);
    btn.style.backgroundColor = active ? '' : 'transparent';
    btn.style.color = active ? '' : 'var(--text-muted)';
  });

  document.querySelectorAll('.study-mode-btn').forEach(btn => {
    const active = btn.dataset.studyMode === (state.studyMode || 'clean');
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  document.querySelectorAll('.layout-modal-btn').forEach(btn => {
    const active = btn.dataset.layoutModal === state.layout;
    btn.style.borderColor = active ? 'var(--accent)' : 'var(--border)';
    btn.style.backgroundColor = active ? 'var(--accent-soft)' : 'var(--bg-elevated)';
    btn.style.color = active ? 'var(--accent)' : 'var(--text)';
  });
}

function syncFloatingChapterNav() {
  const prevBtn = document.getElementById('btn-float-prev');
  const nextBtn = document.getElementById('btn-float-next');
  if (!prevBtn || !nextBtn) return;
  const ctx = getActiveChapterContext();
  const show = state.activeTab === 'read' && !!ctx && !ctx.isCustom;
  prevBtn.classList.toggle('is-visible', show);
  nextBtn.classList.toggle('is-visible', show);
  if (show) {
    const prevTarget = getAdjacentChapterTarget(ctx, -1);
    const nextTarget = getAdjacentChapterTarget(ctx, 1);
    prevBtn.disabled = !prevTarget;
    nextBtn.disabled = !nextTarget;
    const books = booksCatalog.books || [];
    if (prevTarget) {
      const pb = books.find(b => b.id === prevTarget.bookId);
      const u = prevTarget.bookId === 'psalms' ? '편' : '장';
      prevBtn.title = pb ? `이전: ${pb.koName} ${prevTarget.chapterNum}${u} (←)` : '이전 장 (←)';
    }
    if (nextTarget) {
      const nb = books.find(b => b.id === nextTarget.bookId);
      const u = nextTarget.bookId === 'psalms' ? '편' : '장';
      nextBtn.title = nb ? `다음: ${nb.koName} ${nextTarget.chapterNum}${u} (→)` : '다음 장 (→)';
    }
  }
}

function switchTab(tab, opts = {}) {
  const validTabs = ['read', 'notes', 'vocab', 'review', 'add'];
  const nextTab = validTabs.includes(tab) ? tab : 'read';
  if (state.activeTab !== nextTab) stopSpeech();
  state.activeTab = nextTab;
  if (!opts.isInit) saveState();
  validTabs.forEach(t => {
    document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== nextTab);
  });
  document.querySelectorAll('.nav-tab').forEach(btn => {
    const active = btn.dataset.tab === nextTab;
    btn.style.color = active ? 'var(--accent)' : 'var(--text-soft)';
    btn.style.backgroundColor = active ? 'var(--accent-soft)' : 'transparent';
  });
  if (nextTab === 'read') renderReadingTab();
  if (nextTab === 'notes') renderNotesTab();
  if (nextTab === 'vocab') renderVocabTab();
  if (nextTab === 'review') renderReviewTab();
  if (nextTab === 'add') renderAddTab();
  syncFloatingChapterNav();
  if (!opts.skipScrollTop) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  refreshIcons();
}

// =========================================================================
// RED-LETTER EDITION RENDERING (예수님 말씀 적색 표기 · 2,059절)
// =========================================================================
function getRedLetterSpec(verseId) {
  if (state.showRedLetter === false || !verseId) return null;
  return RED_LETTER_MAP[verseId] || null;
}

function renderEnglishWithRedLetter(text, vocabIds, verseId) {
  const rl = getRedLetterSpec(verseId);
  if (!rl) return renderHighlightedEnglish(text, vocabIds);
  if (rl === 1) {
    return `<span class="red-letter">${renderHighlightedEnglish(text, vocabIds)}</span>`;
  }
  const isDefaultWeb = (state.activeEnTranslationId || 'web') === 'web';
  if (!isDefaultWeb || !Array.isArray(rl.e) || !rl.e.length) {
    return renderHighlightedEnglish(text, vocabIds);
  }
  const out = [];
  let cursor = 0;
  for (const [s, e] of rl.e) {
    const start = Math.max(cursor, Math.min(text.length, s));
    const end = Math.max(start, Math.min(text.length, e));
    if (start > cursor) {
      out.push(renderHighlightedEnglish(text.slice(cursor, start), vocabIds));
    }
    if (end > start) {
      out.push(`<span class="red-letter">${renderHighlightedEnglish(text.slice(start, end), vocabIds)}</span>`);
    }
    cursor = end;
  }
  if (cursor < text.length) {
    out.push(renderHighlightedEnglish(text.slice(cursor), vocabIds));
  }
  return out.join('');
}

function renderKoreanWithRedLetter(text, verseId) {
  const rl = getRedLetterSpec(verseId);
  if (!rl) return escapeHtml(text);
  if (rl === 1) {
    return `<span class="red-letter-ko">${escapeHtml(text)}</span>`;
  }
  const isDefaultKrv = (state.activeKoTranslationId || 'krv') === 'krv';
  if (!isDefaultKrv || !Array.isArray(rl.k) || !rl.k.length) {
    return escapeHtml(text);
  }
  const out = [];
  let cursor = 0;
  for (const [s, e] of rl.k) {
    const start = Math.max(cursor, Math.min(text.length, s));
    const end = Math.max(start, Math.min(text.length, e));
    if (start > cursor) out.push(escapeHtml(text.slice(cursor, start)));
    if (end > start) out.push(`<span class="red-letter-ko">${escapeHtml(text.slice(start, end))}</span>`);
    cursor = end;
  }
  if (cursor < text.length) out.push(escapeHtml(text.slice(cursor)));
  return out.join('');
}

function isChunkInRedLetter(chunkText, enFullText, verseId) {
  const rl = getRedLetterSpec(verseId);
  if (!rl) return false;
  if (rl === 1) return true;
  if ((state.activeEnTranslationId || 'web') !== 'web' || !Array.isArray(rl.e)) return false;
  const normChunk = String(chunkText || '').trim();
  if (!normChunk) return false;
  const idx = String(enFullText || '').indexOf(normChunk);
  if (idx < 0) return false;
  const mid = idx + Math.floor(normChunk.length / 2);
  return rl.e.some(([s, e]) => mid >= s && mid <= e);
}

function renderVerseModeMiniSwitch(verseId, activeMode, hasGrammarData) {
  const dot = hasGrammarData
    ? `<span class="ml-0.5 inline-block h-1 w-1 rounded-full" style="background-color: var(--accent);"></span>`
    : '';
  return `
    <div class="verse-mode-mini" role="group" aria-label="이 절 보기 모드">
      <button type="button" data-action="set-verse-mode" data-verse-id="${escapeHtml(verseId)}" data-mode="clean" class="verse-mode-btn ${activeMode === 'clean' ? 'is-active' : ''}">읽기</button>
      <button type="button" data-action="set-verse-mode" data-verse-id="${escapeHtml(verseId)}" data-mode="chunk" class="verse-mode-btn ${activeMode === 'chunk' ? 'is-active' : ''}">끊어</button>
      <button type="button" data-action="set-verse-mode" data-verse-id="${escapeHtml(verseId)}" data-mode="grammar" class="verse-mode-btn ${activeMode === 'grammar' ? 'is-active' : ''}">문법${dot}</button>
    </div>
  `;
}

function renderVerseStudyBody(v, vMode, opts) {
  const { enTxt, koTxt, isSide, showEn, showKo, enSize, koSize } = opts;
  const hasChunks = Array.isArray(v.chunks) && v.chunks.length > 0;
  const hasGrammarSegs = Array.isArray(v.grammarSegments) && v.grammarSegments.length > 0;
  const hasGrammarNote = !!(v.grammarNote || (v.clauses && v.clauses.length));

  if (vMode === 'chunk' && hasChunks) {
    return `
      <div class="mb-1 text-[10.5px] font-medium" style="color: var(--text-soft);">※ 아래 한글 풀이는 <strong>학습용 참고 직역</strong>입니다.</div>
      <div class="chunk-list">
        ${v.chunks.map(ch => {
          const isRed = isChunkInRedLetter(ch.en, enTxt, v.id);
          return `
            <div class="chunk-card">
              ${showEn ? `<p class="font-en leading-[1.6] ${isRed ? 'red-letter' : ''}" style="font-size: ${Math.max(14, enSize - 1)}px; ${isRed ? '' : 'color: var(--text);'}">${renderHighlightedEnglish(ch.en, v.vocabIds)}</p>` : ''}
              ${showKo ? `<p class="chunk-ko ${isRed ? 'red-letter-ko' : ''}"><span class="mr-1 font-semibold" style="color: var(--accent);">→</span>${escapeHtml(ch.ko)}</p>` : ''}
            </div>
          `;
        }).join('')}
      </div>
      ${showKo ? `<p class="font-ko-serif mt-2.5 rounded-xl px-2.5 py-2 text-[12px] leading-relaxed" style="background-color: var(--bg-elevated); border: 1px dashed var(--border); color: var(--text-soft);">전체 번역: ${renderKoreanWithRedLetter(koTxt, v.id)}</p>` : ''}
    `;
  }
  if (vMode === 'chunk' && !hasChunks) {
    const autoChunks = showEn ? autoChunkEnglish(enTxt) : [];
    return `
      ${showEn ? `
        <div class="mb-1 flex items-center justify-between text-[10.5px] font-medium" style="color: var(--text-soft);">
          <span>자동 끊어읽기 · 구문 단위</span>
          <span>단어 탭으로 바로 뜻 보기</span>
        </div>
        <div class="chunk-list">
          ${autoChunks.map((chunkEn, idx) => {
            const isRed = isChunkInRedLetter(chunkEn, enTxt, v.id);
            return `
              <div class="chunk-card flex items-baseline gap-2">
                <span class="shrink-0 font-mono text-[10.5px] font-semibold" style="color: var(--accent); opacity: 0.75;">${idx + 1}</span>
                <p class="font-en leading-[1.65] ${isRed ? 'red-letter' : ''}" style="font-size: ${Math.max(14, enSize - 1)}px; ${isRed ? '' : 'color: var(--text);'}">${renderHighlightedEnglish(chunkEn, v.vocabIds)}</p>
              </div>
            `;
          }).join('')}
        </div>
      ` : ''}
      ${showKo ? `<p class="font-ko-serif ${showEn ? 'mt-2.5' : ''} rounded-xl px-3 py-2 leading-[1.7]" style="font-size: ${koSize}px; background-color: var(--bg-elevated); border: 1px dashed var(--border); color: var(--text-muted);">${showEn ? '<span class="mr-1 text-[11px] font-semibold" style="color: var(--text-soft);">전체 번역</span>' : ''}${renderKoreanWithRedLetter(koTxt, v.id)}</p>` : ''}
    `;
  }
  if (vMode === 'grammar' && hasGrammarSegs) {
    return `
      <div class="space-y-2.5">
        ${showEn ? `
          <p class="font-en grammar-inline-wrap" style="font-size: ${enSize}px; color: var(--text);">
            ${v.grammarSegments.map(seg => `
              <span class="g-seg clause-${seg.tone || 'blue'}">${renderHighlightedEnglish(seg.en, v.vocabIds)}<span class="g-tag">[${escapeHtml(seg.tag)}]</span></span>
            `).join(' ')}
          </p>
        ` : ''}
        ${showKo ? `<p class="font-ko-serif rounded-xl px-3 py-2 leading-[1.68]" style="font-size: ${koSize}px; background-color: var(--bg-subtle); color: var(--text-muted);">${renderKoreanWithRedLetter(koTxt, v.id)}</p>` : ''}
      </div>
    `;
  }
  return `
    <div class="${isSide ? 'grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-5 lg:gap-8' : 'space-y-2.5'}">
      ${showEn ? `<p class="font-en leading-[1.72]" style="font-size: ${enSize}px; color: var(--text);">${renderEnglishWithRedLetter(enTxt, v.vocabIds, v.id)}</p>` : ''}
      ${showKo ? `<p class="font-ko-serif leading-[1.72]" style="font-size: ${koSize}px; color: var(--text-muted);">${renderKoreanWithRedLetter(koTxt, v.id)}</p>` : ''}
    </div>
    ${vMode === 'grammar' && !hasGrammarNote ? `<p class="mt-2 text-[11px]" style="color: var(--text-soft);">이 절은 등록된 문법 분석이 없습니다 · 단어를 탭해 뜻을 보거나 메모를 남길 수 있어요.</p>` : ''}
  `;
}

function renderReadingTab() {
  setActiveWordHighlight(null);
  const ctx = getActiveChapterContext();
  if (!ctx) return;

  // Update book & chapter navigator
  document.getElementById('nav-book-label').textContent = ctx.bookTitle;
  const chSelect = document.getElementById('nav-chapter-select');
  const unit = ctx.bookId === 'psalms' ? '편' : '장';
  if (ctx.isCustom) {
    chSelect.innerHTML = `<option value="1">내 구절</option>`;
    chSelect.disabled = true;
  } else {
    chSelect.disabled = false;
    chSelect.innerHTML = Array.from({ length: ctx.totalChapters }, (_, i) => {
      const n = i + 1;
      const done = getReadChapters(ctx.bookId).includes(n);
      return `<option value="${n}" ${n === ctx.chapterNum ? 'selected' : ''}>${n}${unit}${done ? ' ✓' : ''}</option>`;
    }).join('');
  }

  document.getElementById('btn-prev-chapter').disabled = !getAdjacentChapterTarget(ctx, -1);
  document.getElementById('btn-next-chapter').disabled = !getAdjacentChapterTarget(ctx, 1);
  syncFloatingChapterNav();

  // Active header metadata
  const enTr = getActiveTranslationName('en');
  const koTr = getActiveTranslationName('ko');
  document.getElementById('btn-meta-translation').textContent =
    `${enTr.name}${enTr.isLocal ? ' (로컬)' : ''} · ${koTr.name}${koTr.isLocal ? ' (로컬)' : ''}`;
  document.getElementById('passage-title').textContent = ctx.title;
  const focusEl = document.getElementById('passage-focus');
  const isBoilerplateFocus = !ctx.focus || ctx.focus.includes('모든 영단어를 탭해');
  if (focusEl) {
    focusEl.textContent = isBoilerplateFocus ? '' : ctx.focus;
    focusEl.classList.toggle('hidden', isBoilerplateFocus);
  }
  renderRecentChaptersBar();

  const container = document.getElementById('verses-container');
  const currentMode = state.studyMode || 'clean';
  const isSide = state.layout === 'side';
  const showEn = state.layout !== 'ko';
  const showKo = state.layout !== 'en';
  const enSize = state.fontSize;
  const koSize = Math.max(13, Math.round(state.fontSize * 0.9));

  if (currentMode === 'clean') {
    container.className = 'clean-page-sheet mode-clean space-y-0.5';
    container.innerHTML = ctx.verses.map(v => {
      const vMode = verseViewOverrides[v.id] || 'clean';
      const isOverridden = vMode !== 'clean';
      const isBookmarked = !!state.bookmarkedVerses[v.id];
      const isGrammarOpen = !!openGrammarMap[v.id];
      const hasGrammarData = !!(v.grammarNote || (v.clauses && v.clauses.length) || (v.grammarSegments && v.grammarSegments.length));
      const hasGrammarPanelContent = !!(v.grammarNote || (v.clauses && v.clauses.length));
      const showGrammarPanel = (openGrammarMap[v.id] === true) || (openGrammarMap[v.id] !== false && vMode === 'grammar' && hasGrammarPanelContent);
      const isFocused = focusedVerseId === v.id || showGrammarPanel || isOverridden;
      const noteVal = state.notes[v.id] || '';
      const enTxt = getVerseEnText(v);
      const koTxt = getVerseKoText(v);
      const tagsHtml = (v.grammarTags || []).map(t =>
        `<span class="clause-${t.tone || 'blue'} rounded-full px-2 py-0.5 text-[10px] font-semibold">${escapeHtml(t.label)}</span>`
      ).join('');
      const clausesHtml = (v.clauses || []).map(c =>
        `<div class="clause-${c.tone || 'blue'} rounded-xl px-2.5 py-2">
          <div class="font-en text-[13px] font-semibold">${escapeHtml(c.text)}</div>
          <div class="mt-0.5 text-[11px] opacity-90">${escapeHtml(c.role)}</div>
        </div>`
      ).join('');

      const verseContentHtml = isOverridden
        ? `
          <div class="mb-2 flex items-center gap-1.5">
            <span class="flex h-5 min-w-5 items-center justify-center rounded-md px-1 text-[11px] font-bold tabular-nums"
              style="background-color: var(--accent-soft); color: var(--accent);">${escapeHtml(String(v.num))}</span>
            ${vMode === 'grammar' ? tagsHtml : ''}
          </div>
          ${renderVerseStudyBody(v, vMode, { enTxt, koTxt, isSide, showEn, showKo, enSize, koSize })}
        `
        : `
          <div class="${isSide ? 'grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-6 lg:gap-10' : 'space-y-1'}">
            ${showEn ? `
              <p class="font-en leading-[1.78]" style="font-size: ${enSize}px; color: var(--text);">
                <sup class="verse-sup">${escapeHtml(String(v.num))}</sup>${renderEnglishWithRedLetter(enTxt, v.vocabIds, v.id)}
                ${isBookmarked ? `<span class="ml-1 inline-block text-[10px] align-super" style="color: var(--vocab-border);" title="북마크됨">●</span>` : ''}
                ${noteVal.trim() ? `<span class="ml-0.5 inline-block text-[10px] align-super" style="color: var(--accent);" title="묵상 메모 있음">✎</span>` : ''}
              </p>
            ` : ''}
            ${showKo ? `
              <p class="font-ko-serif leading-[1.72]" style="font-size: ${koSize}px; color: ${state.layout === 'ko' ? 'var(--text)' : 'var(--text-muted)'};">
                ${!showEn ? `<sup class="verse-sup">${escapeHtml(String(v.num))}</sup>` : ''}${renderKoreanWithRedLetter(koTxt, v.id)}
              </p>
            ` : ''}
          </div>
        `;

      return `
        <div class="clean-verse-row ${isFocused ? 'is-focused' : ''}" data-verse-row="${escapeHtml(v.id)}">
          ${verseContentHtml}
          ${isFocused ? `
            <div class="clean-inline-actions">
              ${renderVerseModeMiniSwitch(v.id, vMode, hasGrammarData)}
              <button type="button" data-action="speak-verse" data-verse-id="${escapeHtml(v.id)}"
                class="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold"
                style="background-color: ${ttsPlayingVerseId === v.id ? 'var(--accent)' : 'var(--accent-soft)'}; color: ${ttsPlayingVerseId === v.id ? 'var(--accent-text)' : 'var(--accent)'};">
                <i data-lucide="volume-2" class="h-3 w-3"></i>
                <span>${ttsPlayingVerseId === v.id ? '정지' : '발음'}</span>
              </button>
              <button type="button" data-action="toggle-grammar" data-verse-id="${escapeHtml(v.id)}"
                class="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold"
                style="background-color: ${showGrammarPanel ? 'var(--accent)' : 'var(--bg-subtle)'}; color: ${showGrammarPanel ? 'var(--accent-text)' : 'var(--text)'};">
                <i data-lucide="notebook-pen" class="h-3 w-3"></i>
                <span>${hasGrammarPanelContent ? (showGrammarPanel ? '문법 노트 접기' : '문법 노트') : (showGrammarPanel ? '메모 접기' : '메모')}</span>
              </button>
              <button type="button" data-action="bookmark" data-verse-id="${escapeHtml(v.id)}"
                class="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold"
                style="background-color: ${isBookmarked ? 'var(--vocab-bg)' : 'var(--bg-subtle)'}; color: ${isBookmarked ? 'var(--vocab-text)' : 'var(--text-muted)'};">
                <i data-lucide="bookmark" class="h-3 w-3"></i>
                <span>${isBookmarked ? '북마크됨' : '북마크'}</span>
              </button>
            </div>
          ` : ''}
          <div id="grammar-panel-${escapeHtml(v.id)}" class="${showGrammarPanel ? '' : 'hidden'} mt-2.5 space-y-2.5 rounded-2xl p-3.5" style="background-color: var(--bg-subtle);">
            ${tagsHtml ? `<div class="flex flex-wrap gap-1.5">${tagsHtml}</div>` : ''}
            ${clausesHtml ? `<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">${clausesHtml}</div>` : ''}
            ${v.grammarNote ? `<div class="text-[13px] leading-relaxed" style="color: var(--text);"><span class="mr-1 font-bold" style="color: var(--accent);">해설</span>${escapeHtml(v.grammarNote)}</div>` : ''}
            <div>
              <div class="mb-1 flex items-center justify-between">
                <label for="memo-${escapeHtml(v.id)}" class="text-[11px] font-semibold" style="color: var(--text-muted);">내 묵상 · 문법 메모</label>
                <span id="memo-saved-${escapeHtml(v.id)}" class="text-[10px] opacity-0 transition-opacity" style="color: var(--done-text);">자동 저장됨</span>
              </div>
              <textarea id="memo-${escapeHtml(v.id)}" data-note-verse-id="${escapeHtml(v.id)}" rows="2"
                placeholder="이 절에서 헷갈렸던 표현이나 묵상 내용을 자유롭게 적어보세요..."
                class="w-full rounded-xl border p-2.5 text-xs leading-relaxed outline-none"
                style="background-color: var(--bg-elevated); border-color: var(--border); color: var(--text);">${escapeHtml(noteVal)}</textarea>
            </div>
          </div>
        </div>
      `;
    }).join('');
  } else {
    container.className = 'space-y-3.5';
    container.innerHTML = ctx.verses.map(v => {
      const vMode = verseViewOverrides[v.id] || currentMode;
      const isBookmarked = !!state.bookmarkedVerses[v.id];
      const isGrammarOpen = !!openGrammarMap[v.id];
      const noteVal = state.notes[v.id] || '';
      const enTxt = getVerseEnText(v);
      const koTxt = getVerseKoText(v);
      const hasGrammarData = !!(v.grammarNote || (v.clauses && v.clauses.length) || (v.grammarSegments && v.grammarSegments.length));
      const tagsHtml = (v.grammarTags || []).map(t =>
        `<span class="clause-${t.tone || 'blue'} rounded-full px-2 py-0.5 text-[10px] font-semibold">${escapeHtml(t.label)}</span>`
      ).join('');
      const clausesHtml = (v.clauses || []).map(c =>
        `<div class="clause-${c.tone || 'blue'} rounded-xl px-2.5 py-2">
          <div class="font-en text-[13px] font-semibold">${escapeHtml(c.text)}</div>
          <div class="mt-0.5 text-[11px] opacity-90">${escapeHtml(c.role)}</div>
        </div>`
      ).join('');

      const bodyHtml = renderVerseStudyBody(v, vMode, { enTxt, koTxt, isSide, showEn, showKo, enSize, koSize });
      const hasGrammarPanelContent = !!(v.grammarNote || (v.clauses && v.clauses.length));
      const showGrammarPanel = (openGrammarMap[v.id] === true) || (openGrammarMap[v.id] !== false && vMode === 'grammar' && hasGrammarPanelContent);
      return `
        <article class="surface-card rounded-2xl p-4 transition-all" data-verse-card="${escapeHtml(v.id)}">
          <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="flex h-6 min-w-6 items-center justify-center rounded-lg px-1.5 text-xs font-bold tabular-nums"
                style="background-color: var(--accent-soft); color: var(--accent);">${escapeHtml(String(v.num))}</span>
              ${vMode === 'grammar' ? tagsHtml : ''}
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              ${renderVerseModeMiniSwitch(v.id, vMode, hasGrammarData)}
              <button type="button" data-action="speak-verse" data-verse-id="${escapeHtml(v.id)}" title="이 절 영어 듣기"
                class="flex h-8 w-8 items-center justify-center rounded-lg"
                style="background-color: ${ttsPlayingVerseId === v.id ? 'var(--accent)' : 'var(--bg-subtle)'}; color: ${ttsPlayingVerseId === v.id ? 'var(--accent-text)' : 'var(--accent)'};">
                <i data-lucide="volume-2" class="h-4 w-4"></i>
              </button>
              <button type="button" data-action="bookmark" data-verse-id="${escapeHtml(v.id)}" title="북마크"
                class="flex h-8 w-8 items-center justify-center rounded-lg"
                style="background-color: ${isBookmarked ? 'var(--vocab-bg)' : 'var(--bg-subtle)'}; color: ${isBookmarked ? 'var(--vocab-text)' : 'var(--text-soft)'};">
                <i data-lucide="bookmark" class="h-4 w-4"></i>
              </button>
            </div>
          </div>
          ${bodyHtml}
          <div class="mt-3 flex items-center justify-between gap-2 border-t pt-2" style="border-color: var(--border);">
            <button type="button" data-action="toggle-grammar" data-verse-id="${escapeHtml(v.id)}"
              class="flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-semibold"
              style="background-color: ${showGrammarPanel ? 'var(--accent)' : 'var(--bg-subtle)'}; color: ${showGrammarPanel ? 'var(--accent-text)' : 'var(--text)'};">
              <i data-lucide="notebook-pen" class="h-3.5 w-3.5"></i>
              <span>${v.grammarNote ? '문법 노트' : '메모'} ${showGrammarPanel ? '접기' : '보기'}</span>
            </button>
          </div>
          <div id="grammar-panel-${escapeHtml(v.id)}" class="${showGrammarPanel ? '' : 'hidden'} mt-3 space-y-3 rounded-2xl p-3.5" style="background-color: var(--bg-subtle);">
            ${clausesHtml ? `<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">${clausesHtml}</div>` : ''}
            ${v.grammarNote ? `<div class="text-[13px] leading-relaxed" style="color: var(--text);"><span class="mr-1 font-bold" style="color: var(--accent);">해설</span>${escapeHtml(v.grammarNote)}</div>` : ''}
            <div>
              <div class="mb-1 flex items-center justify-between">
                <label for="memo-${escapeHtml(v.id)}" class="text-[11px] font-semibold" style="color: var(--text-muted);">내 묵상 · 문법 메모</label>
                <span id="memo-saved-${escapeHtml(v.id)}" class="text-[10px] opacity-0 transition-opacity" style="color: var(--done-text);">자동 저장됨</span>
              </div>
              <textarea id="memo-${escapeHtml(v.id)}" data-note-verse-id="${escapeHtml(v.id)}" rows="2"
                placeholder="이 절에서 헷갈렸던 표현이나 묵상 내용을 자유롭게 적어보세요..."
                class="w-full rounded-xl border p-2.5 text-xs leading-relaxed outline-none"
                style="background-color: var(--bg-elevated); border-color: var(--border); color: var(--text);">${escapeHtml(noteVal)}</textarea>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // Bottom chapter completion & prev/next footer
  const footerEl = document.getElementById('passage-complete-footer');
  if (ctx.isCustom) {
    footerEl.innerHTML = '';
  } else {
    const isChRead = getReadChapters(ctx.bookId).includes(ctx.chapterNum);
    const prevTarget = getAdjacentChapterTarget(ctx, -1);
    const nextTarget = getAdjacentChapterTarget(ctx, 1);
    const hasPrev = !!prevTarget;
    const hasNext = !!nextTarget;
    footerEl.innerHTML = `
      <div class="flex flex-wrap items-center justify-center gap-2 pt-2">
        <button id="btn-footer-prev" type="button" ${!hasPrev ? 'disabled' : ''} class="btn-subtle rounded-full px-3.5 py-2 text-xs font-semibold disabled:opacity-40">‹ 이전</button>
        <button id="btn-toggle-chapter-read" type="button"
          class="flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-xs font-semibold transition-all"
          style="border-color: ${isChRead ? 'var(--done-text)' : 'var(--border)'}; background-color: ${isChRead ? 'var(--done-bg)' : 'var(--bg-elevated)'}; color: ${isChRead ? 'var(--done-text)' : 'var(--text-muted)'};">
          <i data-lucide="${isChRead ? 'check-circle-2' : 'circle'}" class="h-3.5 w-3.5"></i>
          <span>${isChRead ? `${escapeHtml(ctx.title)} 읽음 완료 ✓` : '이 장 읽음 완료'}</span>
        </button>
        ${!isChRead && hasNext ? `
          <button type="button" data-footer-complete-next
            class="btn-primary flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold shadow-sm transition-all">
            <i data-lucide="check-circle-2" class="h-3.5 w-3.5"></i>
            <span>읽음 완료 · 다음 장 ›</span>
          </button>
        ` : ''}
        <button id="btn-footer-next" type="button" ${!hasNext ? 'disabled' : ''} class="btn-subtle rounded-full px-3.5 py-2 text-xs font-semibold disabled:opacity-40">다음 ›</button>
      </div>
    `;
    document.getElementById('btn-toggle-chapter-read').addEventListener('click', () => {
      toggleSingleChapterRead(ctx.bookId, ctx.chapterNum);
      renderReadingTab();
    });
    const completeNextBtn = footerEl.querySelector('[data-footer-complete-next]');
    if (completeNextBtn && nextTarget) {
      completeNextBtn.addEventListener('click', async () => {
        state.readChapters = state.readChapters || {};
        const list = [...getReadChapters(ctx.bookId)];
        if (!list.includes(ctx.chapterNum)) {
          list.push(ctx.chapterNum);
          list.sort((a, b) => a - b);
          state.readChapters[ctx.bookId] = list;
        }
        const nextBookMeta = (booksCatalog.books || []).find(b => b.id === nextTarget.bookId);
        const nextUnit = nextTarget.bookId === 'psalms' ? '편' : '장';
        const nextLabel = nextBookMeta ? `${nextBookMeta.koName} ${nextTarget.chapterNum}${nextUnit}` : '다음 장';
        await navigateToBookChapter(nextTarget.bookId, nextTarget.chapterNum);
        showToast(`${ctx.title} 통독 완료 → ${nextLabel}`);
      });
    }
    document.getElementById('btn-footer-prev').addEventListener('click', () => navigateAdjacentChapter(-1));
    document.getElementById('btn-footer-next').addEventListener('click', () => navigateAdjacentChapter(1));
  }

  updateOverallProgress();
  refreshIcons();
}

// =========================================================================
// 66-BOOK CATALOG & TONGDOK MODAL (2-Pane Desktop Split / 2-Step Mobile)
// =========================================================================
const KO_BOOK_ABBR = {
  '창': 'genesis', '출': 'exodus', '레': 'leviticus', '민': 'numbers', '신': 'deuteronomy',
  '수': 'joshua', '삿': 'judges', '룻': 'ruth', '삼상': '1-samuel', '삼하': '2-samuel',
  '왕상': '1-kings', '왕하': '2-kings', '대상': '1-chronicles', '대하': '2-chronicles',
  '스': 'ezra', '느': 'nehemiah', '에': 'esther', '욥': 'job', '시': 'psalms', '잠': 'proverbs',
  '전': 'ecclesiastes', '아': 'song-of-solomon', '사': 'isaiah', '렘': 'jeremiah', '애': 'lamentations',
  '겔': 'ezekiel', '단': 'daniel', '호': 'hosea', '욜': 'joel', '암': 'amos', '옵': 'obadiah',
  '욘': 'jonah', '미': 'micah', '나': 'nahum', '합': 'habakkuk', '습': 'zephaniah', '학': 'haggai',
  '슥': 'zechariah', '말': 'malachi', '마': 'matthew', '막': 'mark', '눅': 'luke', '요': 'john',
  '행': 'acts', '롬': 'romans', '고전': '1-corinthians', '고후': '2-corinthians', '갈': 'galatians',
  '엡': 'ephesians', '빌': 'philippians', '골': 'colossians', '살전': '1-thessalonians',
  '살후': '2-thessalonians', '딤전': '1-timothy', '딤후': '2-timothy', '딛': 'titus',
  '몬': 'philemon', '히': 'hebrews', '약': 'james', '벧전': '1-peter', '벧후': '2-peter',
  '요일': '1-john', '요이': '2-john', '요삼': '3-john', '유': 'jude', '계': 'revelation'
};

function parseQuickJumpQuery(rawQuery, books) {
  const q = String(rawQuery || '').trim();
  if (!q) return null;
  const m = q.match(/^([가-힣A-Za-z0-9\s]+?)\s*(\d+)(?:[:장편]\s*\d*)?$/);
  if (!m) return null;
  const namePart = m[1].trim().toLowerCase();
  const chNum = Number(m[2]);
  if (!namePart || !chNum || chNum < 1) return null;

  let book = null;
  if (KO_BOOK_ABBR[namePart]) {
    book = books.find(b => b.id === KO_BOOK_ABBR[namePart]);
  }
  if (!book) {
    book = books.find(b => b.koName === namePart || b.enName.toLowerCase() === namePart);
  }
  if (!book) {
    book = books.find(b => b.koName.startsWith(namePart) || b.enName.toLowerCase().startsWith(namePart));
  }
  if (!book) return null;
  const clamped = Math.min(book.chapters, Math.max(1, chNum));
  const unit = book.id === 'psalms' ? '편' : '장';
  return { bookId: book.id, chapter: clamped, label: `${book.koName} ${clamped}${unit}으로 바로 이동` };
}

function openBooksModal(opts = {}) {
  drawerCheckMode = false;
  bookModalQuery = '';
  bookModalMobileView = opts.mobileView || 'books';
  const searchEl = document.getElementById('book-search-input');
  if (searchEl) searchEl.value = '';
  if (!drawerBookId || opts.focusActive) {
    drawerBookId = !isCustomActive() ? state.activeBookId : 'genesis';
  }
  renderBooksCatalogModal();
  const m = document.getElementById('books-modal');
  m.classList.remove('hidden');
  m.classList.add('flex');
}

function renderBooksCatalogModal() {
  const books = booksCatalog.books || [];
  const stats = getTongdokStats();
  const prevRounds = getCompletedRounds();
  const curRound = prevRounds + 1;
  const history = Array.isArray(state.readingHistory) ? state.readingHistory : [];

  if (!drawerBookId || !books.some(b => b.id === drawerBookId)) {
    drawerBookId = (!isCustomActive() && books.some(b => b.id === state.activeBookId)) ? state.activeBookId : (books[0]?.id || 'genesis');
  }

  document.getElementById('tongdok-current-round').textContent = `현재 ${curRound}독 중`;
  document.getElementById('tongdok-prev-rounds').textContent = `${prevRounds}독`;
  document.getElementById('tongdok-round-label').textContent = `${curRound}독 진행률`;
  document.getElementById('tongdok-chapters-text').textContent = `${stats.readCh.toLocaleString()} / ${stats.totalCh.toLocaleString()}장`;
  document.getElementById('tongdok-pct-text').textContent = `${stats.pct}%`;
  document.getElementById('tongdok-progress-bar').style.width = `${Math.min(100, stats.pct)}%`;
  document.getElementById('tongdok-books-text').textContent = `완료한 책 ${stats.completedBooks} / ${stats.totalBooks}권`;
  document.getElementById('tongdok-split-text').textContent = `구약 ${stats.otRead}장 · 신약 ${stats.ntRead}장`;

  const histToggleBtn = document.getElementById('btn-toggle-round-history');
  if (histToggleBtn) {
    histToggleBtn.textContent = roundHistoryOpen ? '회차 · 기록 ▴' : (history.length ? `회차 · 기록 (${history.length}) ▾` : '회차 · 기록 ▾');
    histToggleBtn.style.borderColor = roundHistoryOpen ? 'var(--accent)' : 'var(--border)';
    histToggleBtn.style.color = roundHistoryOpen ? 'var(--accent)' : 'var(--text)';
  }

  const histDrawer = document.getElementById('round-history-drawer');
  if (histDrawer) {
    histDrawer.classList.toggle('hidden', !roundHistoryOpen);
    if (roundHistoryOpen) {
      const finishBtn = document.getElementById('btn-finish-current-round');
      if (finishBtn) finishBtn.textContent = `이번 ${curRound}독 완료 · ${curRound + 1}독 시작`;
      const rhRoundInput = document.getElementById('rh-round');
      if (rhRoundInput && !rhRoundInput.value) {
        rhRoundInput.value = String(Math.max(1, prevRounds || 1));
      }
      const histListEl = document.getElementById('round-history-list');
      if (!history.length) {
        histListEl.innerHTML = `<p class="py-1 text-[11px]" style="color: var(--text-soft);">아직 등록된 이전 완독 기록이 없습니다. 아래에서 과거 통독 시기나 메모를 남길 수 있어요.</p>`;
      } else {
        const sorted = [...history].sort((a, b) => (Number(b.round) || 0) - (Number(a.round) || 0));
        histListEl.innerHTML = sorted.map(item => `
          <div class="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px]" style="background-color: var(--bg-subtle);">
            <div class="min-w-0">
              <span class="font-bold" style="color: var(--accent);">${escapeHtml(String(item.round))}독 완료</span>
              ${item.date ? `<span class="ml-1.5 tabular-nums" style="color: var(--text-muted);">${escapeHtml(item.date)}</span>` : ''}
              ${item.note ? `<span class="ml-1.5" style="color: var(--text);">· ${escapeHtml(item.note)}</span>` : ''}
            </div>
            <button type="button" data-del-round-hist="${escapeHtml(item.id)}" aria-label="기록 삭제"
              class="flex h-5 w-5 shrink-0 items-center justify-center rounded-md" style="color: var(--warn-text);">×</button>
          </div>
        `).join('');
      }
    }
  }

  // Quick Jump Banner
  quickJumpTarget = parseQuickJumpQuery(bookModalQuery, books);
  const qjBtn = document.getElementById('btn-book-quick-jump');
  if (qjBtn) {
    if (quickJumpTarget) {
      document.getElementById('book-quick-jump-label').textContent = quickJumpTarget.label;
      qjBtn.classList.remove('hidden');
      qjBtn.classList.add('flex');
    } else {
      qjBtn.classList.add('hidden');
      qjBtn.classList.remove('flex');
    }
  }

  // Mobile 2-step vs Desktop 2-pane visibility (controlled cleanly via CSS attribute)
  const splitWrap = document.getElementById('books-split-wrap');
  if (splitWrap) {
    splitWrap.setAttribute('data-mobile-view', bookModalMobileView === 'chapters' ? 'chapters' : 'books');
  }

  // Tabs
  document.querySelectorAll('.book-tab-btn').forEach(btn => {
    const active = btn.dataset.bookTab === bookModalTab;
    btn.classList.toggle('pill-active', active);
    btn.style.backgroundColor = active ? '' : 'transparent';
    btn.style.color = active ? '' : 'var(--text-muted)';
  });

  // Render Right Pane (Chapters of selected book)
  const meta = books.find(b => b.id === drawerBookId);
  if (meta) {
    const readList = getReadChapters(meta.id);
    const isAllDone = readList.length >= meta.chapters;
    const unit = meta.id === 'psalms' ? '편' : '장';
    document.getElementById('bcd-title').textContent = `${meta.koName} · ${meta.enName}`;
    document.getElementById('bcd-sub').textContent = drawerCheckMode
      ? `체크 모드 · ${unit} 번호를 눌러 읽음 표시 (${readList.length}/${meta.chapters}${unit})`
      : `${unit} 번호를 누르면 바로 열립니다 (${readList.length}/${meta.chapters}${unit} 읽음)`;
    document.getElementById('bcd-toggle-all').textContent = isAllDone ? '전체 해제' : '전체 완료';

    const checkModeBtn = document.getElementById('bcd-check-mode');
    if (checkModeBtn) {
      checkModeBtn.textContent = drawerCheckMode ? '체크 중 ✓' : '통독 체크';
      checkModeBtn.style.backgroundColor = drawerCheckMode ? 'var(--accent)' : '';
      checkModeBtn.style.color = drawerCheckMode ? 'var(--accent-text)' : '';
    }

    document.getElementById('bcd-grid').innerHTML = Array.from({ length: meta.chapters }, (_, i) => {
      const num = i + 1;
      const done = readList.includes(num);
      const isCurrent = !isCustomActive() && drawerBookId === state.activeBookId && num === Number(state.activeChapterNum);
      const borderStyle = isCurrent
        ? 'var(--accent)'
        : (done ? 'var(--done-text)' : 'var(--border)');
      const bgStyle = isCurrent
        ? 'var(--accent)'
        : (done ? 'var(--done-bg)' : 'var(--bg-elevated)');
      const colorStyle = isCurrent
        ? 'var(--accent-text)'
        : (done ? 'var(--done-text)' : 'var(--text)');
      return `
        <button type="button" data-drawer-ch="${num}"
          class="flex h-10 items-center justify-center rounded-xl border text-xs font-semibold tabular-nums transition-transform active:scale-95"
          style="border-color: ${borderStyle}; background-color: ${bgStyle}; color: ${colorStyle};">
          ${num}${done && !isCurrent ? '<span class="ml-0.5 text-[10px]">✓</span>' : ''}
        </button>
      `;
    }).join('');
  }

  // Render Left Pane (66-Book Grid)
  const qLower = bookModalQuery.trim().toLowerCase();
  const qNameOnly = qLower.replace(/\s*\d+.*$/, '').trim();
  let filtered = books;
  if (bookModalTab === 'OT' || bookModalTab === 'NT') {
    filtered = filtered.filter(b => b.testament === bookModalTab);
  }
  if (qNameOnly) {
    const abbrTarget = KO_BOOK_ABBR[qNameOnly];
    filtered = filtered.filter(b =>
      b.koName.toLowerCase().includes(qNameOnly) ||
      b.enName.toLowerCase().includes(qNameOnly) ||
      (abbrTarget && b.id === abbrTarget)
    );
  }

  const listEl = document.getElementById('books-catalog-list');
  if (!filtered.length) {
    listEl.innerHTML = `<div class="col-span-full py-10 text-center text-xs" style="color: var(--text-soft);">"${escapeHtml(bookModalQuery)}"에 해당하는 책이 없습니다.</div>`;
  } else {
    listEl.innerHTML = filtered.map(b => {
      const readCount = Math.min(getReadChapters(b.id).length, b.chapters);
      const pct = b.chapters > 0 ? Math.round((readCount / b.chapters) * 100) : 0;
      const isBookDone = readCount >= b.chapters;
      const isSelected = drawerBookId === b.id;
      const isReading = !isCustomActive() && state.activeBookId === b.id;
      return `
        <div class="relative flex flex-col overflow-hidden rounded-xl border transition-colors"
          style="border-color: ${isSelected ? 'var(--accent)' : (isBookDone ? 'var(--done-text)' : 'var(--border)')}; background-color: ${isSelected ? 'var(--accent-soft)' : (isBookDone ? 'var(--done-bg)' : 'var(--bg-elevated)')};">
          <div class="flex items-center justify-between gap-1 px-2.5 py-2">
            <button type="button" data-open-drawer="${escapeHtml(b.id)}" class="min-w-0 flex-1 text-left">
              <div class="flex items-center gap-1">
                <span class="truncate text-[13px] font-bold" style="color: ${isSelected ? 'var(--accent)' : 'var(--text)'};">${escapeHtml(b.koName)}</span>
                ${isReading ? `<span class="h-1.5 w-1.5 shrink-0 rounded-full" style="background-color: var(--accent);" title="현재 읽는 책"></span>` : ''}
              </div>
              <div class="mt-0.5 flex items-center gap-1 text-[10px] tabular-nums" style="color: var(--text-muted);">
                <span>${readCount}/${b.chapters}</span>
                <span class="truncate opacity-70">· ${escapeHtml(b.enName)}</span>
              </div>
            </button>
            <button type="button" data-toggle-book="${escapeHtml(b.id)}" title="${isBookDone ? '전체 해제' : '책 전체 완료'}"
              class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border"
              style="border-color: ${isBookDone ? 'var(--done-text)' : 'var(--border)'}; background-color: ${isBookDone ? 'var(--done-text)' : 'var(--bg)'}; color: ${isBookDone ? '#FFFFFF' : 'var(--text-soft)'};">
              <i data-lucide="check" class="h-3 w-3"></i>
            </button>
          </div>
          <div class="h-[2.5px] w-full" style="background-color: var(--border); opacity: 0.45;">
            <div class="h-full" style="width: ${pct}%; background-color: ${isBookDone ? 'var(--done-text)' : 'var(--accent)'};"></div>
          </div>
        </div>
      `;
    }).join('');
  }
  refreshIcons();
}

// =========================================================================
// 3-STEP PROGRESSIVE WORD POPOVER
// =========================================================================
function shortPronHint(pron) {
  if (!pron) return '';
  const parts = String(pron).split('·');
  return parts.length > 1 ? parts[1].trim() : parts[0].trim();
}

function applyPopoverStep(step) {
  const isCurated = !!activeVocabId;
  const maxStep = isCurated ? 3 : 2;
  popStep = Math.max(1, Math.min(maxStep, step));
  [1, 2, 3].forEach(n => {
    const dot = document.getElementById(`sdot-${n}`);
    if (dot) {
      dot.classList.toggle('hidden', n > maxStep);
      dot.classList.toggle('is-on', n <= popStep);
    }
  });
  document.querySelectorAll('[data-pop-step]').forEach(btn => {
    const s = Number(btn.dataset.popStep);
    btn.classList.toggle('hidden', s > maxStep);
    btn.classList.toggle('is-active', s === popStep);
  });
  document.getElementById('vm-step-2').classList.toggle('hidden', popStep < 2);
  document.getElementById('vm-step-3').classList.toggle('hidden', !isCurated || popStep < 3);
  document.getElementById('vm-curated-details').classList.toggle('hidden', !isCurated);
  document.getElementById('vm-custom-form').classList.toggle('hidden', isCurated);
  refreshIcons();
}

function populateVerseContext(verseId) {
  const found = getVerseById(verseId);
  popVerse = found;
  const refEl = document.getElementById('vm-verse-ref');
  const koEl = document.getElementById('vm-verse-ko');
  const tagsEl = document.getElementById('vm-grammar-brief-wrap');
  const briefEl = document.getElementById('vm-grammar-brief');
  const clausesBox = document.getElementById('vm-clauses-box');
  if (!found) {
    refEl.textContent = '';
    koEl.textContent = '해당 구절을 읽기 탭에서 열면 전체 해석을 볼 수 있습니다.';
    tagsEl.innerHTML = '';
    briefEl.textContent = '';
    clausesBox.innerHTML = '';
    return;
  }
  const { verse, title } = found;
  refEl.textContent = `(${title}:${verse.num})`;
  koEl.textContent = getVerseKoText(verse);
  tagsEl.innerHTML = (verse.grammarTags || []).map(t =>
    `<span class="clause-${t.tone || 'blue'} rounded-full px-2 py-0.5 text-[10px] font-semibold">${escapeHtml(t.label)}</span>`
  ).join('');
  const noteText = verse.grammarNote || '';
  briefEl.textContent = noteText ? (noteText.split(/(?<=\.)\s+/)[0] || noteText) : '이 절에 등록된 문법 노트가 없습니다.';
  clausesBox.innerHTML = (verse.clauses || []).map(c =>
    `<div class="clause-${c.tone || 'blue'} rounded-xl px-2.5 py-1.5">
      <div class="font-en text-[12px] font-semibold">${escapeHtml(c.text)}</div>
      <div class="text-[10.5px] opacity-90">${escapeHtml(c.role)}</div>
    </div>`
  ).join('');
}

function openVocabModal(vocabId, verseId) {
  hideVocabHoverTip(true);
  const entry = getAllVocabMap()[vocabId];
  if (!entry) return;
  const key = `c:${vocabId}:${verseId || ''}`;
  const isOpen = !document.getElementById('vocab-modal').classList.contains('is-hidden');
  if (isOpen && activePopKey === key) {
    applyPopoverStep(popStep >= 3 ? 1 : popStep + 1);
    return;
  }
  activePopKey = key;
  activeVocabId = vocabId;
  pendingPlainWord = null;
  document.getElementById('vm-word').textContent = entry.word;
  document.getElementById('vm-pron-short').textContent = shortPronHint(entry.pron);
  document.getElementById('vm-meaning-line').textContent = entry.meaning;
  document.getElementById('vm-meaning-line').classList.remove('hidden');
  document.getElementById('btn-toggle-save-vocab').classList.remove('hidden');
  document.getElementById('vm-dict-links').classList.add('hidden');
  document.getElementById('vm-dict-links').classList.remove('flex');
  document.getElementById('vm-curated-naver').href = `https://en.dict.naver.com/#/search?query=${encodeURIComponent(entry.word)}`;
  document.getElementById('vm-pos').textContent = entry.pos || '단어';
  document.getElementById('vm-ref').textContent = entry.ref || '';
  document.getElementById('vm-confusing').textContent = entry.confusing || '별도 메모가 없습니다.';
  const exBox = document.getElementById('vm-example-box');
  if (entry.exampleEn) {
    document.getElementById('vm-example-en').textContent = entry.exampleEn;
    document.getElementById('vm-example-ko').textContent = entry.exampleKo || '';
    exBox.classList.remove('hidden');
  } else exBox.classList.add('hidden');
  populateVerseContext(verseId);
  syncVocabModalButtons();
  applyPopoverStep(1);
  document.getElementById('vocab-modal').classList.remove('is-hidden');
  refreshIcons();
}

function openPlainWordModal(word, verseId) {
  hideVocabHoverTip(true);
  const cleanWord = String(word || '').trim();
  if (!cleanWord) return;
  const key = `p:${cleanWord.toLowerCase()}:${verseId || ''}`;
  const isOpen = !document.getElementById('vocab-modal').classList.contains('is-hidden');
  if (isOpen && activePopKey === key) {
    applyPopoverStep(popStep >= 2 ? 1 : popStep + 1);
    return;
  }
  activePopKey = key;
  activeVocabId = null;
  pendingPlainWord = cleanWord;
  document.getElementById('vm-word').textContent = cleanWord;
  document.getElementById('vm-pron-short').textContent = '';
  document.getElementById('vm-meaning-line').classList.add('hidden');
  document.getElementById('btn-toggle-save-vocab').classList.add('hidden');
  const dl = document.getElementById('vm-dict-links');
  dl.classList.remove('hidden');
  dl.classList.add('flex');
  const enc = encodeURIComponent(cleanWord);
  document.getElementById('vm-link-naver').href = `https://en.dict.naver.com/#/search?query=${enc}`;
  document.getElementById('vm-link-google').href = `https://www.google.com/search?q=${enc}+%EB%9C%BB`;
  document.getElementById('vm-custom-meaning').value = '';
  document.getElementById('vm-custom-note').value = '';
  populateVerseContext(verseId);
  applyPopoverStep(1);
  document.getElementById('vocab-modal').classList.remove('is-hidden');
  refreshIcons();
}

function saveUserCustomVocab(rawWord, rawMeaning, rawNote, refLabel) {
  const cleanWord = String(rawWord || '').trim();
  const meaning = String(rawMeaning || '').trim();
  const note = String(rawNote || '').trim();
  if (!cleanWord || !meaning) return null;
  const slug = cleanWord.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const id = 'u-' + (slug || Date.now());
  const ctx = getActiveChapterContext();
  state.customVocab = state.customVocab || {};
  state.customVocab[id] = {
    id,
    word: cleanWord,
    pron: '내 추가 단어',
    pos: '직접 추가',
    ref: refLabel || (ctx ? ctx.title : '직접 추가'),
    meaning,
    confusing: note || '직접 추가해 저장한 단어입니다.',
    exampleEn: '',
    exampleKo: ''
  };
  if (!state.savedVocabIds.includes(id)) state.savedVocabIds.unshift(id);
  buildVocabIndex();
  saveState();
  return id;
}

function syncVocabModalButtons() {
  if (!activeVocabId) return;
  const isSaved = state.savedVocabIds.includes(activeVocabId);
  const saveBtn = document.getElementById('btn-toggle-save-vocab');
  saveBtn.innerHTML = isSaved ? `<i data-lucide="bookmark-check" class="h-3.5 w-3.5"></i><span>저장됨</span>` : `<i data-lucide="bookmark-plus" class="h-3.5 w-3.5"></i><span>단어장</span>`;
  saveBtn.style.backgroundColor = isSaved ? 'var(--accent-soft)' : 'var(--bg-subtle)';
  saveBtn.style.color = isSaved ? 'var(--accent)' : 'var(--text)';
  saveBtn.style.borderColor = isSaved ? 'var(--accent)' : 'var(--border)';
  const isReview = state.mastery[activeVocabId] === 'review';
  const revBtn = document.getElementById('btn-mark-review-vocab');
  revBtn.textContent = isReview ? '복습 표시됨' : '다시 보기 표시';
  revBtn.style.borderColor = isReview ? 'var(--vocab-border)' : 'var(--border)';
  revBtn.style.backgroundColor = isReview ? 'var(--vocab-bg)' : 'var(--bg-subtle)';
  revBtn.style.color = isReview ? 'var(--vocab-text)' : 'var(--text)';
  refreshIcons();
}

function closeVocabModal() {
  hideVocabHoverTip(true);
  document.getElementById('vocab-modal').classList.add('is-hidden');
  setActiveWordHighlight(null);
  activeVocabId = null;
  pendingPlainWord = null;
  activePopKey = null;
  popStep = 1;
}

// =========================================================================
// DESKTOP MOUSE-HOVER VOCAB TOOLTIP (pointer: fine only)
// =========================================================================
function supportsFineHover() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

function hideVocabHoverTip(immediate = false) {
  clearTimeout(hoverTipShowTimer);
  clearTimeout(hoverTipHideTimer);
  hoverTipShowTimer = null;
  const doHide = () => {
    const tip = document.getElementById('vocab-hover-tip');
    if (tip) {
      tip.classList.remove('is-visible');
      tip.setAttribute('aria-hidden', 'true');
    }
    hoverTipTargetEl = null;
  };
  if (immediate) doHide();
  else hoverTipHideTimer = setTimeout(doHide, 80);
}

function showVocabHoverTip(el) {
  if (!el || !supportsFineHover()) return;
  const modalOpen = !document.getElementById('vocab-modal').classList.contains('is-hidden');
  if (modalOpen) return;

  const vocabId = el.dataset.vocabId;
  const entry = vocabId ? getAllVocabMap()[vocabId] : null;
  if (!entry) return;

  const tip = document.getElementById('vocab-hover-tip');
  if (!tip) return;

  document.getElementById('vht-word').textContent = entry.word || '';
  const pronEl = document.getElementById('vht-pron');
  const pronTxt = shortPronHint(entry.pron);
  pronEl.textContent = pronTxt;
  pronEl.classList.toggle('hidden', !pronTxt);
  const posEl = document.getElementById('vht-pos');
  const posTxt = entry.pos || '';
  posEl.textContent = posTxt;
  posEl.classList.toggle('hidden', !posTxt);
  document.getElementById('vht-meaning').textContent = entry.meaning || '';

  // Measure off-screen position then place neatly above (or below if near top)
  tip.style.left = '0px';
  tip.style.top = '0px';
  const rect = el.getBoundingClientRect();
  const tipW = tip.offsetWidth || 220;
  const tipH = tip.offsetHeight || 72;
  const pad = 12;
  const gap = 8;

  let left = rect.left + rect.width / 2 - tipW / 2;
  left = Math.max(pad, Math.min(window.innerWidth - tipW - pad, left));

  let top = rect.top - tipH - gap;
  if (top < 64) {
    top = rect.bottom + gap;
  }
  top = Math.max(pad, Math.min(window.innerHeight - tipH - pad, top));

  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.classList.add('is-visible');
  tip.setAttribute('aria-hidden', 'false');
  hoverTipTargetEl = el;
}

function scheduleVocabHoverTip(el) {
  if (!supportsFineHover()) return;
  clearTimeout(hoverTipHideTimer);
  clearTimeout(hoverTipShowTimer);
  if (hoverTipTargetEl === el) return;
  const tip = document.getElementById('vocab-hover-tip');
  const alreadyVisible = tip && tip.classList.contains('is-visible');
  hoverTipShowTimer = setTimeout(() => showVocabHoverTip(el), alreadyVisible ? 30 : 110);
}

// =========================================================================
// BOOKMARKS & MEDITATION NOTES TAB (북마크 · 묵상 모아보기)
// =========================================================================
const VERSE_ID_PREFIX_TO_BOOK = {
  gen: 'genesis',
  psa: 'psalms',
  rom: 'romans'
};

function parseVerseRef(verseId) {
  const id = String(verseId || '').trim();
  if (!id) return null;

  for (const p of (state.customPassages || [])) {
    const v = (p.verses || []).find(item => item.id === id);
    if (v) {
      return {
        isCustom: true,
        verseId: id,
        bookId: p.id,
        bookKo: p.title,
        bookEn: p.enTitle || 'Custom',
        bookOrder: 999,
        chapter: 1,
        verseNum: Number(v.num) || 1,
        label: p.title,
        verse: v
      };
    }
  }

  const m = id.match(/^(.+)-(\d+)-(\d+)$/);
  if (!m) return null;
  const rawPrefix = m[1];
  const bookId = VERSE_ID_PREFIX_TO_BOOK[rawPrefix] || rawPrefix;
  const chapter = Number(m[2]);
  const verseNum = Number(m[3]);
  const meta = (booksCatalog.books || []).find(b => b.id === bookId);
  if (!meta) return null;
  return {
    isCustom: false,
    verseId: id,
    bookId: meta.id,
    bookKo: meta.koName,
    bookEn: meta.enName,
    bookOrder: meta.order || 999,
    chapter,
    verseNum,
    label: `${meta.koName} ${chapter}:${verseNum}`
  };
}

function lookupVerseFromCache(ref) {
  if (!ref) return null;
  if (ref.isCustom) return ref.verse || null;
  const book = loadedBooksCache[ref.bookId];
  if (!book || !Array.isArray(book.chapters)) return null;
  const chObj = book.chapters.find(c => Number(c.chapter) === Number(ref.chapter));
  if (!chObj || !Array.isArray(chObj.verses)) return null;
  return chObj.verses.find(v => v.id === ref.verseId) || chObj.verses.find(v => Number(v.num) === Number(ref.verseNum)) || null;
}

async function jumpToVerse(verseId) {
  const ref = parseVerseRef(verseId);
  if (!ref) return;
  const hasNote = !!((state.notes && state.notes[verseId]) || '').trim();

  if (ref.isCustom) {
    stopSpeech();
    state.activeBookId = ref.bookId;
    focusedVerseId = verseId;
    if (hasNote) openGrammarMap[verseId] = true;
    saveState();
    switchTab('read', { skipScrollTop: true });
  } else {
    await navigateToBookChapter(ref.bookId, ref.chapter, {
      focusVerseId: verseId,
      openMemo: hasNote,
      skipScrollTop: true
    });
  }

  requestAnimationFrame(() => {
    const safeSel = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(verseId) : verseId;
    const el = document.querySelector(`[data-verse-row="${safeSel}"], [data-verse-card="${safeSel}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });
}

async function renderNotesTab() {
  const seq = ++notesRenderSeq;
  const bmMap = state.bookmarkedVerses || {};
  const noteMap = state.notes || {};

  const idSet = new Set();
  let bookmarkCount = 0;
  let memoCount = 0;

  for (const [vid, flag] of Object.entries(bmMap)) {
    if (flag) {
      idSet.add(vid);
      bookmarkCount++;
    }
  }
  for (const [vid, txt] of Object.entries(noteMap)) {
    if (String(txt || '').trim()) {
      idSet.add(vid);
      memoCount++;
    }
  }

  const badge = document.getElementById('notes-count-badge');
  if (badge) badge.textContent = `북마크 ${bookmarkCount} · 메모 ${memoCount}`;

  document.querySelectorAll('.notes-filter-btn').forEach(btn => {
    const active = btn.dataset.notesFilter === notesFilter;
    btn.style.borderColor = active ? 'var(--accent)' : 'var(--border)';
    btn.style.backgroundColor = active ? 'var(--accent)' : 'var(--bg-elevated)';
    btn.style.color = active ? 'var(--accent-text)' : 'var(--text)';
  });

  const listEl = document.getElementById('notes-list');
  if (!listEl) return;

  if (!idSet.size) {
    listEl.innerHTML = `
      <div class="surface-card col-span-full rounded-2xl p-8 text-center">
        <p class="text-sm font-semibold">아직 저장한 북마크나 묵상 메모가 없습니다</p>
        <p class="mt-1 text-xs leading-relaxed" style="color: var(--text-muted);">
          읽기 탭에서 원하는 절을 누르면 북마크하거나 묵상·문법 메모를 남길 수 있어요.
        </p>
        <button type="button" data-action="go-read-tab" class="btn-primary mt-4 rounded-xl px-4 py-2 text-xs font-semibold">
          읽기 탭으로 이동
        </button>
      </div>
    `;
    refreshIcons();
    return;
  }

  const parsedEntries = [...idSet]
    .map(vid => ({ verseId: vid, ref: parseVerseRef(vid) }))
    .filter(item => item.ref);

  const booksToLoad = [...new Set(
    parsedEntries
      .filter(item => !item.ref.isCustom && !loadedBooksCache[item.ref.bookId])
      .map(item => item.ref.bookId)
  )];

  if (booksToLoad.length) {
    listEl.innerHTML = `
      <div class="surface-card col-span-full rounded-2xl p-8 text-center text-xs" style="color: var(--text-muted);">
        저장한 구절 본문을 불러오는 중...
      </div>
    `;
    await Promise.all(booksToLoad.map(bid => ensureBookLoaded(bid).catch(() => null)));
    if (seq !== notesRenderSeq) return;
  }

  const q = notesQuery.trim().toLowerCase();
  let items = parsedEntries.map(({ verseId, ref }) => {
    const verse = lookupVerseFromCache(ref);
    const enText = verse ? getVerseEnText(verse) : '';
    const koText = verse ? getVerseKoText(verse) : '';
    const noteText = String(noteMap[verseId] || '').trim();
    const isBookmarked = !!bmMap[verseId];
    return { verseId, ref, isBookmarked, noteText, enText, koText };
  });

  items.sort((a, b) =>
    (a.ref.bookOrder - b.ref.bookOrder) ||
    (a.ref.chapter - b.ref.chapter) ||
    (a.ref.verseNum - b.ref.verseNum)
  );

  if (notesFilter === 'memo') items = items.filter(x => !!x.noteText);
  else if (notesFilter === 'bookmark') items = items.filter(x => x.isBookmarked);

  if (q) {
    items = items.filter(x =>
      x.ref.label.toLowerCase().includes(q) ||
      x.ref.bookEn.toLowerCase().includes(q) ||
      x.enText.toLowerCase().includes(q) ||
      x.koText.toLowerCase().includes(q) ||
      x.noteText.toLowerCase().includes(q)
    );
  }

  if (!items.length) {
    listEl.innerHTML = `
      <div class="surface-card col-span-full rounded-2xl p-8 text-center">
        <p class="text-sm font-semibold">조건에 맞는 기록이 없습니다</p>
        <p class="mt-1 text-xs" style="color: var(--text-muted);">다른 필터를 선택하거나 검색어를 지워보세요.</p>
      </div>
    `;
    refreshIcons();
    return;
  }

  listEl.innerHTML = items.map(item => {
    const isEditing = notesEditingVerseId === item.verseId;
    return `
      <article class="surface-card flex flex-col justify-between gap-2.5 rounded-2xl p-4" data-note-card="${escapeHtml(item.verseId)}">
        <div class="space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <button type="button" data-action="jump-to-verse" data-verse-id="${escapeHtml(item.verseId)}"
              class="flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold transition-colors"
              style="background-color: var(--accent-soft); color: var(--accent);">
              ${item.isBookmarked ? `<i data-lucide="bookmark" class="h-3 w-3 shrink-0"></i>` : `<i data-lucide="notebook-pen" class="h-3 w-3 shrink-0"></i>`}
              <span class="truncate">${escapeHtml(item.ref.label)}</span>
            </button>
            <div class="flex shrink-0 items-center gap-1">
              ${item.enText ? `
                <button type="button" data-action="speak-note-verse" data-verse-id="${escapeHtml(item.verseId)}" title="영어 발음 듣기" aria-label="영어 발음 듣기"
                  class="flex h-7 w-7 items-center justify-center rounded-lg"
                  style="background-color: var(--bg-subtle); color: var(--accent);">
                  <i data-lucide="volume-2" class="h-3.5 w-3.5"></i>
                </button>
              ` : ''}
              <button type="button" data-action="toggle-note-bookmark" data-verse-id="${escapeHtml(item.verseId)}" title="${item.isBookmarked ? '북마크 해제' : '북마크 추가'}"
                class="flex h-7 w-7 items-center justify-center rounded-lg"
                style="background-color: ${item.isBookmarked ? 'var(--vocab-bg)' : 'var(--bg-subtle)'}; color: ${item.isBookmarked ? 'var(--vocab-text)' : 'var(--text-soft)'};">
                <i data-lucide="bookmark" class="h-3.5 w-3.5"></i>
              </button>
              <button type="button" data-action="jump-to-verse" data-verse-id="${escapeHtml(item.verseId)}"
                class="btn-subtle flex h-7 items-center gap-0.5 rounded-lg px-2 text-[11px] font-semibold">
                <span>본문</span>
                <i data-lucide="arrow-up-right" class="h-3 w-3"></i>
              </button>
            </div>
          </div>

          <div class="space-y-1">
            ${item.enText ? `<p class="font-en text-[13.5px] leading-[1.65]" style="color: var(--text);">${escapeHtml(item.enText)}</p>` : ''}
            ${item.koText ? `<p class="font-ko-serif text-[12.5px] leading-[1.65]" style="color: var(--text-muted);">${escapeHtml(item.koText)}</p>` : ''}
          </div>
        </div>

        ${isEditing ? `
          <div class="space-y-2 rounded-xl p-2.5" style="background-color: var(--bg-subtle);">
            <textarea rows="3" data-note-edit-input="${escapeHtml(item.verseId)}"
              placeholder="묵상 내용이나 문법 메모를 입력하세요..."
              class="w-full rounded-lg border p-2 text-xs leading-relaxed outline-none"
              style="background-color: var(--bg-elevated); border-color: var(--border); color: var(--text);">${escapeHtml(state.notes[item.verseId] || '')}</textarea>
            <div class="flex justify-end gap-1.5">
              <button type="button" data-action="cancel-note-edit" class="btn-subtle rounded-lg px-2.5 py-1 text-[11px] font-semibold">취소</button>
              <button type="button" data-action="save-note-edit" data-verse-id="${escapeHtml(item.verseId)}" class="btn-primary rounded-lg px-3 py-1 text-[11px] font-semibold">저장</button>
            </div>
          </div>
        ` : (item.noteText ? `
          <div class="rounded-xl border-l-2 px-3 py-2.5" style="border-color: var(--accent); background-color: var(--bg-subtle);">
            <p class="whitespace-pre-wrap text-xs leading-relaxed" style="color: var(--text);">${escapeHtml(item.noteText)}</p>
            <div class="mt-2 flex items-center justify-end gap-2 text-[11px]">
              <button type="button" data-action="edit-note" data-verse-id="${escapeHtml(item.verseId)}" class="font-semibold" style="color: var(--text-muted);">수정</button>
              <button type="button" data-action="delete-note" data-verse-id="${escapeHtml(item.verseId)}" class="font-semibold" style="color: var(--warn-text);">메모 삭제</button>
            </div>
          </div>
        ` : `
          <div class="flex justify-end">
            <button type="button" data-action="edit-note" data-verse-id="${escapeHtml(item.verseId)}"
              class="text-[11px] font-semibold" style="color: var(--text-soft);">+ 묵상 메모 추가</button>
          </div>
        `)}
      </article>
    `;
  }).join('');

  refreshIcons();
}

// =========================================================================
// FULL-BIBLE KEYWORD SEARCH (66권 한영 본문 검색 · 0 KB 초기 로딩)
// =========================================================================
function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightSearchText(text, terms) {
  const safe = escapeHtml(text);
  if (!terms || !terms.length) return safe;
  const pattern = terms.map(t => escapeRegex(escapeHtml(t))).filter(Boolean).join('|');
  if (!pattern) return safe;
  return safe.replace(new RegExp(`(${pattern})`, 'gi'), '<mark class="search-mark">$1</mark>');
}

function getBooksForSearchScope(scope) {
  const all = (booksCatalog.books || []).filter(b => b.available);
  if (scope === 'OT') return all.filter(b => b.testament === 'OT');
  if (scope === 'NT') return all.filter(b => b.testament === 'NT');
  if (scope === 'current') {
    const cur = all.find(b => b.id === state.activeBookId);
    return cur ? [cur] : all.slice(0, 1);
  }
  return all;
}

async function ensureBooksLoadedBatch(bookList, onProgress) {
  const missing = bookList.filter(b => !loadedBooksCache[b.id]);
  const total = bookList.length;
  let loaded = total - missing.length;
  if (onProgress) onProgress(loaded, total);
  if (!missing.length) return;

  const BATCH_SIZE = 10;
  for (let i = 0; i < missing.length; i += BATCH_SIZE) {
    const slice = missing.slice(i, i + BATCH_SIZE);
    await Promise.all(slice.map(async (b) => {
      try {
        await ensureBookLoaded(b.id);
      } catch (e) {}
      loaded++;
      if (onProgress) onProgress(loaded, total);
    }));
  }
}

function syncSearchScopeButtons() {
  document.querySelectorAll('.search-scope-btn').forEach(btn => {
    const active = btn.dataset.searchScope === searchScope;
    btn.style.borderColor = active ? 'var(--accent)' : 'var(--border)';
    btn.style.backgroundColor = active ? 'var(--accent)' : 'var(--bg-elevated)';
    btn.style.color = active ? 'var(--accent-text)' : 'var(--text)';
  });
  const langEl = document.getElementById('search-lang-select');
  if (langEl) langEl.value = searchLang;
}

function renderSearchEmptyPrompt() {
  const statusEl = document.getElementById('search-status-line');
  const listEl = document.getElementById('search-results-list');
  if (statusEl) statusEl.textContent = '여러 단어를 띄어 쓰면 모두 포함된 절을 찾습니다 (예: 사랑 은혜, light darkness)';
  if (!listEl) return;
  const samples = ['사랑', '목자', '평안', '소망', 'shepherd', 'beginning', 'grace'];
  listEl.innerHTML = `
    <div class="rounded-2xl border p-5 text-center" style="border-color: var(--border); background-color: var(--bg-subtle);">
      <p class="text-xs font-semibold" style="color: var(--text);">66권 전체(31,000여 절)에서 한글·영어 본문을 바로 검색합니다</p>
      <p class="mt-1 text-[11px]" style="color: var(--text-muted);">처음 전체 검색 시 성경 데이터를 자동으로 불러와 기기에 저장하므로 다음부터는 오프라인에서도 즉시 검색됩니다.</p>
      <div class="mt-3 flex flex-wrap items-center justify-center gap-1.5">
        ${samples.map(w => `
          <button type="button" data-search-sample="${escapeHtml(w)}"
            class="btn-subtle rounded-full px-3 py-1 text-xs font-semibold">${escapeHtml(w)}</button>
        `).join('')}
      </div>
    </div>
  `;
}

function renderSearchResultsList() {
  const listEl = document.getElementById('search-results-list');
  if (!listEl) return;
  if (!searchResultsCache.length) {
    listEl.innerHTML = `
      <div class="rounded-2xl border p-8 text-center" style="border-color: var(--border); background-color: var(--bg-subtle);">
        <p class="text-sm font-semibold">일치하는 성경 구절이 없습니다</p>
        <p class="mt-1 text-xs" style="color: var(--text-muted);">다른 단어로 검색하거나 범위·언어 필터를 확인해 보세요.</p>
      </div>
    `;
    return;
  }

  const visible = searchResultsCache.slice(0, searchVisibleLimit);
  const remain = searchResultsCache.length - visible.length;
  listEl.innerHTML = visible.map(item => `
    <button type="button" data-search-jump="${escapeHtml(item.verseId)}"
      class="block w-full rounded-2xl border p-3.5 text-left transition-colors hover:border-[var(--accent)]"
      style="border-color: var(--border); background-color: var(--bg-elevated);">
      <div class="flex items-center justify-between gap-2">
        <span class="rounded-full px-2.5 py-0.5 text-[11px] font-bold"
          style="background-color: var(--accent-soft); color: var(--accent);">${escapeHtml(item.label)}</span>
        <span class="flex items-center gap-0.5 text-[11px] font-semibold" style="color: var(--text-soft);">
          <span>본문 이동</span>
          <i data-lucide="arrow-up-right" class="h-3 w-3"></i>
        </span>
      </div>
      ${searchLang !== 'ko' ? `<p class="font-en mt-2 text-[13px] leading-[1.6]" style="color: var(--text);">${highlightSearchText(item.enText, searchLastTerms)}</p>` : ''}
      ${searchLang !== 'en' ? `<p class="font-ko-serif mt-1 text-[12.5px] leading-[1.6]" style="color: var(--text-muted);">${highlightSearchText(item.koText, searchLastTerms)}</p>` : ''}
    </button>
  `).join('') + (remain > 0 ? `
    <button type="button" data-action="search-load-more"
      class="btn-subtle w-full rounded-xl py-2.5 text-xs font-semibold">
      더 보기 (${remain.toLocaleString()}절 남음)
    </button>
  ` : '');
  refreshIcons();
}

async function runBibleSearch() {
  const input = document.getElementById('bible-search-input');
  const raw = (input ? input.value : '').trim();
  if (!raw) {
    searchResultsCache = [];
    renderSearchEmptyPrompt();
    return;
  }

  const terms = raw.split(/\s+/).map(t => t.toLowerCase()).filter(Boolean);
  // Guard against single-letter English queries matching almost every verse
  if (terms.length === 1 && /^[a-z0-9]$/.test(terms[0])) {
    const statusEl = document.getElementById('search-status-line');
    if (statusEl) statusEl.textContent = '영어 검색은 2글자 이상 입력해 주세요.';
    return;
  }

  const seq = ++searchRunSeq;
  searchInProgress = true;
  searchVisibleLimit = 50;
  searchLastTerms = terms;

  const targetBooks = getBooksForSearchScope(searchScope);
  const progressWrap = document.getElementById('search-progress-wrap');
  const progressBar = document.getElementById('search-progress-bar');
  const progressText = document.getElementById('search-progress-text');
  const statusEl = document.getElementById('search-status-line');

  const missingCount = targetBooks.filter(b => !loadedBooksCache[b.id]).length;
  if (missingCount > 0 && progressWrap) {
    progressWrap.classList.remove('hidden');
    if (statusEl) statusEl.textContent = '성경 본문을 불러온 뒤 검색합니다...';
  }

  const t0 = performance.now();
  await ensureBooksLoadedBatch(targetBooks, (done, total) => {
    if (seq !== searchRunSeq) return;
    if (progressBar) progressBar.style.width = `${Math.round((done / Math.max(1, total)) * 100)}%`;
    if (progressText) progressText.textContent = `성경 본문 준비 중... ${done}/${total}권`;
  });

  if (seq !== searchRunSeq) return;
  if (progressWrap) progressWrap.classList.add('hidden');

  const matches = [];
  for (const meta of targetBooks) {
    const book = loadedBooksCache[meta.id];
    if (!book || !Array.isArray(book.chapters)) continue;
    for (const ch of book.chapters) {
      for (const v of (ch.verses || [])) {
        const koText = getVerseKoText(v) || '';
        const enText = getVerseEnText(v) || '';
        const haystack =
          searchLang === 'ko' ? koText.toLowerCase() :
          searchLang === 'en' ? enText.toLowerCase() :
          `${koText} ${enText}`.toLowerCase();

        let allMatched = true;
        for (let i = 0; i < terms.length; i++) {
          if (!haystack.includes(terms[i])) {
            allMatched = false;
            break;
          }
        }
        if (allMatched) {
          matches.push({
            verseId: v.id,
            label: `${meta.koName} ${ch.chapter}:${v.num}`,
            enText,
            koText
          });
        }
      }
    }
  }

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  searchResultsCache = matches;
  searchInProgress = false;

  const scopeLabel = searchScope === 'all' ? '전체 66권' : (searchScope === 'OT' ? '구약' : (searchScope === 'NT' ? '신약' : '현재 책'));
  if (statusEl) {
    statusEl.textContent = `${scopeLabel}에서 "${raw}" 검색 결과: ${matches.length.toLocaleString()}절 (${elapsedSec}초)`;
  }
  renderSearchResultsList();
  updateOfflineStatusUi();
}

function openSearchModal() {
  syncSearchScopeButtons();
  const modal = document.getElementById('search-modal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  const input = document.getElementById('bible-search-input');
  if (!input.value.trim() && !searchResultsCache.length) {
    renderSearchEmptyPrompt();
  }
  refreshIcons();
  requestAnimationFrame(() => input && input.focus());
}

function closeSearchModal() {
  const modal = document.getElementById('search-modal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

// =========================================================================
// PWA OFFLINE APP & FULL 66-BOOK CACHE
// =========================================================================
const SW_DATA_CACHE_NAME = 'bible-selah-data-v1';

async function countCachedBibleBooks() {
  if (!('caches' in window)) return 0;
  try {
    const cache = await caches.open(SW_DATA_CACHE_NAME);
    const keys = await cache.keys();
    const bookPaths = new Set();
    for (const req of keys) {
      const m = req.url.match(/\/data\/bible\/([^/?#]+)\.json/);
      if (m) bookPaths.add(m[1]);
    }
    return bookPaths.size;
  } catch (e) {
    return 0;
  }
}

async function updateOfflineStatusUi() {
  const badge = document.getElementById('offline-status-badge');
  const btn = document.getElementById('btn-offline-download-all');
  const installBtn = document.getElementById('btn-pwa-install');
  if (installBtn) {
    installBtn.classList.toggle('hidden', !deferredPwaPrompt);
    installBtn.classList.toggle('flex', !!deferredPwaPrompt);
  }
  if (!badge) return;
  if (!('caches' in window)) {
    badge.textContent = '미지원';
    return;
  }
  const total = (booksCatalog.books || []).length || 66;
  const cachedCount = await countCachedBibleBooks();
  if (cachedCount >= total) {
    badge.textContent = `${cachedCount}/${total}권 저장 완료 ✓`;
    badge.style.backgroundColor = 'var(--done-bg)';
    badge.style.color = 'var(--done-text)';
    if (btn && !offlineDownloadRunning) {
      btn.innerHTML = `<i data-lucide="check-circle-2" class="h-3.5 w-3.5"></i><span>66권 전체 오프라인 저장 완료 (다시 확인)</span>`;
    }
  } else {
    badge.textContent = `${cachedCount}/${total}권 저장됨`;
    badge.style.backgroundColor = cachedCount > 0 ? 'var(--accent-soft)' : 'var(--bg-subtle)';
    badge.style.color = cachedCount > 0 ? 'var(--accent)' : 'var(--text-soft)';
  }
  refreshIcons();
}

async function downloadAllBooksOffline() {
  if (offlineDownloadRunning) return;
  if (!('caches' in window)) {
    showToast('이 브라우저에서는 오프라인 캐시를 지원하지 않습니다.');
    return;
  }
  const books = (booksCatalog.books || []).filter(b => b.available && b.file);
  if (!books.length) return;

  offlineDownloadRunning = true;
  const wrap = document.getElementById('offline-progress-wrap');
  const bar = document.getElementById('offline-progress-bar');
  const txt = document.getElementById('offline-progress-text');
  const btn = document.getElementById('btn-offline-download-all');
  if (wrap) wrap.classList.remove('hidden');
  if (btn) btn.disabled = true;

  try {
    const cache = await caches.open(SW_DATA_CACHE_NAME);
    const urls = books.map(b => b.file);
    STUDY_BOOK_IDS.forEach(bid => urls.push(`./data/study/books/${bid}.json?v=20261225-10`));
    const total = urls.length;
    let done = 0;
    let failed = 0;

    const BATCH = 8;
    for (let i = 0; i < urls.length; i += BATCH) {
      const slice = urls.slice(i, i + BATCH);
      await Promise.all(slice.map(async (u) => {
        try {
          const existing = await cache.match(u, { ignoreSearch: true });
          if (!existing) {
            const res = await fetch(u);
            if (res && res.ok) await cache.put(u, res.clone());
            else failed++;
          }
        } catch (e) {
          failed++;
        }
        done++;
        if (bar) bar.style.width = `${Math.round((done / total) * 100)}%`;
        if (txt) txt.textContent = `오프라인 저장 중... ${done}/${total}`;
      }));
    }

    if (failed === 0) {
      showToast('66권 전체 오프라인 저장 완료! 인터넷 없이도 읽을 수 있어요.');
    } else {
      showToast(`${total - failed}/${total}개 저장 완료 (${failed}개 실패 · 온라인에서 다시 시도해 주세요)`);
    }
  } catch (err) {
    showToast('오프라인 저장 중 오류가 발생했습니다.');
  } finally {
    offlineDownloadRunning = false;
    if (btn) btn.disabled = false;
    if (wrap) wrap.classList.add('hidden');
    await updateOfflineStatusUi();
  }
}

function initPwaSupport() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaPrompt = e;
    updateOfflineStatusUi();
  });

  window.addEventListener('appinstalled', () => {
    deferredPwaPrompt = null;
    updateOfflineStatusUi();
    showToast('Bible Selah 앱이 홈 화면에 설치되었습니다!');
  });

  window.addEventListener('offline', () => {
    showToast('오프라인 상태입니다 · 저장된 성경을 계속 읽을 수 있어요.');
  });
}

// =========================================================================
// VOCAB, REVIEW, ADD TABS
// =========================================================================
function renderVocabTab() {
  document.getElementById('vocab-count-badge').textContent = `${state.savedVocabIds.length}개 저장됨`;
  document.querySelectorAll('.vocab-filter-btn').forEach(btn => {
    const active = btn.dataset.vocabFilter === vocabFilter;
    btn.style.borderColor = active ? 'var(--accent)' : 'var(--border)';
    btn.style.backgroundColor = active ? 'var(--accent)' : 'var(--bg-elevated)';
    btn.style.color = active ? 'var(--accent-text)' : 'var(--text)';
  });
  const q = vocabQuery.trim().toLowerCase();
  let items = Object.values(getAllVocabMap());
  if (vocabFilter === 'saved') items = items.filter(w => state.savedVocabIds.includes(w.id));
  else if (vocabFilter === 'review') items = items.filter(w => state.mastery[w.id] === 'review');
  if (q) items = items.filter(w => w.word.toLowerCase().includes(q) || w.meaning.toLowerCase().includes(q) || (w.confusing || '').toLowerCase().includes(q) || (w.ref || '').toLowerCase().includes(q));
  const listEl = document.getElementById('vocab-list');
  if (!items.length) {
    listEl.innerHTML = `<div class="surface-card rounded-2xl p-8 text-center"><p class="text-sm font-semibold">표시할 단어가 없습니다</p><p class="mt-1 text-xs" style="color: var(--text-muted);">읽기 탭에서 아무 영어 단어든 눌러 저장해 보세요.</p></div>`;
    return;
  }
  const visibleItems = items.slice(0, vocabVisibleLimit);
  const remainCount = items.length - visibleItems.length;
  listEl.innerHTML = visibleItems.map(w => {
    const isSaved = state.savedVocabIds.includes(w.id);
    const isCustom = !!(state.customVocab && state.customVocab[w.id]);
    const mastery = state.mastery[w.id];
    return `
      <div class="surface-card rounded-2xl p-4">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 cursor-pointer" data-vocab-id="${w.id}">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-en text-lg font-semibold">${escapeHtml(w.word)}</span>
              <button type="button" data-action="speak-word" data-speak-text="${escapeHtml(w.word)}" title="발음 듣기" aria-label="발음 듣기"
                class="flex h-6 w-6 items-center justify-center rounded-full"
                style="background-color: var(--accent-soft); color: var(--accent);">
                <i data-lucide="volume-2" class="h-3.5 w-3.5"></i>
              </button>
              <span class="rounded-full px-2 py-0.5 text-[10px] font-semibold" style="background-color: var(--bg-subtle); color: var(--text-muted);">${escapeHtml(w.ref || '')}</span>
              ${isCustom ? `<span class="rounded-full px-2 py-0.5 text-[10px] font-semibold" style="background-color: var(--accent-soft); color: var(--accent);">내 추가</span>` : ''}
              ${mastery === 'known' ? `<span class="rounded-full px-2 py-0.5 text-[10px] font-semibold" style="background-color: var(--done-bg); color: var(--done-text);">알고 있음</span>` : ''}
              ${mastery === 'review' ? `<span class="rounded-full px-2 py-0.5 text-[10px] font-semibold" style="background-color: var(--warn-bg); color: var(--warn-text);">다시 보기</span>` : ''}
            </div>
            <p class="mt-0.5 text-[11px]" style="color: var(--text-soft);">${escapeHtml(w.pron || '')} · ${escapeHtml(w.pos || '')}</p>
            <p class="mt-1.5 text-sm font-bold">${escapeHtml(w.meaning)}</p>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            ${isCustom ? `
              <button type="button" data-action="delete-custom-vocab" data-vocab-id="${escapeHtml(w.id)}" title="직접 추가 단어 삭제"
                class="flex h-8 w-8 items-center justify-center rounded-xl"
                style="background-color: var(--warn-bg); color: var(--warn-text);">
                <i data-lucide="trash-2" class="h-3.5 w-3.5"></i>
              </button>
            ` : ''}
            <button type="button" data-action="quick-save-vocab" data-vocab-id="${w.id}"
              class="flex h-8 w-8 items-center justify-center rounded-xl border"
              style="border-color: ${isSaved ? 'var(--accent)' : 'var(--border)'}; background-color: ${isSaved ? 'var(--accent-soft)' : 'var(--bg-subtle)'}; color: ${isSaved ? 'var(--accent)' : 'var(--text-soft)'};">
              <i data-lucide="${isSaved ? 'bookmark-check' : 'bookmark-plus'}" class="h-4 w-4"></i>
            </button>
          </div>
        </div>
        <p class="mt-2 rounded-xl px-2.5 py-2 text-xs leading-relaxed" style="background-color: var(--bg-subtle); color: var(--text-muted);">${escapeHtml(w.confusing || '')}</p>
      </div>
    `;
  }).join('') + (remainCount > 0 ? `
    <button type="button" data-action="load-more-vocab"
      class="btn-subtle col-span-full w-full rounded-2xl py-3 text-xs font-semibold">
      더 보기 (${remainCount.toLocaleString()}개 남음)
    </button>
  ` : '');
  refreshIcons();
}

function getReviewPool() {
  const all = Object.values(getAllVocabMap());
  if (reviewSource === 'saved') return all.filter(w => state.savedVocabIds.includes(w.id));
  if (reviewSource === 'review') return all.filter(w => state.mastery[w.id] === 'review');
  return all;
}

function renderReviewTab() {
  const allCount = Object.keys(getAllVocabMap()).length;
  const knownCount = Object.values(state.mastery).filter(v => v === 'known').length;
  document.getElementById('mastery-summary').textContent = `숙지 ${knownCount}/${allCount}`;
  document.querySelectorAll('.review-mode-btn').forEach(btn => {
    const active = btn.dataset.reviewMode === reviewMode;
    btn.classList.toggle('pill-active', active);
    btn.style.backgroundColor = active ? '' : 'transparent';
    btn.style.color = active ? '' : 'var(--text-muted)';
  });
  document.getElementById('flashcard-area').classList.toggle('hidden', reviewMode !== 'flashcard');
  document.getElementById('quiz-area').classList.toggle('hidden', reviewMode !== 'quiz');
  if (reviewMode === 'flashcard') renderFlashcard();
  else { if (!quizState.list.length) initQuiz(); renderQuiz(); }
  refreshIcons();
}

function renderFlashcard() {
  const pool = getReviewPool();
  const area = document.getElementById('flashcard-area');
  if (!pool.length) {
    area.innerHTML = `<div class="surface-card rounded-2xl p-8 text-center"><p class="text-sm font-semibold">복습할 단어가 없습니다</p></div>`;
    return;
  }
  if (flashcardIndex >= pool.length) flashcardIndex = 0;
  const card = pool[flashcardIndex];
  area.innerHTML = `
    <div class="flex items-center justify-between px-1 text-xs" style="color: var(--text-muted);">
      <span class="font-semibold tabular-nums">${flashcardIndex + 1} / ${pool.length}</span>
      <span>카드를 눌러 뜻 확인하기</span>
    </div>
    <div class="perspective">
      <div id="fc-inner" class="flip-inner cursor-pointer ${flashcardFlipped ? 'is-flipped' : ''}">
        <div class="flip-face surface-card flex flex-col items-center justify-center rounded-3xl p-6 text-center">
          <span class="rounded-full px-2.5 py-0.5 text-[11px] font-semibold" style="background-color: var(--accent-soft); color: var(--accent);">${escapeHtml(card.ref || '')}</span>
          <div class="mt-5 flex items-center justify-center gap-2">
            <h3 class="font-en text-3xl font-semibold">${escapeHtml(card.word)}</h3>
            <button type="button" id="btn-fc-speak" title="발음 듣기" aria-label="발음 듣기"
              class="flex h-8 w-8 items-center justify-center rounded-full"
              style="background-color: var(--accent-soft); color: var(--accent);">
              <i data-lucide="volume-2" class="h-4 w-4"></i>
            </button>
          </div>
          <p class="mt-2 text-xs" style="color: var(--text-soft);">${escapeHtml(card.pron || '')} · ${escapeHtml(card.pos || '')}</p>
        </div>
        <div class="flip-face flip-back surface-card flex flex-col justify-center rounded-3xl p-6">
          <p class="text-[11px] font-semibold" style="color: var(--text-soft);">뜻</p>
          <p class="mt-1 text-xl font-bold">${escapeHtml(card.meaning)}</p>
          <p class="mt-3 rounded-xl p-3 text-xs leading-relaxed" style="background-color: var(--warn-bg); color: var(--warn-text);">${escapeHtml(card.confusing || '')}</p>
        </div>
      </div>
    </div>
    <div class="grid grid-cols-2 gap-2.5">
      <button type="button" id="btn-fc-review" class="flex items-center justify-center gap-1.5 rounded-2xl py-3 text-sm font-semibold" style="background-color: var(--warn-bg); color: var(--warn-text);">다시 보기</button>
      <button type="button" id="btn-fc-known" class="flex items-center justify-center gap-1.5 rounded-2xl py-3 text-sm font-semibold" style="background-color: var(--done-bg); color: var(--done-text);">알고 있음</button>
    </div>
    <div class="flex items-center justify-between">
      <button type="button" id="btn-fc-prev" class="btn-subtle rounded-xl px-4 py-2 text-xs font-semibold">이전</button>
      <button type="button" id="btn-fc-next" class="btn-subtle rounded-xl px-4 py-2 text-xs font-semibold">다음</button>
    </div>
  `;
  document.getElementById('btn-fc-speak')?.addEventListener('click', (e) => {
    e.stopPropagation();
    speakEnglishText(card.word, { rate: Math.min(getTtsRate(), 0.95) });
  });
  document.getElementById('fc-inner').addEventListener('click', () => { flashcardFlipped = !flashcardFlipped; document.getElementById('fc-inner').classList.toggle('is-flipped', flashcardFlipped); });
  document.getElementById('btn-fc-prev').addEventListener('click', () => { flashcardIndex = (flashcardIndex - 1 + pool.length) % pool.length; flashcardFlipped = false; renderFlashcard(); });
  document.getElementById('btn-fc-next').addEventListener('click', () => { flashcardIndex = (flashcardIndex + 1) % pool.length; flashcardFlipped = false; renderFlashcard(); });
  document.getElementById('btn-fc-known').addEventListener('click', () => { state.mastery[card.id] = 'known'; saveState(); flashcardIndex = (flashcardIndex + 1) % pool.length; flashcardFlipped = false; renderReviewTab(); });
  document.getElementById('btn-fc-review').addEventListener('click', () => { state.mastery[card.id] = 'review'; saveState(); flashcardIndex = (flashcardIndex + 1) % pool.length; flashcardFlipped = false; renderReviewTab(); });
}

function shuffle(arr) {
  const c = [...arr];
  for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; }
  return c;
}

function initQuiz() {
  const pool = getReviewPool();
  const base = pool.length >= 4 ? pool : Object.values(getAllVocabMap());
  quizState = { list: shuffle(base).slice(0, Math.min(8, base.length)).map(item => ({ ...item, _options: null })), index: 0, score: 0, answered: false, selected: null, finished: false };
}

function renderQuiz() {
  const area = document.getElementById('quiz-area');
  const allWords = Object.values(getAllVocabMap());
  if (!allWords.length) return;
  if (quizState.finished) {
    area.innerHTML = `<div class="surface-card rounded-3xl p-7 text-center"><h3 class="text-lg font-bold">퀴즈 완료!</h3><p class="mt-1 text-2xl font-bold tabular-nums" style="color: var(--accent);">${quizState.score} / ${quizState.list.length}</p><button id="btn-quiz-restart" type="button" class="btn-primary mt-5 rounded-xl px-5 py-2.5 text-sm font-semibold">새 퀴즈</button></div>`;
    document.getElementById('btn-quiz-restart').addEventListener('click', () => { initQuiz(); renderQuiz(); });
    return;
  }
  const current = quizState.list[quizState.index];
  if (!current._options) current._options = shuffle([current, ...shuffle(allWords.filter(w => w.id !== current.id)).slice(0, 3)]);
  area.innerHTML = `
    <div class="surface-card space-y-4 rounded-3xl p-5">
      <div class="flex items-center justify-between text-xs" style="color: var(--text-muted);">
        <span>문항 ${quizState.index + 1} / ${quizState.list.length}</span>
        <span style="color: var(--accent);">점수 ${quizState.score}</span>
      </div>
      <div class="rounded-2xl p-4 text-center" style="background-color: var(--bg-subtle);">
        <h3 class="font-en text-2xl font-semibold">${escapeHtml(current.word)}</h3>
        <p class="mt-1 text-xs" style="color: var(--text-muted);">${escapeHtml(current.pron || '')}</p>
      </div>
      <div class="space-y-2">
        ${current._options.map(opt => {
          let st = 'border-color: var(--border); background-color: var(--bg-elevated); color: var(--text);';
          if (quizState.answered) {
            if (opt.id === current.id) st = 'border-color: var(--done-text); background-color: var(--done-bg); color: var(--done-text);';
            else if (opt.id === quizState.selected) st = 'border-color: var(--warn-text); background-color: var(--warn-bg); color: var(--warn-text);';
          }
          return `<button type="button" data-quiz-opt="${opt.id}" ${quizState.answered ? 'disabled' : ''} class="w-full rounded-xl border px-4 py-3 text-left text-sm font-medium" style="${st}">${escapeHtml(opt.meaning)}</button>`;
        }).join('')}
      </div>
      ${quizState.answered ? `<button id="btn-quiz-next" type="button" class="btn-primary w-full rounded-xl py-2.5 text-sm font-semibold">${quizState.index + 1 >= quizState.list.length ? '결과 보기' : '다음 문제'}</button>` : ''}
    </div>
  `;
  area.querySelectorAll('[data-quiz-opt]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (quizState.answered) return;
      quizState.answered = true;
      quizState.selected = btn.dataset.quizOpt;
      if (btn.dataset.quizOpt === current.id) { quizState.score++; state.mastery[current.id] = 'known'; }
      else state.mastery[current.id] = 'review';
      saveState(); renderQuiz();
    });
  });
  const nb = document.getElementById('btn-quiz-next');
  if (nb) nb.addEventListener('click', () => {
    if (quizState.index + 1 >= quizState.list.length) quizState.finished = true;
    else { quizState.index++; quizState.answered = false; quizState.selected = null; }
    renderQuiz();
  });
}

function renderAddTab() {
  const listEl = document.getElementById('custom-list');
  document.getElementById('custom-count').textContent = `${state.customPassages.length}개`;
  if (!state.customPassages.length) {
    listEl.innerHTML = `<div class="surface-card rounded-2xl p-6 text-center text-xs" style="color: var(--text-muted);">아직 추가한 커스텀 구절이 없습니다.</div>`;
    return;
  }
  listEl.innerHTML = state.customPassages.map(p => {
    const v = p.verses[0] || {};
    return `
      <div class="surface-card flex items-start justify-between gap-2 rounded-2xl p-4">
        <div class="min-w-0">
          <h4 class="font-ko-serif text-sm font-bold">${escapeHtml(p.title)}</h4>
          <p class="font-en mt-1 line-clamp-2 text-xs" style="color: var(--text-muted);">${escapeHtml(v.en || '')}</p>
        </div>
        <div class="flex shrink-0 gap-1">
          <button type="button" data-open-custom="${escapeHtml(p.id)}" class="btn-subtle rounded-lg px-2.5 py-1.5 text-[11px] font-semibold">읽기</button>
          <button type="button" data-delete-custom="${escapeHtml(p.id)}" class="flex h-7 w-7 items-center justify-center rounded-lg" style="background-color: var(--warn-bg); color: var(--warn-text);"><i data-lucide="trash-2" class="h-3.5 w-3.5"></i></button>
        </div>
      </div>
    `;
  }).join('');
  refreshIcons();
}

// =========================================================================
// DUAL KOREAN & ENGLISH BYOT TRANSLATION MANAGER (IndexedDB)
// =========================================================================
function setActiveBadge(btn, badge, isActive) {
  if (!btn || !badge) return;
  btn.style.borderColor = isActive ? 'var(--accent)' : 'var(--border)';
  btn.style.backgroundColor = isActive ? 'var(--accent-soft)' : 'var(--bg-elevated)';
  badge.textContent = isActive ? '사용 중' : '선택';
  badge.style.backgroundColor = isActive ? 'var(--done-bg)' : 'var(--bg-subtle)';
  badge.style.color = isActive ? 'var(--done-text)' : 'var(--text-muted)';
}

function renderLocalTranslationsUI() {
  const koId = state.activeKoTranslationId || 'krv';
  const enId = state.activeEnTranslationId || 'web';
  const metas = state.localTranslationsMeta || [];

  setActiveBadge(document.getElementById('btn-trans-krv'), document.getElementById('badge-trans-krv'), koId === 'krv');
  setActiveBadge(document.getElementById('btn-trans-web'), document.getElementById('badge-trans-web'), enId === 'web');

  // Dedicated 새번역 slot
  const rnksvMeta = metas.find(m => m.id === 'slot-rnksv');
  document.getElementById('badge-slot-rnksv').textContent = rnksvMeta ? (koId === 'slot-rnksv' ? '사용 중' : `${rnksvMeta.count}절 연동됨`) : '미연동';
  document.getElementById('btn-use-slot-rnksv').classList.toggle('hidden', !rnksvMeta);
  document.getElementById('btn-del-slot-rnksv').classList.toggle('hidden', !rnksvMeta);

  // Dedicated ESV slot
  const esvMeta = metas.find(m => m.id === 'slot-esv');
  document.getElementById('badge-slot-esv').textContent = esvMeta ? (enId === 'slot-esv' ? '사용 중' : `${esvMeta.count}절 연동됨`) : '미연동';
  document.getElementById('btn-use-slot-esv').classList.toggle('hidden', !esvMeta);
  document.getElementById('btn-del-slot-esv').classList.toggle('hidden', !esvMeta);

  // Other custom local translations
  const others = metas.filter(m => m.id !== 'slot-rnksv' && m.id !== 'slot-esv');
  document.getElementById('local-translations-list').innerHTML = others.map(tr => {
    const isActive = (tr.lang === 'en' ? enId : koId) === tr.id;
    return `
      <div class="flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs"
        style="border-color: ${isActive ? 'var(--accent)' : 'var(--border)'}; background-color: ${isActive ? 'var(--accent-soft)' : 'var(--bg-elevated)'};">
        <button type="button" data-select-trans="${escapeHtml(tr.id)}" data-trans-lang="${tr.lang}" class="min-w-0 flex-1 text-left">
          <div class="truncate font-bold">${escapeHtml(tr.name)} <span class="font-normal opacity-75">(${tr.lang === 'en' ? '영어' : '한글'} · 로컬)</span></div>
          <div class="text-[10px]" style="color: var(--text-muted);">${tr.count}절 · IndexedDB</div>
        </button>
        <button type="button" data-delete-trans="${escapeHtml(tr.id)}" class="flex h-6 w-6 items-center justify-center rounded-lg" style="background-color: var(--warn-bg); color: var(--warn-text);"><i data-lucide="trash-2" class="h-3 w-3"></i></button>
      </div>
    `;
  }).join('');
  refreshIcons();
}

function importByotFile(file, fixedSlot = null) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result));
      const versesObj = (parsed.verses && typeof parsed.verses === 'object') ? parsed.verses : parsed;
      if (!versesObj || typeof versesObj !== 'object' || Object.keys(versesObj).length === 0) throw new Error('empty');
      const id = fixedSlot ? fixedSlot.id : `local-${Date.now()}`;
      const lang = fixedSlot ? fixedSlot.lang : (parsed.lang === 'en' ? 'en' : 'ko');
      const name = fixedSlot ? fixedSlot.name : String(parsed.name || file.name.replace(/\.json$/i, '') || '로컬 번역본').trim();
      const count = Object.keys(versesObj).length;
      await idbPutTranslation({ id, name, lang, verses: versesObj, addedAt: new Date().toISOString() });
      state.localTranslationsMeta = (state.localTranslationsMeta || []).filter(m => m.id !== id);
      state.localTranslationsMeta.push({ id, name, lang, count, addedAt: new Date().toISOString() });
      if (lang === 'en') state.activeEnTranslationId = id;
      else state.activeKoTranslationId = id;
      saveState();
      renderLocalTranslationsUI();
      renderReadingTab();
      showToast(`"${name}" (${count}절)을 이 기기에 저장했습니다.`);
    } catch (err) {
      showToast('올바른 번역본 JSON 형식이 아닙니다.');
    }
  };
  reader.readAsText(file);
}

// =========================================================================
// CROSS-DEVICE CLOUD SYNC (GitHub Private Gist · Zero Server · Smart Merge)
// =========================================================================
let syncInFlight = false;
let syncPushTimer = null;
let syncLastError = '';
let qrLibPromise = null;

function getSyncConfig() {
  try {
    const raw = localStorage.getItem(SYNC_CFG_KEY);
    if (!raw) return null;
    const cfg = JSON.parse(raw);
    if (!cfg || !cfg.token || !cfg.gistId) return null;
    return cfg;
  } catch (e) {
    return null;
  }
}

function saveSyncConfig(cfg) {
  try {
    if (!cfg) localStorage.removeItem(SYNC_CFG_KEY);
    else localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(cfg));
  } catch (e) {}
}

function getSyncablePayloadFrom(src) {
  const copy = structuredClone(src || state);
  // Keep device-local BYOT copyright translations strictly on-device
  delete copy.localTranslationsMeta;
  delete copy.activeKoTranslationId;
  delete copy.activeEnTranslationId;
  return copy;
}

function getSyncablePayload() {
  return getSyncablePayloadFrom(state);
}

function stableStringify(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableStringify).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(val[k])).join(',') + '}';
}

async function applyMergedRemoteState(remoteData) {
  if (!remoteData) return false;
  const merged = mergeSyncedState(state, remoteData);
  const changedLocally = stableStringify(getSyncablePayloadFrom(state)) !== stableStringify(getSyncablePayloadFrom(merged));
  if (!changedLocally) return false;

  const prevTab = state.activeTab;
  const prevBook = state.activeBookId;
  const prevChapter = state.activeChapterNum;
  const savedScrollY = window.scrollY;

  state = merged;
  buildVocabIndex();
  saveState({ skipTimestamp: true, skipSync: true });
  if (!isCustomActive()) {
    await ensureBookLoaded(state.activeBookId);
  }
  applyThemeAndTypography();

  const locationChanged = (prevTab !== state.activeTab) || (prevBook !== state.activeBookId) || (prevChapter !== state.activeChapterNum);
  switchTab(state.activeTab || 'read', { isInit: true, skipScrollTop: !locationChanged });
  if (!locationChanged) {
    requestAnimationFrame(() => window.scrollTo({ top: savedScrollY, behavior: 'auto' }));
  }
  return true;
}

function mergeSyncedState(local, remote) {
  if (!remote || typeof remote !== 'object') return local;
  const localTs = Number(local.updatedAt) || 0;
  const remoteTs = Number(remote.updatedAt) || 0;
  const remoteWins = remoteTs >= localTs;
  const primary = remoteWins ? remote : local;
  const secondary = remoteWins ? local : remote;

  const merged = {
    ...structuredClone(defaultState),
    ...primary,
    // Always preserve this device's local IndexedDB BYOT translation bindings
    localTranslationsMeta: local.localTranslationsMeta || [],
    activeKoTranslationId: local.activeKoTranslationId || 'krv',
    activeEnTranslationId: local.activeEnTranslationId || 'web',
    updatedAt: Math.max(localTs, remoteTs)
  };

  // Union-merge additive collections so notes, custom passages, and past rounds are never lost
  const histById = new Map();
  for (const h of [...(secondary.readingHistory || []), ...(primary.readingHistory || [])]) {
    if (h && h.id) histById.set(h.id, h);
  }
  merged.readingHistory = [...histById.values()];

  const customById = new Map();
  for (const p of [...(secondary.customPassages || []), ...(primary.customPassages || [])]) {
    if (p && p.id) customById.set(p.id, p);
  }
  merged.customPassages = [...customById.values()];

  merged.customVocab = { ...(secondary.customVocab || {}), ...(primary.customVocab || {}) };

  const mergedNotes = { ...(secondary.notes || {}) };
  for (const [k, v] of Object.entries(primary.notes || {})) {
    if (v || !(k in mergedNotes)) mergedNotes[k] = v;
  }
  merged.notes = mergedNotes;

  return merged;
}

function formatSyncTime(ts) {
  if (!ts) return '동기화 대기 중';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return '방금 동기화됨';
  if (diffSec < 60) return `${diffSec}초 전 동기화됨`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전 동기화됨`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 동기화`;
}

// =========================================================================
// FIREBASE GOOGLE LOGIN & FIRESTORE CLOUD SYNC (Multi-User Ready)
// =========================================================================
const FIREBASE_SDK_VER = '10.14.1';
const FIRESTORE_RULES_SNIPPET = `rules_version = '2';

service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /users/{userId}/sync/main {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
  }
}`;

let fbSdkPromise = null;
let fbState = {
  app: null,
  auth: null,
  db: null,
  fns: null,
  user: null,
  inFlight: false,
  lastSyncedAt: 0,
  lastError: ''
};

function getLocalFirebaseOverride() {
  try {
    const raw = localStorage.getItem(FIREBASE_OVERRIDE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && parsed.apiKey && parsed.projectId) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function getFirebaseConfig() {
  const fileCfg = window.BIBLE_SELAH_FIREBASE_CONFIG;
  if (fileCfg && String(fileCfg.apiKey || '').trim() && String(fileCfg.projectId || '').trim()) {
    return fileCfg;
  }
  return getLocalFirebaseOverride();
}

function parseFirebaseConfigSnippet(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return null;
  // 1. Try direct JSON first
  try {
    const j = JSON.parse(txt);
    if (j && j.apiKey && j.projectId) return j;
  } catch (e) {}

  // 2. Safely extract keys from Firebase Console JS snippet (no eval)
  const keys = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId'];
  const out = {};
  for (const k of keys) {
    const m = txt.match(new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`));
    if (m && m[1]) out[k] = m[1].trim();
  }
  return (out.apiKey && out.projectId) ? out : null;
}

async function ensureFirebaseSdk() {
  const cfg = getFirebaseConfig();
  if (!cfg) return null;
  if (fbState.auth && fbState.db) return fbState;
  if (fbSdkPromise) return fbSdkPromise;

  fbSdkPromise = (async () => {
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VER}`;
    const [appMod, authMod, fsMod] = await Promise.all([
      import(`${base}/firebase-app.js`),
      import(`${base}/firebase-auth.js`),
      import(`${base}/firebase-firestore.js`)
    ]);

    const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(cfg);
    const auth = authMod.getAuth(app);
    const db = fsMod.getFirestore(app);
    fbState.app = app;
    fbState.auth = auth;
    fbState.db = db;
    fbState.fns = {
      GoogleAuthProvider: authMod.GoogleAuthProvider,
      signInWithPopup: authMod.signInWithPopup,
      signInWithRedirect: authMod.signInWithRedirect,
      getRedirectResult: authMod.getRedirectResult,
      onAuthStateChanged: authMod.onAuthStateChanged,
      signOut: authMod.signOut,
      doc: fsMod.doc,
      getDoc: fsMod.getDoc,
      setDoc: fsMod.setDoc
    };

    // Handle redirect login completion (mobile browsers)
    authMod.getRedirectResult(auth).catch((err) => {
      if (err && err.code) {
        fbState.lastError = mapFirebaseAuthError(err.code);
        renderSyncUi();
      }
    });

    authMod.onAuthStateChanged(auth, async (user) => {
      const prevUid = fbState.user ? fbState.user.uid : null;
      fbState.user = user || null;
      fbState.lastError = '';
      renderSyncUi();
      if (user && user.uid !== prevUid) {
        await syncWithFirestore({ silent: true });
      }
    });

    return fbState;
  })().catch((err) => {
    fbSdkPromise = null;
    fbState.lastError = 'Firebase 초기화 실패 (설정값 확인 필요)';
    renderSyncUi();
    throw err;
  });

  return fbSdkPromise;
}

function initFirebaseAuthIfConfigured() {
  if (getFirebaseConfig()) {
    ensureFirebaseSdk().catch(() => {});
  }
}

function mapFirebaseAuthError(code) {
  if (code === 'auth/unauthorized-domain') return 'Firebase 승인된 도메인에 현재 주소를 추가해 주세요.';
  if (code === 'auth/operation-not-allowed') return 'Firebase 콘솔에서 Google 로그인을 활성화해 주세요.';
  if (code === 'auth/invalid-api-key') return 'Firebase API 키가 올바르지 않습니다.';
  if (code === 'auth/network-request-failed') return '네트워크 연결을 확인해 주세요.';
  return `로그인 오류 (${code || 'unknown'})`;
}

async function signInWithGoogle() {
  const cfg = getFirebaseConfig();
  if (!cfg) {
    showToast('먼저 Firebase 프로젝트 설정(firebase-config.js)을 연결해 주세요.');
    return;
  }
  fbState.inFlight = true;
  fbState.lastError = '';
  renderSyncUi();
  try {
    const fb = await ensureFirebaseSdk();
    const provider = new fb.fns.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      const cred = await fb.fns.signInWithPopup(fb.auth, provider);
      fbState.inFlight = false;
      if (cred && cred.user) {
        showToast(`${cred.user.displayName || 'Google'} 계정으로 로그인되었습니다!`);
      }
    } catch (popupErr) {
      if (popupErr && popupErr.code === 'auth/popup-closed-by-user') {
        fbState.inFlight = false;
        renderSyncUi();
        return;
      }
      if (popupErr && (popupErr.code === 'auth/popup-blocked' || popupErr.code === 'auth/cancelled-popup-request')) {
        await fb.fns.signInWithRedirect(fb.auth, provider);
        return;
      }
      throw popupErr;
    }
  } catch (err) {
    fbState.inFlight = false;
    fbState.lastError = mapFirebaseAuthError(err && err.code);
    renderSyncUi();
    showToast(fbState.lastError);
  }
}

async function signOutGoogle() {
  if (!fbState.auth || !fbState.fns) return;
  try {
    await fbState.fns.signOut(fbState.auth);
    fbState.user = null;
    fbState.lastSyncedAt = 0;
    fbState.lastError = '';
    renderSyncUi();
    showToast('Google 로그아웃 완료 (기기 기록은 유지됩니다)');
  } catch (err) {
    showToast('로그아웃 중 오류가 발생했습니다.');
  }
}

async function syncWithFirestore(opts = {}) {
  if (!fbState.user || !fbState.db || !fbState.fns || fbState.inFlight) return;
  fbState.inFlight = true;
  fbState.lastError = '';
  renderSyncUi();

  try {
    const uid = fbState.user.uid;
    const syncRef = fbState.fns.doc(fbState.db, 'users', uid, 'sync', 'main');
    const snap = await fbState.fns.getDoc(syncRef);
    const remoteDoc = snap.exists() ? snap.data() : null;
    const remoteData = (remoteDoc && remoteDoc.data && typeof remoteDoc.data === 'object') ? remoteDoc.data : null;

    const remoteTs = remoteData ? (Number(remoteData.updatedAt) || 0) : 0;

    if (remoteData && !opts.forcePush) {
      await applyMergedRemoteState(remoteData);
    }

    const needPush = opts.forcePush || !remoteData || (Number(state.updatedAt) || 0) > remoteTs;
    if (needPush) {
      const stats = getTongdokStats();
      await fbState.fns.setDoc(syncRef, {
        app: 'bible-selah',
        version: 1,
        syncedAt: new Date().toISOString(),
        data: getSyncablePayload()
      }, { merge: true });

      const profileRef = fbState.fns.doc(fbState.db, 'users', uid);
      await fbState.fns.setDoc(profileRef, {
        displayName: fbState.user.displayName || '',
        email: fbState.user.email || '',
        photoURL: fbState.user.photoURL || '',
        currentRound: getCurrentRound(),
        readChaptersCount: stats.readCh,
        updatedAt: Date.now()
      }, { merge: true });
    }

    fbState.lastSyncedAt = Date.now();
    fbState.inFlight = false;
    renderSyncUi();
    if (!opts.silent) showToast('Google 계정 클라우드 동기화 완료 ✓');
  } catch (err) {
    fbState.inFlight = false;
    const code = err && err.code ? err.code : '';
    fbState.lastError = code === 'permission-denied'
      ? 'Firestore 보안 규칙(firestore.rules)을 확인해 주세요.'
      : (err && err.message ? err.message.slice(0, 80) : '동기화 오류');
    renderSyncUi();
    if (!opts.silent) showToast(fbState.lastError);
  }
}

function renderSyncUi() {
  const cfg = getSyncConfig();
  const fbCfg = getFirebaseConfig();
  const fbUser = fbState.user;
  const anySyncing = syncInFlight || fbState.inFlight;
  const headerBtn = document.getElementById('btn-sync-header');

  // 1. Header Account / Sync Button
  if (headerBtn) {
    if (anySyncing) {
      headerBtn.innerHTML = `<i data-lucide="refresh-cw" class="h-4 w-4 animate-spin"></i>`;
      headerBtn.style.color = 'var(--accent)';
      headerBtn.style.borderColor = 'var(--accent)';
      headerBtn.title = '클라우드 동기화 중...';
    } else if (fbUser && !fbState.lastError) {
      if (fbUser.photoURL) {
        headerBtn.innerHTML = `<img src="${escapeHtml(fbUser.photoURL)}" alt="" class="h-7 w-7 rounded-full object-cover" referrerpolicy="no-referrer" />`;
      } else {
        const ch = (fbUser.displayName || fbUser.email || 'G').trim().charAt(0).toUpperCase();
        headerBtn.innerHTML = `<span class="text-xs font-bold" style="color: var(--done-text);">${escapeHtml(ch)}</span>`;
      }
      headerBtn.style.borderColor = 'var(--done-text)';
      headerBtn.title = `${fbUser.displayName || fbUser.email} (Google 동기화 중)`;
    } else if (fbUser && fbState.lastError) {
      headerBtn.innerHTML = `<i data-lucide="cloud-alert" class="h-4 w-4"></i>`;
      headerBtn.style.color = 'var(--warn-text)';
      headerBtn.style.borderColor = 'var(--warn-text)';
      headerBtn.title = `Google 동기화 오류: ${fbState.lastError}`;
    } else if (cfg && !syncLastError) {
      headerBtn.innerHTML = `<i data-lucide="cloud-check" class="h-4 w-4"></i>`;
      headerBtn.style.color = 'var(--done-text)';
      headerBtn.style.borderColor = 'var(--border)';
      headerBtn.title = `GitHub Gist 동기화 중 (${cfg.username || 'GitHub'})`;
    } else if (cfg && syncLastError) {
      headerBtn.innerHTML = `<i data-lucide="cloud-alert" class="h-4 w-4"></i>`;
      headerBtn.style.color = 'var(--warn-text)';
      headerBtn.style.borderColor = 'var(--warn-text)';
      headerBtn.title = `동기화 오류: ${syncLastError}`;
    } else {
      headerBtn.innerHTML = `<i data-lucide="user-round" class="h-4 w-4"></i>`;
      headerBtn.style.color = 'var(--text-soft)';
      headerBtn.style.borderColor = 'var(--border)';
      headerBtn.title = 'Google 로그인 · 클라우드 동기화';
    }
  }

  // 2. Google Login Panel in Settings
  const gBadge = document.getElementById('google-auth-badge');
  const gOut = document.getElementById('google-signed-out-panel');
  const gIn = document.getElementById('google-signed-in-panel');
  const gNotice = document.getElementById('google-setup-notice');
  const gClearLocal = document.getElementById('btn-clear-local-firebase');
  const gSignInBtn = document.getElementById('btn-google-signin');

  if (gBadge && gOut && gIn) {
    if (fbUser) {
      gOut.classList.add('hidden');
      gIn.classList.remove('hidden');
      gBadge.textContent = fbState.inFlight ? '동기화 중' : (fbState.lastError ? '오류' : '로그인됨');
      gBadge.style.backgroundColor = fbState.lastError ? 'var(--warn-bg)' : 'var(--done-bg)';
      gBadge.style.color = fbState.lastError ? 'var(--warn-text)' : 'var(--done-text)';

      const avatarImg = document.getElementById('google-user-avatar');
      const avatarFallback = document.getElementById('google-user-fallback');
      if (avatarImg && avatarFallback) {
        if (fbUser.photoURL) {
          avatarImg.src = fbUser.photoURL;
          avatarImg.classList.remove('hidden');
          avatarFallback.classList.add('hidden');
        } else {
          avatarImg.classList.add('hidden');
          avatarFallback.classList.remove('hidden');
          avatarFallback.textContent = (fbUser.displayName || fbUser.email || 'G').trim().charAt(0).toUpperCase();
        }
      }
      const nameEl = document.getElementById('google-user-name');
      const emailEl = document.getElementById('google-user-email');
      const timeEl = document.getElementById('google-sync-time');
      if (nameEl) nameEl.textContent = fbUser.displayName || 'Google 사용자';
      if (emailEl) emailEl.textContent = fbUser.email || '';
      if (timeEl) {
        timeEl.textContent = fbState.lastError ? `오류: ${fbState.lastError}` : formatSyncTime(fbState.lastSyncedAt);
        timeEl.style.color = fbState.lastError ? 'var(--warn-text)' : 'var(--done-text)';
      }
    } else {
      gOut.classList.remove('hidden');
      gIn.classList.add('hidden');
      if (fbCfg) {
        gBadge.textContent = fbState.lastError ? '오류' : '로그인 가능';
        gBadge.style.backgroundColor = fbState.lastError ? 'var(--warn-bg)' : 'var(--accent-soft)';
        gBadge.style.color = fbState.lastError ? 'var(--warn-text)' : 'var(--accent)';
        if (gNotice) gNotice.classList.add('hidden');
        if (gSignInBtn) gSignInBtn.style.opacity = '1';
      } else {
        gBadge.textContent = '설정 필요';
        gBadge.style.backgroundColor = 'var(--bg-subtle)';
        gBadge.style.color = 'var(--text-soft)';
        if (gNotice) gNotice.classList.remove('hidden');
        if (gSignInBtn) gSignInBtn.style.opacity = '0.72';
      }
      if (gClearLocal) {
        gClearLocal.classList.toggle('hidden', !getLocalFirebaseOverride());
      }
    }
  }

  // 3. GitHub Gist Panel in Settings (Secondary)
  const badge = document.getElementById('sync-status-badge');
  const setupPanel = document.getElementById('sync-setup-panel');
  const connPanel = document.getElementById('sync-connected-panel');

  if (badge && setupPanel && connPanel) {
    if (cfg) {
      setupPanel.classList.add('hidden');
      connPanel.classList.remove('hidden');
      badge.textContent = syncInFlight ? '동기화 중' : (syncLastError ? '오류' : '연결됨');
      badge.style.backgroundColor = syncLastError ? 'var(--warn-bg)' : 'var(--done-bg)';
      badge.style.color = syncLastError ? 'var(--warn-text)' : 'var(--done-text)';
      const accEl = document.getElementById('sync-account-label');
      const timeEl = document.getElementById('sync-last-time');
      if (accEl) accEl.textContent = `${cfg.username ? '@' + cfg.username : 'GitHub'} · 비공개 Gist 연동 중`;
      if (timeEl) timeEl.textContent = syncLastError ? `오류: ${syncLastError}` : formatSyncTime(cfg.lastSyncedAt);
    } else {
      setupPanel.classList.remove('hidden');
      connPanel.classList.add('hidden');
      document.getElementById('sync-qr-box')?.classList.add('hidden');
      badge.textContent = '미연결';
      badge.style.backgroundColor = 'var(--bg-elevated)';
      badge.style.color = 'var(--text-soft)';
    }
  }
  refreshIcons();
}

async function githubApiFetch(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    cache: 'no-store',
    headers: {
      'Accept': 'application/vnd.github+json',
      'Authorization': `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${errText ? ': ' + errText.slice(0, 100) : ''}`);
  }
  return res.json();
}

async function connectGitHubSync(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return;
  syncInFlight = true;
  syncLastError = '';
  renderSyncUi();
  try {
    const user = await githubApiFetch('https://api.github.com/user', token);
    const username = user.login || 'github-user';

    // Look for an existing Bible Selah sync gist first
    const gists = await githubApiFetch('https://api.github.com/gists?per_page=100', token);
    let existing = Array.isArray(gists)
      ? gists.find(g => g.files && g.files[SYNC_GIST_FILENAME])
      : null;

    let gistId = '';
    if (existing) {
      gistId = existing.id;
    } else {
      if (!state.updatedAt) {
        state.updatedAt = Date.now();
        saveState({ skipTimestamp: true, skipSync: true });
      }
      const payload = {
        app: 'bible-selah',
        version: 1,
        data: getSyncablePayload()
      };
      const created = await githubApiFetch('https://api.github.com/gists', token, {
        method: 'POST',
        body: JSON.stringify({
          description: 'Bible Selah — PC & Mobile Sync Data (Private)',
          public: false,
          files: {
            [SYNC_GIST_FILENAME]: { content: JSON.stringify(payload) }
          }
        })
      });
      gistId = created.id;
    }

    saveSyncConfig({ token, gistId, username, lastSyncedAt: Date.now() });
    syncInFlight = false;
    await syncWithCloud({ silent: false });
    showToast(`@${username} 클라우드 동기화가 연결되었습니다!`);
  } catch (err) {
    syncInFlight = false;
    syncLastError = err.message || '토큰을 확인해 주세요';
    renderSyncUi();
    showToast('연결 실패: gist 권한이 있는 토큰인지 확인해 주세요.');
  }
}

async function syncWithCloud(opts = {}) {
  const cfg = getSyncConfig();
  if (!cfg || syncInFlight) return;
  syncInFlight = true;
  syncLastError = '';
  renderSyncUi();

  try {
    const gist = await githubApiFetch(`https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}`, cfg.token);
    const fileObj = gist.files && gist.files[SYNC_GIST_FILENAME];
    let remoteData = null;
    if (fileObj && fileObj.content) {
      try {
        const parsed = JSON.parse(fileObj.content);
        remoteData = (parsed && parsed.data && typeof parsed.data === 'object') ? parsed.data : parsed;
      } catch (e) {}
    }

    const remoteTs = remoteData ? (Number(remoteData.updatedAt) || 0) : 0;

    if (remoteData && !opts.forcePush) {
      await applyMergedRemoteState(remoteData);
    }

    const needPush = opts.forcePush || !remoteData || (Number(state.updatedAt) || 0) > remoteTs;
    if (needPush) {
      const payload = {
        app: 'bible-selah',
        version: 1,
        syncedAt: new Date().toISOString(),
        data: getSyncablePayload()
      };
      await githubApiFetch(`https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}`, cfg.token, {
        method: 'PATCH',
        body: JSON.stringify({
          files: {
            [SYNC_GIST_FILENAME]: { content: JSON.stringify(payload) }
          }
        })
      });
    }

    cfg.lastSyncedAt = Date.now();
    saveSyncConfig(cfg);
    syncInFlight = false;
    renderSyncUi();
    if (!opts.silent) showToast('PC ↔ 핸드폰 동기화 완료 ✓');
  } catch (err) {
    syncInFlight = false;
    syncLastError = err.message || '네트워크 오류';
    renderSyncUi();
    if (!opts.silent) showToast('동기화 중 오류가 발생했습니다.');
  }
}

function scheduleCloudPush() {
  const hasGoogle = !!fbState.user;
  const hasGist = !!getSyncConfig();
  if (!hasGoogle && !hasGist) return;
  clearTimeout(syncPushTimer);
  syncPushTimer = setTimeout(() => {
    if (fbState.user) syncWithFirestore({ silent: true, forcePush: false });
    if (getSyncConfig()) syncWithCloud({ silent: true, forcePush: false });
  }, 2000);
}

function buildPairingUrl() {
  const cfg = getSyncConfig();
  if (!cfg) return '';
  const encoded = btoa(unescape(encodeURIComponent(JSON.stringify({
    t: cfg.token,
    g: cfg.gistId,
    u: cfg.username || ''
  }))));
  return `${window.location.origin}${window.location.pathname}#selah-sync=${encoded}`;
}

function consumeSyncPairingHash() {
  const hash = window.location.hash || '';
  if (!hash.startsWith('#selah-sync=')) return false;
  try {
    const rawB64 = hash.slice('#selah-sync='.length);
    const decoded = JSON.parse(decodeURIComponent(escape(atob(rawB64))));
    if (decoded && decoded.t && decoded.g) {
      saveSyncConfig({
        token: decoded.t,
        gistId: decoded.g,
        username: decoded.u || '',
        lastSyncedAt: 0
      });
      // Immediately scrub token hash from URL bar & browser history
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      showToast('핸드폰 클라우드 동기화가 연결되었습니다! 기록을 불러오는 중...');
      return true;
    }
  } catch (e) {}
  return false;
}

function loadQrLib() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  if (qrLibPromise) return qrLibPromise;
  qrLibPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js';
    s.onload = () => resolve(window.qrcode);
    s.onerror = () => reject(new Error('QR 라이브러리 로드 실패'));
    document.head.appendChild(s);
  });
  return qrLibPromise;
}

async function togglePairingQr() {
  const box = document.getElementById('sync-qr-box');
  const canvasEl = document.getElementById('sync-qr-canvas');
  if (!box || !canvasEl) return;
  if (!box.classList.contains('hidden')) {
    box.classList.add('hidden');
    return;
  }
  const url = buildPairingUrl();
  if (!url) return;
  box.classList.remove('hidden');
  canvasEl.innerHTML = `<span class="text-[11px] text-neutral-500">QR 생성 중...</span>`;
  try {
    const qrcode = await loadQrLib();
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    canvasEl.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    const svg = canvasEl.querySelector('svg');
    if (svg) { svg.style.width = '188px'; svg.style.height = '188px'; }
  } catch (err) {
    canvasEl.innerHTML = `<span class="text-[11px] text-red-600">QR 생성 실패 · 위 "연결 링크 복사"를 사용해 주세요.</span>`;
  }
}

// Auto-pull when returning to tab / unlocking phone (> 15s since last sync)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (fbState.user && Date.now() - (fbState.lastSyncedAt || 0) > 15000) {
    syncWithFirestore({ silent: true });
  }
  const cfg = getSyncConfig();
  if (cfg && Date.now() - (cfg.lastSyncedAt || 0) > 15000) {
    syncWithCloud({ silent: true });
  }
});

// =========================================================================
// EXPORT / IMPORT / CONTACT
// =========================================================================
function exportDataJson() {
  const payload = { app: 'bible-selah', exportedAt: new Date().toISOString(), data: state };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bible-selah-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast('JSON 백업 파일을 내보냈습니다.');
}

function handleImportFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(String(reader.result));
      const incoming = (parsed.data && typeof parsed.data === 'object') ? parsed.data : parsed;
      state = { ...structuredClone(defaultState), ...incoming };
      buildVocabIndex();
      saveState();
      applyThemeAndTypography();
      switchTab(state.activeTab || 'read');
      showToast('학습 데이터를 복원했습니다.');
    } catch (err) {
      showToast('올바른 JSON 백업 파일이 아닙니다.');
    }
  };
  reader.readAsText(file);
}

function openContactModal(defaultCategory) {
  document.getElementById('settings-modal').classList.add('hidden');
  document.getElementById('settings-modal').classList.remove('flex');
  if (defaultCategory) document.getElementById('contact-category').value = defaultCategory;
  document.getElementById('contact-email-display').textContent = CONTACT_EMAIL;
  const m = document.getElementById('contact-modal');
  m.classList.remove('hidden');
  m.classList.add('flex');
  refreshIcons();
}

function closeContactModal() {
  const m = document.getElementById('contact-modal');
  m.classList.add('hidden');
  m.classList.remove('flex');
}

function copyTextFallback(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
  }
  return Promise.resolve(legacyCopy(text));
}

function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (e) {}
  document.body.removeChild(ta);
}

// =========================================================================
// EVENT BINDINGS
// =========================================================================
document.querySelectorAll('.nav-tab').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

// Book & Chapter Navigator
document.getElementById('btn-pick-book').addEventListener('click', () => openBooksModal({ focusActive: true, mobileView: 'books' }));
document.getElementById('nav-chapter-select').addEventListener('change', (e) => {
  navigateToBookChapter(state.activeBookId, Number(e.target.value));
});
document.getElementById('btn-prev-chapter').addEventListener('click', () => navigateAdjacentChapter(-1));
document.getElementById('btn-next-chapter').addEventListener('click', () => navigateAdjacentChapter(1));
document.getElementById('btn-float-prev').addEventListener('click', () => navigateAdjacentChapter(-1));
document.getElementById('btn-float-next').addEventListener('click', () => navigateAdjacentChapter(1));
document.getElementById('recent-chapters-bar').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-recent-jump]');
  if (!btn) return;
  const [bid, ch] = btn.dataset.recentJump.split(':');
  navigateToBookChapter(bid, Number(ch));
});

// Search Modal events
document.getElementById('btn-open-search').addEventListener('click', openSearchModal);
document.getElementById('btn-close-search').addEventListener('click', closeSearchModal);
document.getElementById('search-modal').addEventListener('click', (e) => {
  if (e.target.id === 'search-modal') closeSearchModal();
});
document.getElementById('bible-search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  runBibleSearch();
});
document.querySelectorAll('.search-scope-btn').forEach(btn => btn.addEventListener('click', () => {
  searchScope = btn.dataset.searchScope;
  syncSearchScopeButtons();
  if (document.getElementById('bible-search-input').value.trim()) runBibleSearch();
}));
document.getElementById('search-lang-select').addEventListener('change', (e) => {
  searchLang = e.target.value;
  if (document.getElementById('bible-search-input').value.trim()) runBibleSearch();
});
document.getElementById('search-results-list').addEventListener('click', async (e) => {
  const sampleBtn = e.target.closest('[data-search-sample]');
  if (sampleBtn) {
    document.getElementById('bible-search-input').value = sampleBtn.dataset.searchSample;
    runBibleSearch();
    return;
  }
  if (e.target.closest('[data-action="search-load-more"]')) {
    searchVisibleLimit += 50;
    renderSearchResultsList();
    return;
  }
  const jumpBtn = e.target.closest('[data-search-jump]');
  if (jumpBtn) {
    const vid = jumpBtn.dataset.searchJump;
    closeSearchModal();
    await jumpToVerse(vid);
  }
});

// 66-book modal
document.getElementById('btn-open-books').addEventListener('click', () => openBooksModal({ focusActive: true, mobileView: 'books' }));
document.getElementById('btn-close-books').addEventListener('click', () => {
  const m = document.getElementById('books-modal');
  m.classList.add('hidden');
  m.classList.remove('flex');
});
document.getElementById('books-modal').addEventListener('click', (e) => {
  if (e.target.id === 'books-modal') { e.currentTarget.classList.add('hidden'); e.currentTarget.classList.remove('flex'); }
});
document.getElementById('book-search-input').addEventListener('input', (e) => {
  bookModalQuery = e.target.value;
  bookModalMobileView = 'books';
  renderBooksCatalogModal();
});
document.getElementById('book-search-input').addEventListener('keydown', async (e) => {
  if (e.key === 'Enter' && quickJumpTarget) {
    e.preventDefault();
    const t = quickJumpTarget;
    const m = document.getElementById('books-modal');
    m.classList.add('hidden');
    m.classList.remove('flex');
    await navigateToBookChapter(t.bookId, t.chapter);
  }
});
document.getElementById('btn-book-quick-jump').addEventListener('click', async () => {
  if (!quickJumpTarget) return;
  const t = quickJumpTarget;
  const m = document.getElementById('books-modal');
  m.classList.add('hidden');
  m.classList.remove('flex');
  await navigateToBookChapter(t.bookId, t.chapter);
});
document.querySelectorAll('.book-tab-btn').forEach(btn => btn.addEventListener('click', () => {
  bookModalTab = btn.dataset.bookTab;
  bookModalMobileView = 'books';
  renderBooksCatalogModal();
}));
document.getElementById('books-catalog-list').addEventListener('click', (e) => {
  const tb = e.target.closest('[data-toggle-book]');
  if (tb) { toggleWholeBookRead(tb.dataset.toggleBook); renderBooksCatalogModal(); if (state.activeTab === 'read') renderReadingTab(); return; }
  const db = e.target.closest('[data-open-drawer]');
  if (db) {
    drawerBookId = db.dataset.openDrawer;
    bookModalMobileView = 'chapters';
    renderBooksCatalogModal();
  }
});
document.getElementById('bcd-back-mobile').addEventListener('click', () => {
  bookModalMobileView = 'books';
  renderBooksCatalogModal();
});
document.getElementById('btn-prev-rounds-dec').addEventListener('click', () => {
  const next = Math.max(0, getCompletedRounds() - 1);
  state.completedRounds = next;
  saveState();
  updateOverallProgress();
  renderBooksCatalogModal();
  showToast(`현재 ${next + 1}독 중으로 설정했습니다.`);
});
document.getElementById('btn-prev-rounds-inc').addEventListener('click', () => {
  const next = Math.min(999, getCompletedRounds() + 1);
  state.completedRounds = next;
  saveState();
  updateOverallProgress();
  renderBooksCatalogModal();
  showToast(`이전 완독 ${next}독 · 현재 ${next + 1}독 중`);
});
document.getElementById('btn-toggle-round-history').addEventListener('click', () => {
  roundHistoryOpen = !roundHistoryOpen;
  renderBooksCatalogModal();
});
document.getElementById('btn-finish-current-round').addEventListener('click', () => {
  const curRound = getCurrentRound();
  const stats = getTongdokStats();
  openConfirm(
    `${curRound}독 완료 기록`,
    `현재 ${curRound}독(${stats.readCh}/${stats.totalCh}장)을 완료 기록으로 저장하고, 장 체크를 초기화해 ${curRound + 1}독을 새로 시작할까요?`,
    () => {
      state.readingHistory = Array.isArray(state.readingHistory) ? state.readingHistory : [];
      state.readingHistory.push({
        id: `rh-${Date.now()}`,
        round: curRound,
        date: new Date().toISOString().slice(0, 10),
        note: stats.readCh >= stats.totalCh ? '66권 전체 완독' : `${stats.readCh}장 체크 후 완료`
      });
      state.completedRounds = curRound;
      state.readChapters = {};
      saveState();
      updateOverallProgress();
      renderBooksCatalogModal();
      if (state.activeTab === 'read') renderReadingTab();
      showToast(`${curRound}독 완독을 기록했습니다! 이제 ${curRound + 1}독 시작 🎉`);
    }
  );
});
document.getElementById('round-history-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const roundVal = Math.max(1, Math.min(999, Number(document.getElementById('rh-round').value) || 1));
  const dateVal = document.getElementById('rh-date').value.trim();
  const noteVal = document.getElementById('rh-note').value.trim();
  state.readingHistory = Array.isArray(state.readingHistory) ? state.readingHistory : [];
  state.readingHistory.push({
    id: `rh-${Date.now()}`,
    round: roundVal,
    date: dateVal,
    note: noteVal
  });
  if (roundVal > getCompletedRounds()) {
    state.completedRounds = roundVal;
  }
  saveState();
  e.target.reset();
  updateOverallProgress();
  renderBooksCatalogModal();
  showToast(`${roundVal}독 완료 기록을 저장했습니다.`);
});
document.getElementById('round-history-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-del-round-hist]');
  if (!btn) return;
  const id = btn.dataset.delRoundHist;
  state.readingHistory = (state.readingHistory || []).filter(item => item.id !== id);
  saveState();
  renderBooksCatalogModal();
  showToast('통독 기록을 삭제했습니다.');
});

document.getElementById('bcd-toggle-all').addEventListener('click', () => { if (!drawerBookId) return; toggleWholeBookRead(drawerBookId); renderBooksCatalogModal(); if (state.activeTab === 'read') renderReadingTab(); });
document.getElementById('bcd-check-mode').addEventListener('click', () => {
  drawerCheckMode = !drawerCheckMode;
  renderBooksCatalogModal();
});
document.getElementById('bcd-grid').addEventListener('click', async (e) => {
  const cb = e.target.closest('[data-drawer-ch]');
  if (!cb || !drawerBookId) return;
  const chNum = Number(cb.dataset.drawerCh);
  if (drawerCheckMode) {
    toggleSingleChapterRead(drawerBookId, chNum);
    renderBooksCatalogModal();
    if (state.activeTab === 'read') renderReadingTab();
    return;
  }
  const m = document.getElementById('books-modal');
  m.classList.add('hidden');
  m.classList.remove('flex');
  await navigateToBookChapter(drawerBookId, chNum);
});

// Theme / settings / layout / font
document.getElementById('btn-theme-cycle').addEventListener('click', () => {
  const order = ['sepia', 'light', 'dark'];
  state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
  saveState(); applyThemeAndTypography();
});
document.getElementById('btn-open-settings').addEventListener('click', () => {
  renderLocalTranslationsUI();
  renderSyncUi();
  updateOfflineStatusUi();
  const m = document.getElementById('settings-modal');
  m.classList.remove('hidden'); m.classList.add('flex');
});
document.getElementById('btn-offline-download-all').addEventListener('click', downloadAllBooksOffline);
document.getElementById('btn-pwa-install').addEventListener('click', async () => {
  if (!deferredPwaPrompt) return;
  deferredPwaPrompt.prompt();
  try { await deferredPwaPrompt.userChoice; } catch (e) {}
  deferredPwaPrompt = null;
  updateOfflineStatusUi();
});
document.getElementById('btn-sync-header').addEventListener('click', () => {
  renderLocalTranslationsUI();
  renderSyncUi();
  updateOfflineStatusUi();
  const m = document.getElementById('settings-modal');
  m.classList.remove('hidden'); m.classList.add('flex');
  document.getElementById('settings-sync-section')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
});
document.getElementById('btn-google-signin').addEventListener('click', signInWithGoogle);
document.getElementById('btn-google-sync-now').addEventListener('click', () => syncWithFirestore({ silent: false }));
document.getElementById('btn-google-signout').addEventListener('click', signOutGoogle);
document.getElementById('btn-copy-firestore-rules').addEventListener('click', () => {
  copyTextFallback(FIRESTORE_RULES_SNIPPET).then(() => showToast('Firestore 보안 규칙을 복사했습니다!'));
});
document.getElementById('firebase-local-config-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('firebase-local-config-input');
  const parsed = parseFirebaseConfigSnippet(input ? input.value : '');
  if (!parsed) {
    showToast('apiKey와 projectId가 포함된 firebaseConfig를 붙여넣어 주세요.');
    return;
  }
  try {
    localStorage.setItem(FIREBASE_OVERRIDE_KEY, JSON.stringify(parsed));
    if (input) input.value = '';
    fbSdkPromise = null;
    initFirebaseAuthIfConfigured();
    renderSyncUi();
    showToast('Firebase 설정을 적용했습니다! 이제 Google 로그인을 눌러보세요.');
  } catch (err) {
    showToast('설정을 저장할 수 없습니다.');
  }
});
document.getElementById('btn-clear-local-firebase').addEventListener('click', () => {
  try { localStorage.removeItem(FIREBASE_OVERRIDE_KEY); } catch (e) {}
  fbSdkPromise = null;
  fbState.user = null;
  fbState.app = null;
  fbState.auth = null;
  fbState.db = null;
  renderSyncUi();
  showToast('임시 Firebase 설정을 지웠습니다.');
});
document.getElementById('sync-connect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('sync-token-input');
  const token = input.value.trim();
  if (!token) return;
  await connectGitHubSync(token);
  input.value = '';
});
document.getElementById('btn-sync-now').addEventListener('click', () => syncWithCloud({ silent: false }));
document.getElementById('btn-sync-show-qr').addEventListener('click', togglePairingQr);
document.getElementById('btn-sync-copy-link').addEventListener('click', () => {
  const url = buildPairingUrl();
  if (!url) return;
  copyTextFallback(url).then(() => showToast('핸드폰 연결 링크를 복사했습니다! 본인 카톡 등에 붙여 열어주세요.'));
});
document.getElementById('btn-sync-disconnect').addEventListener('click', () => {
  openConfirm('클라우드 동기화 해제', '이 기기의 자동 동기화 연결만 해제합니다. 클라우드에 저장된 기록은 삭제되지 않습니다.', () => {
    saveSyncConfig(null);
    syncLastError = '';
    renderSyncUi();
    showToast('클라우드 동기화 연결을 해제했습니다.');
  });
});
document.getElementById('btn-meta-translation').addEventListener('click', () => {
  renderLocalTranslationsUI();
  const m = document.getElementById('settings-modal');
  m.classList.remove('hidden'); m.classList.add('flex');
});
document.getElementById('btn-close-settings').addEventListener('click', () => {
  const m = document.getElementById('settings-modal');
  m.classList.add('hidden'); m.classList.remove('flex');
});
document.getElementById('settings-modal').addEventListener('click', (e) => {
  if (e.target.id === 'settings-modal') { e.currentTarget.classList.add('hidden'); e.currentTarget.classList.remove('flex'); }
});
document.querySelectorAll('.theme-choice-btn').forEach(btn => btn.addEventListener('click', () => { state.theme = btn.dataset.themeChoice; saveState(); applyThemeAndTypography(); }));
document.querySelectorAll('.study-mode-btn').forEach(btn => btn.addEventListener('click', () => { state.studyMode = btn.dataset.studyMode; verseViewOverrides = {}; saveState(); applyThemeAndTypography(); renderReadingTab(); }));
document.querySelectorAll('.layout-btn').forEach(btn => btn.addEventListener('click', () => { state.layout = btn.dataset.layout; saveState(); applyThemeAndTypography(); renderReadingTab(); }));
document.querySelectorAll('.layout-modal-btn').forEach(btn => btn.addEventListener('click', () => { state.layout = btn.dataset.layoutModal; saveState(); applyThemeAndTypography(); renderReadingTab(); }));
function setFontSize(val) { state.fontSize = Math.min(24, Math.max(14, Number(val))); saveState(); applyThemeAndTypography(); renderReadingTab(); }
document.getElementById('btn-font-dec').addEventListener('click', () => setFontSize(state.fontSize - 1));
document.getElementById('btn-font-inc').addEventListener('click', () => setFontSize(state.fontSize + 1));
document.getElementById('btn-tts-chapter').addEventListener('click', playChapterAudio);
document.getElementById('btn-tts-rate').addEventListener('click', () => {
  const rates = [0.8, 1.0, 1.2];
  const next = rates[(rates.indexOf(getTtsRate()) + 1) % rates.length];
  state.ttsRate = next;
  saveState();
  syncTtsUi();
  showToast(`음성 속도 ${next.toFixed(1)}x`);
});
document.getElementById('settings-font-range').addEventListener('input', (e) => setFontSize(e.target.value));
document.getElementById('toggle-vocab-highlights').addEventListener('change', (e) => { state.showHighlights = e.target.checked; saveState(); renderReadingTab(); });
document.getElementById('toggle-red-letter').addEventListener('change', (e) => { state.showRedLetter = e.target.checked; saveState(); renderReadingTab(); });

// Reading tab hover tooltip for underlined vocab words (desktop mouse/trackpad)
const versesContainerEl = document.getElementById('verses-container');
versesContainerEl.addEventListener('pointerover', (e) => {
  if (e.pointerType === 'touch') return;
  const vocabEl = e.target.closest('[data-vocab-id]');
  if (vocabEl) {
    scheduleVocabHoverTip(vocabEl);
  }
});
versesContainerEl.addEventListener('pointerout', (e) => {
  if (e.pointerType === 'touch') return;
  const vocabEl = e.target.closest('[data-vocab-id]');
  if (!vocabEl) return;
  const nextEl = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('[data-vocab-id]') : null;
  if (nextEl !== vocabEl) {
    hideVocabHoverTip(false);
  }
});
window.addEventListener('scroll', () => hideVocabHoverTip(true), { passive: true });

// Reading tab delegated interactions
document.getElementById('tab-read').addEventListener('click', (e) => {
  const vocabEl = e.target.closest('[data-vocab-id]');
  if (vocabEl) {
    const row = vocabEl.closest('[data-verse-row]') || vocabEl.closest('article');
    const vid = row ? (row.dataset.verseRow || (row.querySelector('[data-verse-id]')?.dataset.verseId || '')) : '';
    setActiveWordHighlight(vocabEl);
    openVocabModal(vocabEl.dataset.vocabId, vid);
    return;
  }
  const plainEl = e.target.closest('[data-plain-word]');
  if (plainEl) {
    const cleanRow = plainEl.closest('[data-verse-row]');
    if (cleanRow && focusedVerseId !== cleanRow.dataset.verseRow) {
      // Step 1 in Reading mode: tap unfocused sentence -> select whole verse first
      focusedVerseId = cleanRow.dataset.verseRow;
      renderReadingTab();
      return;
    }
    // Step 2 (focused verse) or Chunk/Grammar mode: highlight tapped word & open popover
    const row = cleanRow || plainEl.closest('article');
    const vid = row ? (row.dataset.verseRow || (row.querySelector('[data-verse-id]')?.dataset.verseId || '')) : '';
    setActiveWordHighlight(plainEl);
    openPlainWordModal(plainEl.dataset.plainWord, vid);
    return;
  }
  const actionBtn = e.target.closest('[data-action]');
  if (!actionBtn) {
    const verseRow = e.target.closest('[data-verse-row]');
    if (verseRow && !e.target.closest('textarea, input, label, a, button')) {
      const vid = verseRow.dataset.verseRow;
      focusedVerseId = (focusedVerseId === vid) ? null : vid;
      renderReadingTab();
    }
    return;
  }
  const verseId = actionBtn.dataset.verseId;
  const action = actionBtn.dataset.action;
  if (action === 'set-verse-mode') {
    const targetMode = actionBtn.dataset.mode;
    const globalMode = state.studyMode || 'clean';
    if (targetMode === globalMode) {
      delete verseViewOverrides[verseId];
    } else {
      verseViewOverrides[verseId] = targetMode;
    }
    if (targetMode === 'grammar') {
      delete openGrammarMap[verseId];
    }
    if (globalMode === 'clean') {
      focusedVerseId = verseId;
    }
    renderReadingTab();
    return;
  }
  if (action === 'speak-verse') {
    speakSingleVerse(verseId);
    return;
  }
  if (action === 'bookmark') {
    if (state.bookmarkedVerses[verseId]) delete state.bookmarkedVerses[verseId];
    else state.bookmarkedVerses[verseId] = true;
    saveState(); renderReadingTab();
  } else if (action === 'toggle-grammar') {
    const panel = document.getElementById(`grammar-panel-${verseId}`);
    const currentlyOpen = panel ? !panel.classList.contains('hidden') : !!openGrammarMap[verseId];
    openGrammarMap[verseId] = !currentlyOpen;
    renderReadingTab();
  }
});

const memoTimers = {};
document.getElementById('verses-container').addEventListener('input', (e) => {
  const ta = e.target.closest('[data-note-verse-id]');
  if (!ta) return;
  const vid = ta.dataset.noteVerseId;
  if (ta.value.trim()) state.notes[vid] = ta.value;
  else delete state.notes[vid];
  saveState();
  const ind = document.getElementById(`memo-saved-${vid}`);
  if (ind) { ind.style.opacity = '1'; clearTimeout(memoTimers[vid]); memoTimers[vid] = setTimeout(() => { ind.style.opacity = '0'; }, 1200); }
});

// Popover bindings
document.getElementById('btn-speak-word').addEventListener('click', () => {
  const txt = document.getElementById('vm-word').textContent;
  speakEnglishText(txt, { rate: Math.min(getTtsRate(), 0.95) });
});
document.getElementById('btn-speak-example').addEventListener('click', () => {
  const txt = document.getElementById('vm-example-en').textContent;
  speakEnglishText(txt);
});
document.getElementById('btn-close-vocab').addEventListener('click', closeVocabModal);
document.getElementById('vocab-modal').addEventListener('click', (e) => { if (e.target.id === 'vocab-modal') closeVocabModal(); });
document.getElementById('btn-step-advance').addEventListener('click', () => {
  const maxStep = activeVocabId ? 3 : 2;
  applyPopoverStep(popStep >= maxStep ? 1 : popStep + 1);
});
document.querySelectorAll('[data-pop-step]').forEach(btn => btn.addEventListener('click', () => applyPopoverStep(Number(btn.dataset.popStep))));
document.getElementById('btn-toggle-save-vocab').addEventListener('click', () => {
  if (!activeVocabId) return;
  const idx = state.savedVocabIds.indexOf(activeVocabId);
  if (idx >= 0) { state.savedVocabIds.splice(idx, 1); showToast('단어장에서 제거했습니다.'); }
  else { state.savedVocabIds.push(activeVocabId); showToast('단어장에 저장했습니다.'); }
  saveState(); syncVocabModalButtons(); renderReadingTab(); if (state.activeTab === 'vocab') renderVocabTab();
});
document.getElementById('btn-mark-review-vocab').addEventListener('click', () => {
  if (!activeVocabId) return;
  if (state.mastery[activeVocabId] === 'review') delete state.mastery[activeVocabId];
  else state.mastery[activeVocabId] = 'review';
  saveState(); syncVocabModalButtons();
});
document.getElementById('vm-custom-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!pendingPlainWord) return;
  const meaning = document.getElementById('vm-custom-meaning').value.trim();
  const note = document.getElementById('vm-custom-note').value.trim();
  if (!meaning) return;
  const savedWord = pendingPlainWord;
  saveUserCustomVocab(savedWord, meaning, note);
  showToast(`"${savedWord}" 내 단어장에 저장됨 (본문 자동 밑줄 적용)`);
  closeVocabModal();
  renderReadingTab();
});

// Dual BYOT Translation Manager events
document.getElementById('btn-trans-krv').addEventListener('click', () => { state.activeKoTranslationId = 'krv'; saveState(); renderLocalTranslationsUI(); renderReadingTab(); showToast('개역한글판으로 전환했습니다.'); });
document.getElementById('btn-trans-web').addEventListener('click', () => { state.activeEnTranslationId = 'web'; saveState(); renderLocalTranslationsUI(); renderReadingTab(); showToast('WEB(영어)로 전환했습니다.'); });
document.getElementById('btn-toggle-trans-sample').addEventListener('click', () => document.getElementById('trans-sample-json').classList.toggle('hidden'));
document.getElementById('input-slot-rnksv').addEventListener('change', (e) => { importByotFile(e.target.files[0], { id: 'slot-rnksv', name: '새번역', lang: 'ko' }); e.target.value = ''; });
document.getElementById('btn-use-slot-rnksv').addEventListener('click', async () => { await idbGetTranslation('slot-rnksv'); state.activeKoTranslationId = 'slot-rnksv'; saveState(); renderLocalTranslationsUI(); renderReadingTab(); showToast('새번역(로컬)으로 전환했습니다.'); });
document.getElementById('btn-del-slot-rnksv').addEventListener('click', async () => { await idbDeleteTranslation('slot-rnksv'); state.localTranslationsMeta = (state.localTranslationsMeta || []).filter(m => m.id !== 'slot-rnksv'); if (state.activeKoTranslationId === 'slot-rnksv') state.activeKoTranslationId = 'krv'; saveState(); renderLocalTranslationsUI(); renderReadingTab(); showToast('새번역 로컬 파일을 삭제했습니다.'); });
document.getElementById('input-slot-esv').addEventListener('change', (e) => { importByotFile(e.target.files[0], { id: 'slot-esv', name: 'ESV', lang: 'en' }); e.target.value = ''; });
document.getElementById('btn-use-slot-esv').addEventListener('click', async () => { await idbGetTranslation('slot-esv'); state.activeEnTranslationId = 'slot-esv'; saveState(); renderLocalTranslationsUI(); renderReadingTab(); showToast('ESV(로컬)로 전환했습니다.'); });
document.getElementById('btn-del-slot-esv').addEventListener('click', async () => { await idbDeleteTranslation('slot-esv'); state.localTranslationsMeta = (state.localTranslationsMeta || []).filter(m => m.id !== 'slot-esv'); if (state.activeEnTranslationId === 'slot-esv') state.activeEnTranslationId = 'web'; saveState(); renderLocalTranslationsUI(); renderReadingTab(); showToast('ESV 로컬 파일을 삭제했습니다.'); });
document.getElementById('input-local-trans').addEventListener('change', (e) => { importByotFile(e.target.files[0], null); e.target.value = ''; });
document.getElementById('local-translations-list').addEventListener('click', async (e) => {
  const db = e.target.closest('[data-delete-trans]');
  if (db) {
    const id = db.dataset.deleteTrans;
    await idbDeleteTranslation(id);
    state.localTranslationsMeta = (state.localTranslationsMeta || []).filter(m => m.id !== id);
    if (state.activeKoTranslationId === id) state.activeKoTranslationId = 'krv';
    if (state.activeEnTranslationId === id) state.activeEnTranslationId = 'web';
    saveState(); renderLocalTranslationsUI(); renderReadingTab(); return;
  }
  const sb = e.target.closest('[data-select-trans]');
  if (sb) {
    const id = sb.dataset.selectTrans;
    await idbGetTranslation(id);
    if (sb.dataset.transLang === 'en') state.activeEnTranslationId = id;
    else state.activeKoTranslationId = id;
    saveState(); renderLocalTranslationsUI(); renderReadingTab();
  }
});

// Bookmarks & Meditation Notes tab events
document.querySelectorAll('.notes-filter-btn').forEach(btn => btn.addEventListener('click', () => {
  notesFilter = btn.dataset.notesFilter;
  notesEditingVerseId = null;
  renderNotesTab();
}));
document.getElementById('notes-search').addEventListener('input', (e) => {
  notesQuery = e.target.value;
  renderNotesTab();
});
document.getElementById('notes-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const vid = btn.dataset.verseId;

  if (action === 'go-read-tab') {
    switchTab('read');
    return;
  }
  if (action === 'jump-to-verse' && vid) {
    await jumpToVerse(vid);
    return;
  }
  if (action === 'speak-note-verse' && vid) {
    const ref = parseVerseRef(vid);
    const verse = lookupVerseFromCache(ref);
    if (verse) speakEnglishText(getVerseEnText(verse));
    return;
  }
  if (action === 'toggle-note-bookmark' && vid) {
    if (state.bookmarkedVerses[vid]) {
      delete state.bookmarkedVerses[vid];
      showToast('북마크를 해제했습니다.');
    } else {
      state.bookmarkedVerses[vid] = true;
      showToast('북마크에 추가했습니다.');
    }
    saveState();
    renderNotesTab();
    return;
  }
  if (action === 'edit-note' && vid) {
    notesEditingVerseId = vid;
    await renderNotesTab();
    const safeSel = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(vid) : vid;
    const ta = document.querySelector(`[data-note-edit-input="${safeSel}"]`);
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    return;
  }
  if (action === 'cancel-note-edit') {
    notesEditingVerseId = null;
    renderNotesTab();
    return;
  }
  if (action === 'save-note-edit' && vid) {
    const safeSel = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(vid) : vid;
    const ta = document.querySelector(`[data-note-edit-input="${safeSel}"]`);
    const val = ta ? ta.value.trim() : '';
    if (val) state.notes[vid] = val;
    else delete state.notes[vid];
    notesEditingVerseId = null;
    saveState();
    renderNotesTab();
    showToast(val ? '묵상 메모를 저장했습니다.' : '메모를 비웠습니다.');
    return;
  }
  if (action === 'delete-note' && vid) {
    openConfirm('묵상 메모 삭제', '이 구절의 묵상 메모를 삭제할까요?', () => {
      delete state.notes[vid];
      if (notesEditingVerseId === vid) notesEditingVerseId = null;
      saveState();
      renderNotesTab();
      showToast('묵상 메모를 삭제했습니다.');
    });
  }
});

// Vocab / Review / Add events
document.getElementById('btn-toggle-vocab-add').addEventListener('click', () => {
  const form = document.getElementById('vocab-add-form');
  form.classList.toggle('hidden');
  if (!form.classList.contains('hidden')) {
    document.getElementById('vocab-add-word')?.focus();
  }
});
document.getElementById('vocab-add-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const wordInput = document.getElementById('vocab-add-word');
  const meaningInput = document.getElementById('vocab-add-meaning');
  const noteInput = document.getElementById('vocab-add-note');
  const word = wordInput.value.trim();
  const meaning = meaningInput.value.trim();
  const note = noteInput.value.trim();
  if (!word || !meaning) return;
  saveUserCustomVocab(word, meaning, note, '직접 추가');
  e.target.reset();
  e.target.classList.add('hidden');
  vocabFilter = 'saved';
  renderVocabTab();
  showToast(`"${word}" 추가됨 (본문에서도 자동 밑줄 표시)`);
});
document.querySelectorAll('.vocab-filter-btn').forEach(btn => btn.addEventListener('click', () => { vocabFilter = btn.dataset.vocabFilter; vocabVisibleLimit = 40; renderVocabTab(); }));
document.getElementById('vocab-search').addEventListener('input', (e) => { vocabQuery = e.target.value; vocabVisibleLimit = 40; renderVocabTab(); });
document.getElementById('vocab-list').addEventListener('click', (e) => {
  if (e.target.closest('[data-action="load-more-vocab"]')) {
    vocabVisibleLimit += 40;
    renderVocabTab();
    return;
  }
  const sp = e.target.closest('[data-action="speak-word"]');
  if (sp) {
    speakEnglishText(sp.dataset.speakText, { rate: Math.min(getTtsRate(), 0.95) });
    return;
  }
  const delBtn = e.target.closest('[data-action="delete-custom-vocab"]');
  if (delBtn) {
    const id = delBtn.dataset.vocabId;
    const entry = state.customVocab && state.customVocab[id];
    openConfirm('직접 추가 단어 삭제', `"${entry ? entry.word : '이 단어'}"를 단어장에서 삭제할까요?`, () => {
      if (state.customVocab) delete state.customVocab[id];
      state.savedVocabIds = state.savedVocabIds.filter(x => x !== id);
      if (state.mastery) delete state.mastery[id];
      buildVocabIndex();
      saveState();
      renderVocabTab();
      showToast('단어를 삭제했습니다.');
    });
    return;
  }
  const sb = e.target.closest('[data-action="quick-save-vocab"]');
  if (sb) {
    const id = sb.dataset.vocabId; const idx = state.savedVocabIds.indexOf(id);
    if (idx >= 0) state.savedVocabIds.splice(idx, 1); else state.savedVocabIds.push(id);
    saveState(); renderVocabTab(); return;
  }
  const card = e.target.closest('[data-vocab-id]');
  if (card) openVocabModal(card.dataset.vocabId, '');
});
document.querySelectorAll('.review-mode-btn').forEach(btn => btn.addEventListener('click', () => { reviewMode = btn.dataset.reviewMode; if (reviewMode === 'quiz') initQuiz(); renderReviewTab(); }));
document.getElementById('review-source').addEventListener('change', (e) => { reviewSource = e.target.value; flashcardIndex = 0; flashcardFlipped = false; initQuiz(); renderReviewTab(); });
document.getElementById('btn-fill-sample').addEventListener('click', () => {
  document.getElementById('custom-ref').value = '로마서 12:2';
  document.getElementById('custom-en').value = "Don't be conformed to this world, but be transformed by the renewing of your mind, so that you may prove what is the good, well-pleasing, and perfect will of God.";
  document.getElementById('custom-ko').value = '너희는 이 세대를 본받지 말고 오직 마음을 새롭게 함으로 변화를 받아 하나님의 선하시고 기뻐하시고 온전하신 뜻이 무엇인지 분별하도록 하라';
  document.getElementById('custom-grammar').value = 'be conformed (수동태) vs be transformed (근본적 변화), so that ~ may (목적절)';
});
document.getElementById('custom-verse-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const ref = document.getElementById('custom-ref').value.trim();
  const en = document.getElementById('custom-en').value.trim();
  const ko = document.getElementById('custom-ko').value.trim();
  const grammar = document.getElementById('custom-grammar').value.trim();
  const chunksRaw = (document.getElementById('custom-chunks')?.value || '').trim();
  const parsedChunks = chunksRaw ? chunksRaw.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const p = l.split('|'); return { en: (p[0] || '').trim(), ko: (p[1] || '').trim() }; }).filter(c => c.en) : [];
  if (!ref || !en || !ko) return;
  const id = `custom-${Date.now()}`;
  state.customPassages.unshift({ id, title: ref, enTitle: 'Custom Verse', category: '내 구절', focus: grammar ? '문법 메모 포함' : '직접 추가한 구절', verses: [{ id: `${id}-v1`, num: '절', en, ko, vocabIds: [], grammarTags: grammar ? [{ label: '사용자 문법 노트', tone: 'blue' }] : [], clauses: [], chunks: parsedChunks, grammarSegments: [], grammarNote: grammar }] });
  state.activeBookId = id; saveState(); e.target.reset(); showToast(`"${ref}" 추가됨`); renderAddTab();
});
document.getElementById('custom-list').addEventListener('click', (e) => {
  const ob = e.target.closest('[data-open-custom]');
  if (ob) { state.activeBookId = ob.dataset.openCustom; saveState(); switchTab('read'); return; }
  const db = e.target.closest('[data-delete-custom]');
  if (db) { const id = db.dataset.deleteCustom; openConfirm('커스텀 구절 삭제', '삭제할까요?', () => { state.customPassages = state.customPassages.filter(p => p.id !== id); if (state.activeBookId === id) state.activeBookId = 'genesis'; saveState(); renderAddTab(); }); }
});

// Export / Import / Contact / Reset
document.getElementById('btn-export-inline').addEventListener('click', exportDataJson);
document.getElementById('btn-export-modal').addEventListener('click', exportDataJson);
document.getElementById('input-import-inline').addEventListener('change', (e) => { handleImportFile(e.target.files[0]); e.target.value = ''; });
document.getElementById('input-import-modal').addEventListener('change', (e) => { handleImportFile(e.target.files[0]); e.target.value = ''; });
document.querySelectorAll('[data-open-contact]').forEach(btn => btn.addEventListener('click', () => openContactModal(btn.dataset.openContact)));
document.getElementById('btn-close-contact').addEventListener('click', closeContactModal);
document.getElementById('contact-modal').addEventListener('click', (e) => { if (e.target.id === 'contact-modal') closeContactModal(); });
document.getElementById('contact-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const cat = document.getElementById('contact-category').value;
  const subj = document.getElementById('contact-subject').value.trim();
  const body = document.getElementById('contact-body').value.trim();
  window.location.href = `mailto:${encodeURIComponent(CONTACT_EMAIL)}?subject=${encodeURIComponent(`[Bible Selah · ${cat}] ${subj}`)}&body=${encodeURIComponent(body)}`;
});
document.getElementById('btn-copy-email').addEventListener('click', () => copyTextFallback(CONTACT_EMAIL).then(() => showToast(`복사됨: ${CONTACT_EMAIL}`)));
document.getElementById('btn-reset-request').addEventListener('click', () => {
  openConfirm('학습 기록 초기화', '모든 학습 기록이 초기화됩니다.', () => {
    state = structuredClone(defaultState); openGrammarMap = {}; verseViewOverrides = {}; focusedVerseId = null; buildVocabIndex(); saveState(); applyThemeAndTypography(); navigateToBookChapter('genesis', 1);
    document.getElementById('settings-modal').classList.add('hidden'); document.getElementById('settings-modal').classList.remove('flex');
  });
});
document.getElementById('confirm-cancel').addEventListener('click', closeConfirm);
document.getElementById('confirm-ok').addEventListener('click', () => { const fn = pendingConfirmCallback; closeConfirm(); if (typeof fn === 'function') fn(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeVocabModal(); closeConfirm(); closeSearchModal();
    ['settings-modal', 'books-modal', 'contact-modal'].forEach(id => { const m = document.getElementById(id); m.classList.add('hidden'); m.classList.remove('flex'); });
    return;
  }
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  const anyModalOpen =
    !document.getElementById('vocab-modal').classList.contains('is-hidden') ||
    ['settings-modal', 'books-modal', 'contact-modal', 'confirm-modal', 'search-modal'].some(id => !document.getElementById(id).classList.contains('hidden'));

  if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !isTyping && !anyModalOpen)) {
    e.preventDefault();
    openSearchModal();
    return;
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    if (isTyping || anyModalOpen || state.activeTab !== 'read') return;
    navigateAdjacentChapter(e.key === 'ArrowLeft' ? -1 : 1);
  }
});

// INIT
applyThemeAndTypography();
initPwaSupport();
bootstrapData();
