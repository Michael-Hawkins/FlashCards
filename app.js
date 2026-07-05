"use strict";

/* ================= Storage ================= */

const STORAGE_KEY = "flashcards.decks.v1";
const TESTS_STORAGE_KEY = "flashcards.tests.v1";
const PROGRESS_STORAGE_KEY = "flashcards.progress.v1";
const DECK_PREFIX = "deck:";
const TEST_PREFIX = "test:";
// chrome.storage.sync allows ~8 KB per item; leave headroom for key + overhead
const SYNC_ITEM_MAX_BYTES = 7500;

// Present only when running as an installed extension. On a normal web page
// (GitHub Pages, file://) this is null and we fall back to localStorage.
const chromeStorage =
  typeof chrome !== "undefined" && chrome.storage && chrome.storage.sync
    ? chrome.storage
    : null;

const isOurKey = (key) =>
  key.startsWith(DECK_PREFIX) || key.startsWith(TEST_PREFIX) || key === PROGRESS_STORAGE_KEY;

async function loadDataAsync() {
  if (!chromeStorage) {
    const readLocal = (key) => {
      try {
        const raw = localStorage.getItem(key);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const readProgressLocal = () => {
      try {
        const raw = localStorage.getItem(PROGRESS_STORAGE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    };
    return {
      decks: readLocal(STORAGE_KEY),
      tests: readLocal(TESTS_STORAGE_KEY),
      progress: normalizeProgress(readProgressLocal()),
    };
  }

  // Items live either in sync (small enough to roam) or local (too big).
  // If an item somehow exists in both, the newer copy wins.
  const [syncItems, localItems] = await Promise.all([
    chromeStorage.sync.get(null),
    chromeStorage.local.get(null),
  ]);
  const byKey = {};
  for (const items of [localItems, syncItems]) {
    for (const [key, value] of Object.entries(items)) {
      if (!value || typeof value !== "object") continue;
      const isDeck = key.startsWith(DECK_PREFIX) && Array.isArray(value.cards);
      const isTest = key.startsWith(TEST_PREFIX) && Array.isArray(value.questions);
      const isProgress = key === PROGRESS_STORAGE_KEY;
      if (!isDeck && !isTest && !isProgress) continue;
      const existing = byKey[key];
      if (!existing || (value.updatedAt || 0) >= (existing.updatedAt || 0)) {
        byKey[key] = value;
      }
    }
  }
  // uid() starts with a base36 timestamp, so sorting by id = creation order
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  const entries = Object.entries(byKey);
  return {
    decks: entries.filter(([k]) => k.startsWith(DECK_PREFIX)).map(([, v]) => v).sort(byId),
    tests: entries.filter(([k]) => k.startsWith(TEST_PREFIX)).map(([, v]) => v).sort(byId),
    progress: normalizeProgress(byKey[PROGRESS_STORAGE_KEY]),
  };
}

function saveAll() {
  if (!chromeStorage) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(decks));
    localStorage.setItem(TESTS_STORAGE_KEY, JSON.stringify(tests));
    localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(progress));
    return;
  }
  saveAllToChrome().catch((err) => console.error("Failed to save:", err));
}

async function saveAllToChrome() {
  const entries = [
    ...decks.map((d) => [DECK_PREFIX + d.id, d]),
    ...tests.map((t) => [TEST_PREFIX + t.id, t]),
    [PROGRESS_STORAGE_KEY, progress],
  ];

  const syncSet = {};
  const localSet = {};
  let syncRemove = [];
  let localRemove = [];

  for (const [key, item] of entries) {
    item.updatedAt = Date.now();
    if (JSON.stringify(item).length + key.length <= SYNC_ITEM_MAX_BYTES) {
      syncSet[key] = item;
      localRemove.push(key);
    } else {
      localSet[key] = item;
      syncRemove.push(key);
    }
  }

  // Write new/updated items FIRST so closing the tab right after an edit
  // can't lose it; cleanup of deleted items happens afterwards. (Worst case
  // of an interrupted cleanup is a deleted item reappearing — recoverable —
  // whereas an unwritten edit would be gone for good.)
  try {
    if (Object.keys(syncSet).length) await chromeStorage.sync.set(syncSet);
  } catch {
    // Total sync quota (~100 KB) exceeded — keep these items on this device
    Object.assign(localSet, syncSet);
    const demoted = new Set(Object.keys(syncSet));
    localRemove = localRemove.filter((k) => !demoted.has(k));
    syncRemove.push(...demoted);
  }
  if (Object.keys(localSet).length) await chromeStorage.local.set(localSet);

  // Clean up items that were deleted in this session
  const validKeys = new Set(entries.map(([key]) => key));
  const [syncItems, localItems] = await Promise.all([
    chromeStorage.sync.get(null),
    chromeStorage.local.get(null),
  ]);
  for (const key of Object.keys(syncItems)) {
    if (isOurKey(key) && !validKeys.has(key)) syncRemove.push(key);
  }
  for (const key of Object.keys(localItems)) {
    if (isOurKey(key) && !validKeys.has(key)) localRemove.push(key);
  }

  if (syncRemove.length) await chromeStorage.sync.remove([...new Set(syncRemove)]);
  if (localRemove.length) await chromeStorage.local.remove([...new Set(localRemove)]);
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function cardSignature(front, back) {
  const normalize = (value) => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
  return `${normalize(front)}\x1f${normalize(back)}`;
}

function cardSignatureFromCard(card) {
  return cardSignature(card.front, card.back);
}

function hasDuplicateCard(deck, front, back, exceptId = null) {
  const signature = cardSignature(front, back);
  return deck.cards.some((card) => card.id !== exceptId && cardSignatureFromCard(card) === signature);
}

function uniqueCards(cards, existingCards = []) {
  const seen = new Set(existingCards.map(cardSignatureFromCard));
  const unique = [];
  let skipped = 0;

  for (const card of cards) {
    const signature = cardSignatureFromCard(card);
    if (seen.has(signature)) {
      skipped++;
      continue;
    }
    seen.add(signature);
    unique.push(card);
  }

  return { cards: unique, skipped };
}

const SRS_MIN_EASE = 1.3;
const SRS_MAX_EASE = 4;
const SRS_DEFAULT_EASE = 2.3;
const SRS_MAX_INTERVAL_DAYS = 36500;
const RECENT_ACTIVITY_LIMIT = 20;
const RECENT_ACTIVITY_DISPLAY_LIMIT = 6;
const DECK_COLOR_OPTIONS = [
  { name: "Indigo", value: "#6366f1" },
  { name: "Sky", value: "#0284c7" },
  { name: "Teal", value: "#0f766e" },
  { name: "Green", value: "#16a34a" },
  { name: "Amber", value: "#d97706" },
  { name: "Rose", value: "#e11d48" },
  { name: "Violet", value: "#8b5cf6" },
  { name: "Slate", value: "#475569" },
];

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function validTimestamp(value) {
  return Number.isFinite(value) && value > 0;
}

function cleanSrsFields(source) {
  const fields = {};
  const interval = Number(source.srsIntervalDays);
  const dueAt = Number(source.srsDueAt);
  const ease = Number(source.srsEase);
  const reviewCount = Number(source.srsReviewCount);
  const lastReviewedAt = Number(source.srsLastReviewedAt);

  if (Number.isFinite(interval) && interval >= 1) {
    fields.srsIntervalDays = clampNumber(Math.round(interval), 1, SRS_MAX_INTERVAL_DAYS);
  }
  if (validTimestamp(dueAt)) fields.srsDueAt = dueAt;
  if (Number.isFinite(ease) && ease >= SRS_MIN_EASE && ease <= SRS_MAX_EASE) {
    fields.srsEase = Number(ease.toFixed(2));
  }
  if (Number.isFinite(reviewCount) && reviewCount >= 0) {
    fields.srsReviewCount = Math.floor(reviewCount);
  }
  if (validTimestamp(lastReviewedAt)) fields.srsLastReviewedAt = lastReviewedAt;

  return fields;
}

function cleanDeckColor(value) {
  const color = String(value || "").trim().toLowerCase();
  const hex = color.startsWith("#") ? color.slice(1) : color;
  return /^[0-9a-f]{6}$/.test(hex) ? `#${hex}` : "";
}

function deckColorForDeck(deck) {
  const saved = cleanDeckColor(deck.color);
  if (saved) return saved;

  const seed = String(deck.id || deck.name || "");
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % DECK_COLOR_OPTIONS.length;
  return DECK_COLOR_OPTIONS[index].value;
}

function hexToRgb(hex) {
  const clean = cleanDeckColor(hex) || DECK_COLOR_OPTIONS[0].value;
  return {
    r: parseInt(clean.slice(1, 3), 16),
    g: parseInt(clean.slice(3, 5), 16),
    b: parseInt(clean.slice(5, 7), 16),
  };
}

function applyDeckAccent(el, deck) {
  const color = deckColorForDeck(deck);
  const rgb = hexToRgb(color);
  el.style.setProperty("--deck-accent", color);
  el.style.setProperty("--deck-accent-soft", `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.12)`);
  el.style.setProperty("--deck-accent-border", `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.42)`);
}

function isCardDue(card, now = Date.now()) {
  return !validTimestamp(Number(card.srsDueAt)) || Number(card.srsDueAt) <= now;
}

function dueCards(deck, now = Date.now()) {
  return deck.cards.filter((card) => isCardDue(card, now));
}

function startOfLocalDay(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function dueDateLabel(ts, now = Date.now()) {
  if (!validTimestamp(Number(ts))) return "Due today";
  const dayDiff = Math.round((startOfLocalDay(Number(ts)) - startOfLocalDay(now)) / DAY_MS);
  if (dayDiff <= 0) return "Due today";
  if (dayDiff === 1) return "Due tomorrow";
  return `Due ${new Date(Number(ts)).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

function cardSrsSummary(card, now = Date.now()) {
  const reviewCount = Number.isFinite(Number(card.srsReviewCount)) ? Math.max(0, Math.floor(Number(card.srsReviewCount))) : 0;
  const parts = [
    `${reviewCount} review${reviewCount === 1 ? "" : "s"}`,
    validTimestamp(Number(card.srsLastReviewedAt)) ? `Last ${timeAgoLabel(Number(card.srsLastReviewedAt)).toLowerCase()}` : "Never reviewed",
    dueDateLabel(card.srsDueAt, now),
  ];
  if (Number.isFinite(Number(card.srsIntervalDays)) && Number(card.srsIntervalDays) >= 1) {
    parts.push(`${Math.round(Number(card.srsIntervalDays))}d interval`);
  }
  return parts.join(" · ");
}

function scheduleCard(card, grade, now = Date.now()) {
  const priorInterval = Number.isFinite(Number(card.srsIntervalDays))
    ? clampNumber(Math.round(Number(card.srsIntervalDays)), 1, SRS_MAX_INTERVAL_DAYS)
    : 0;
  const priorEase = Number.isFinite(Number(card.srsEase))
    ? clampNumber(Number(card.srsEase), SRS_MIN_EASE, SRS_MAX_EASE)
    : SRS_DEFAULT_EASE;
  const priorReviews = Number.isFinite(Number(card.srsReviewCount))
    ? Math.max(0, Math.floor(Number(card.srsReviewCount)))
    : 0;

  let intervalDays;
  let ease = priorEase;

  if (grade === "again") {
    intervalDays = 1;
    ease = Math.max(SRS_MIN_EASE, priorEase - 0.25);
  } else if (grade === "hard") {
    intervalDays = priorReviews === 0 ? 1 : Math.ceil(Math.max(1, priorInterval) * 1.4);
    ease = Math.max(SRS_MIN_EASE, priorEase - 0.1);
  } else if (grade === "easy") {
    intervalDays = priorReviews === 0 ? 4 : Math.ceil(Math.max(1, priorInterval) * (priorEase + 0.6));
    ease = Math.min(SRS_MAX_EASE, priorEase + 0.15);
  } else {
    intervalDays = priorReviews === 0 ? 3 : Math.ceil(Math.max(1, priorInterval) * priorEase);
  }

  intervalDays = clampNumber(intervalDays, 1, SRS_MAX_INTERVAL_DAYS);
  card.srsIntervalDays = intervalDays;
  card.srsEase = Number(ease.toFixed(2));
  card.srsReviewCount = priorReviews + 1;
  card.srsLastReviewedAt = now;
  card.srsDueAt = now + intervalDays * DAY_MS;
  return card;
}

function isLocalDateKey(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function localDateKey(ts = Date.now()) {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function localDateOrdinal(dateKey) {
  if (!isLocalDateKey(dateKey)) return 0;
  const [year, month, day] = dateKey.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

function localDateFromKey(dateKey) {
  if (!isLocalDateKey(dateKey)) return null;
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function cleanActivityItem(item) {
  if (!item || typeof item !== "object") return null;
  const timestamp = Number(item.timestamp);
  if (!validTimestamp(timestamp)) return null;
  const kind = ["deck-study", "due-review", "test"].includes(item.kind) ? item.kind : "deck-study";
  const title = typeof item.title === "string" && item.title.trim()
    ? item.title.trim().slice(0, 80)
    : kind === "test" ? "Practice test" : "Deck";
  const action = typeof item.action === "string" && item.action.trim()
    ? item.action.trim().slice(0, 60)
    : kind === "test" ? "Completed test" : "Studied";
  return {
    id: typeof item.id === "string" && item.id ? item.id : uid(),
    kind,
    title,
    action,
    timestamp,
    ...(typeof item.deckId === "string" && item.deckId ? { deckId: item.deckId } : {}),
    ...(typeof item.testId === "string" && item.testId ? { testId: item.testId } : {}),
  };
}

function normalizeProgress(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const currentStreak = Math.max(0, Math.floor(Number(source.currentStreak) || 0));
  const bestStreak = Math.max(currentStreak, Math.max(0, Math.floor(Number(source.bestStreak) || 0)));
  const recentActivity = Array.isArray(source.recentActivity)
    ? source.recentActivity.map(cleanActivityItem).filter(Boolean)
    : [];
  recentActivity.sort((a, b) => b.timestamp - a.timestamp);

  return {
    currentStreak,
    bestStreak,
    lastStudyDate: isLocalDateKey(source.lastStudyDate) ? source.lastStudyDate : "",
    recentActivity: recentActivity.slice(0, RECENT_ACTIVITY_LIMIT),
    ...(validTimestamp(Number(source.updatedAt)) ? { updatedAt: Number(source.updatedAt) } : {}),
  };
}

function markStudyDay(now = Date.now()) {
  const today = localDateKey(now);
  if (progress.lastStudyDate === today) {
    progress.currentStreak = Math.max(1, progress.currentStreak);
    progress.bestStreak = Math.max(progress.bestStreak, progress.currentStreak);
    return;
  }

  const gap = isLocalDateKey(progress.lastStudyDate)
    ? localDateOrdinal(today) - localDateOrdinal(progress.lastStudyDate)
    : 0;
  progress.currentStreak = gap === 1 ? progress.currentStreak + 1 : 1;
  progress.bestStreak = Math.max(progress.bestStreak, progress.currentStreak);
  progress.lastStudyDate = today;
}

function addRecentActivity(activity, now = Date.now()) {
  const entry = cleanActivityItem({
    ...activity,
    timestamp: now,
  });
  if (!entry) return;

  const entryDate = localDateKey(entry.timestamp);
  const existingIndex = progress.recentActivity.findIndex((item) =>
    item.kind === entry.kind &&
    (item.deckId || "") === (entry.deckId || "") &&
    (item.testId || "") === (entry.testId || "") &&
    localDateKey(item.timestamp) === entryDate);

  if (existingIndex >= 0) {
    entry.id = progress.recentActivity[existingIndex].id;
    progress.recentActivity.splice(existingIndex, 1);
  }

  progress.recentActivity.unshift(entry);
  progress.recentActivity = progress.recentActivity
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, RECENT_ACTIVITY_LIMIT);
}

function recordStudyProgress(activity, now = Date.now()) {
  progress = normalizeProgress(progress);
  markStudyDay(now);
  addRecentActivity(activity, now);
}

function formatDayCount(days) {
  return `${days} day${days === 1 ? "" : "s"}`;
}

function activeCurrentStreak(now = Date.now()) {
  if (!isLocalDateKey(progress.lastStudyDate)) return 0;
  const gap = localDateOrdinal(localDateKey(now)) - localDateOrdinal(progress.lastStudyDate);
  return gap <= 1 ? progress.currentStreak : 0;
}

function activityDateLabel(ts, now = Date.now()) {
  const diff = localDateOrdinal(localDateKey(now)) - localDateOrdinal(localDateKey(ts));
  if (diff <= 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff <= 6) return `${diff} days ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function sentenceDateLabel(ts) {
  const label = activityDateLabel(ts);
  if (label === "Today") return "today";
  if (label === "Yesterday") return "yesterday";
  return label;
}

function studyDateLabel(dateKey) {
  const date = localDateFromKey(dateKey);
  return date ? activityDateLabel(date.getTime()) : "Not yet";
}

function activityTitle(item) {
  if (item.deckId) {
    const deck = decks.find((d) => d.id === item.deckId);
    if (deck) return deck.name;
  }
  if (item.testId) {
    const test = tests.find((t) => t.id === item.testId);
    if (test) return test.name;
  }
  return item.title;
}

function renderProgress() {
  progress = normalizeProgress(progress);
  $("current-streak").textContent = formatDayCount(activeCurrentStreak());
  $("best-streak").textContent = formatDayCount(progress.bestStreak);
  $("last-study-date").textContent = studyDateLabel(progress.lastStudyDate);

  const list = $("recent-activity-list");
  list.innerHTML = "";
  const recent = progress.recentActivity.slice(0, RECENT_ACTIVITY_DISPLAY_LIMIT);
  $("no-activity-msg").classList.toggle("hidden", recent.length > 0);

  for (const item of recent) {
    const li = document.createElement("li");
    li.className = "activity-item";

    const title = document.createElement("strong");
    title.textContent = activityTitle(item);

    const meta = document.createElement("span");
    meta.textContent = `${item.action} ${sentenceDateLabel(item.timestamp)}`;

    li.append(title, meta);
    list.appendChild(li);
  }
}

// Fill `el` with `text`, wrapping case-insensitive matches of `query` in <mark>.
// Built from text nodes, so card content can never be interpreted as HTML.
function setHighlightedText(el, text, query) {
  el.textContent = "";
  if (!query) { el.textContent = text; return; }
  const lower = text.toLowerCase();
  let pos = 0;
  for (;;) {
    const idx = lower.indexOf(query, pos);
    if (idx === -1) {
      el.appendChild(document.createTextNode(text.slice(pos)));
      return;
    }
    if (idx > pos) el.appendChild(document.createTextNode(text.slice(pos, idx)));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(idx, idx + query.length);
    el.appendChild(mark);
    pos = idx + query.length;
  }
}

/* ================= State ================= */

let decks = [];                   // [{ id, name, cards: [{ id, front, back }] }] — filled by init
let tests = [];                   // [{ id, name, questions: [{ id, prompt, choices: [..], correct }] }]
let progress = normalizeProgress(null);
let currentDeckId = null;
let currentTestId = null;
let editingCardId = null;
let editingQuestionId = null;
let cardSearchQuery = "";
let questionSearchQuery = "";
let starFilterOn = false;
let categoryFilter = "";

// Study session state
let studyOrder = [];
let studyIndex = 0;
let studyMode = "normal";

// Quiz session state
let quizOrder = [];
let quizIndex = 0;
let quizScore = 0;
let quizAnswered = false;
let quizAnsweredCount = 0;
let quizTimerId = null;
let quizEndsAt = 0;
let quizTimedOut = false;
let quizExam = false;        // exam mode: no feedback until the end
let quizResponses = {};      // question id -> original index of the picked choice
let quizMissedIds = [];      // question ids gotten wrong or left unanswered last attempt
// True for a session started via "Retake Missed" — these are practice drills
// on a subset the learner already got wrong, not a real attempt at the test,
// so they must not distort the test's Attempts/Best/Average stats.
let quizIsMissedRetake = false;
// Display position -> original choice index for the current question
// (choices are shown in a fresh random order every time a question renders)
let quizChoiceMap = [];

/* ================= Element refs ================= */

const $ = (id) => document.getElementById(id);

const deckView = $("deck-view");
const cardsView = $("cards-view");
const csvHelpView = $("csv-help-view");
const studyView = $("study-view");
const testView = $("test-view");
const quizView = $("quiz-view");
const backBtn = $("back-btn");

const views = { decks: deckView, cards: cardsView, csvHelp: csvHelpView, study: studyView, test: testView, quiz: quizView };

function showView(name) {
  Object.values(views).forEach((v) => v.classList.add("hidden"));
  views[name].classList.remove("hidden");
  backBtn.classList.toggle("hidden", name === "decks");
}

function currentDeck() {
  return decks.find((d) => d.id === currentDeckId) || null;
}

/* ================= Undo toast ================= */

const UNDO_TOAST_MS = 5000;
let undoToastTimerId = null;
let pendingUndo = null; // the restore function for whatever is currently undoable

// Shows a dismissable "X deleted — Undo" toast for a single-item delete.
// A new call replaces any toast already showing (its item stays deleted).
function showUndoToast(message, restoreFn) {
  clearTimeout(undoToastTimerId);
  pendingUndo = restoreFn;
  $("undo-toast-msg").textContent = message;
  $("undo-toast").classList.remove("hidden");
  undoToastTimerId = setTimeout(hideUndoToast, UNDO_TOAST_MS);
}

function hideUndoToast() {
  clearTimeout(undoToastTimerId);
  undoToastTimerId = null;
  pendingUndo = null;
  $("undo-toast").classList.add("hidden");
}

$("undo-toast-btn").addEventListener("click", () => {
  const restore = pendingUndo;
  hideUndoToast();
  if (restore) restore();
});

function currentTest() {
  return tests.find((t) => t.id === currentTestId) || null;
}

/* ================= Backup reminder ================= */

const LAST_BACKUP_KEY = "flashcards.lastBackup.v1";
const BACKUP_SNOOZE_KEY = "flashcards.backupSnooze.v1";
const BACKUP_MIN_ITEMS = 10;      // don't nag people with tiny collections
const BACKUP_STALE_DAYS = 14;
const BACKUP_SNOOZE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function renderBackupHint() {
  const el = $("backup-hint");
  const itemCount =
    decks.reduce((n, d) => n + d.cards.length, 0) +
    tests.reduce((n, t) => n + t.questions.length, 0);
  const last = Number(localStorage.getItem(LAST_BACKUP_KEY)) || 0;
  const snoozedAt = Number(localStorage.getItem(BACKUP_SNOOZE_KEY)) || 0;
  const now = Date.now();

  const stale = !last || now - last > BACKUP_STALE_DAYS * DAY_MS;
  const snoozed = snoozedAt && now - snoozedAt < BACKUP_SNOOZE_DAYS * DAY_MS;
  const show = itemCount >= BACKUP_MIN_ITEMS && stale && !snoozed;

  el.classList.toggle("hidden", !show);
  if (!show) return;

  const days = Math.floor((now - last) / DAY_MS);
  const ago = !last ? "never" : days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  $("backup-hint-text").textContent =
    `💾 Last backup: ${ago}. Your ${itemCount} cards & questions live only in this browser — export a copy to keep them safe.`;
}

$("backup-now-btn").addEventListener("click", () => $("export-all-btn").click());

$("backup-later-btn").addEventListener("click", () => {
  localStorage.setItem(BACKUP_SNOOZE_KEY, String(Date.now()));
  renderBackupHint();
});

/* ================= Deck list view ================= */

function renderDecks() {
  renderBackupHint();
  renderProgress();
  const list = $("deck-list");
  list.innerHTML = "";
  $("no-decks-msg").classList.toggle("hidden", decks.length > 0);
  const now = Date.now();

  for (const deck of decks) {
    const dueCount = dueCards(deck, now).length;
    const el = document.createElement("div");
    el.className = "deck-card";
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    applyDeckAccent(el, deck);

    const title = document.createElement("h3");
    title.textContent = deck.name;

    const meta = document.createElement("span");
    meta.className = "deck-meta";
    meta.textContent =
      `${deck.cards.length} card${deck.cards.length === 1 ? "" : "s"} · ${dueCount} due`;

    const dueBtn = document.createElement("button");
    dueBtn.type = "button";
    dueBtn.className = "btn btn-primary btn-small deck-review-btn";
    dueBtn.textContent = `Review Due (${dueCount})`;
    dueBtn.disabled = dueCount === 0;
    dueBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      startDueStudy(deck.id);
    });
    dueBtn.addEventListener("keydown", (e) => e.stopPropagation());

    el.append(title, meta, dueBtn);
    const open = () => openDeck(deck.id);
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => {
      if (e.target !== el) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); }
    });
    list.appendChild(el);
  }
}

$("new-deck-btn").addEventListener("click", () => {
  $("new-deck-form").classList.remove("hidden");
  $("new-deck-name").focus();
});

$("cancel-deck-btn").addEventListener("click", () => {
  $("new-deck-form").classList.add("hidden");
  $("new-deck-form").reset();
});

$("new-deck-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("new-deck-name").value.trim();
  if (!name) return;
  const deck = { id: uid(), name, cards: [] };
  decks.push(deck);
  saveAll();
  $("new-deck-form").reset();
  $("new-deck-form").classList.add("hidden");
  openDeck(deck.id);
});

/* ================= CSV help view ================= */

const CSV_BASIC_TEMPLATE = "Front,Back\r\nHello,Hola\r\n";
const CSV_CATEGORY_TEMPLATE = "Front,Back,Category\r\nHello,Hola,Greetings\r\n";

function downloadCSVTemplate(content, filename) {
  downloadFile(String.fromCharCode(0xfeff) + content, filename, "text/csv");
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back for extension/local contexts where clipboard permission is blocked.
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  return copied;
}

$("csv-help-btn").addEventListener("click", () => showView("csvHelp"));
$("csv-help-back-btn").addEventListener("click", () => showView("decks"));

$("download-basic-template-btn").addEventListener("click", () => {
  downloadCSVTemplate(CSV_BASIC_TEMPLATE, "flashcards-basic-template.csv");
});

$("download-category-template-btn").addEventListener("click", () => {
  downloadCSVTemplate(CSV_CATEGORY_TEMPLATE, "flashcards-category-template.csv");
});

$("copy-ai-prompt-btn").addEventListener("click", async () => {
  const btn = $("copy-ai-prompt-btn");
  const original = btn.textContent;
  try {
    const copied = await copyTextToClipboard($("ai-csv-prompt").textContent);
    btn.textContent = copied ? "Copied" : "Copy failed";
  } catch {
    btn.textContent = "Copy failed";
  }
  setTimeout(() => { btn.textContent = original; }, 1400);
});

/* ================= Deck detail view ================= */

function openDeck(id) {
  currentDeckId = id;
  cancelCardEdit();
  cardSearchQuery = "";
  starFilterOn = false;
  categoryFilter = "";
  $("card-search").value = "";
  $("star-filter").checked = false;
  renderCards();
  showView("cards");
}

function deckCategories(deck) {
  return [...new Set(deck.cards.map((c) => c.category).filter(Boolean))].sort();
}

function cardReviewCount(card) {
  return Number.isFinite(Number(card.srsReviewCount))
    ? Math.max(0, Math.floor(Number(card.srsReviewCount)))
    : 0;
}

function renderDeckStats(deck, now = Date.now()) {
  const total = deck.cards.length;
  const due = dueCards(deck, now).length;
  const reviewed = deck.cards.filter((card) => cardReviewCount(card) > 0).length;
  const totalReviews = deck.cards.reduce((sum, card) => sum + cardReviewCount(card), 0);
  const recentReview = deck.cards.reduce((latest, card) => {
    const ts = Number(card.srsLastReviewedAt);
    return validTimestamp(ts) && ts > latest ? ts : latest;
  }, 0);
  const avgReviews = total > 0 ? totalReviews / total : 0;

  $("deck-stat-total").textContent = total.toLocaleString();
  $("deck-stat-due").textContent = due.toLocaleString();
  $("deck-stat-reviewed").textContent = reviewed.toLocaleString();
  $("deck-stat-never").textContent = Math.max(0, total - reviewed).toLocaleString();
  $("deck-stat-avg").textContent = avgReviews === 0
    ? "0"
    : avgReviews < 10 ? avgReviews.toFixed(1) : Math.round(avgReviews).toLocaleString();
  $("deck-stat-recent").textContent = recentReview ? activityDateLabel(recentReview, now) : "Never";
}

function renderDeckColorSwatches(deck) {
  const wrap = $("deck-color-swatches");
  wrap.innerHTML = "";
  const current = deckColorForDeck(deck);
  $("deck-hex-input").value = current;

  for (const option of DECK_COLOR_OPTIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "color-swatch";
    btn.title = option.name;
    btn.setAttribute("aria-label", `Set deck color to ${option.name}`);
    btn.style.backgroundColor = option.value;
    btn.classList.toggle("selected", current === option.value);
    btn.addEventListener("click", () => {
      deck.color = option.value;
      saveAll();
      renderCards();
      renderDecks();
    });
    wrap.appendChild(btn);
  }
}

function renderTestColorSwatches(test) {
  const wrap = $("test-color-swatches");
  wrap.innerHTML = "";
  const current = deckColorForDeck(test);
  $("test-hex-input").value = current;

  for (const option of DECK_COLOR_OPTIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "color-swatch";
    btn.title = option.name;
    btn.setAttribute("aria-label", `Set test color to ${option.name}`);
    btn.style.backgroundColor = option.value;
    btn.classList.toggle("selected", current === option.value);
    btn.addEventListener("click", () => {
      test.color = option.value;
      saveAll();
      renderQuestions();
      renderTests();
    });
    wrap.appendChild(btn);
  }
}

$("deck-hex-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const deck = currentDeck();
  if (!deck) return;

  const color = cleanDeckColor($("deck-hex-input").value);
  if (!color) {
    alert("Enter a valid 6-digit hex color, like #6366f1.");
    $("deck-hex-input").focus();
    return;
  }

  deck.color = color;
  saveAll();
  renderCards();
  renderDecks();
});

$("test-hex-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const test = currentTest();
  if (!test) return;

  const color = cleanDeckColor($("test-hex-input").value);
  if (!color) {
    alert("Enter a valid 6-digit hex color, like #6366f1.");
    $("test-hex-input").focus();
    return;
  }

  test.color = color;
  saveAll();
  renderQuestions();
  renderTests();
});

function renderCards() {
  const deck = currentDeck();
  if (!deck) { showView("decks"); renderDecks(); return; }
  applyDeckAccent(cardsView, deck);

  const categories = deckCategories(deck);
  if (categoryFilter && !categories.includes(categoryFilter)) categoryFilter = "";

  // Category dropdown + autocomplete suggestions for the card form
  const catSelect = $("category-filter");
  catSelect.classList.toggle("hidden", categories.length === 0);
  catSelect.innerHTML = "";
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "🏷 All categories";
  catSelect.appendChild(allOpt);
  for (const cat of categories) {
    const opt = document.createElement("option");
    opt.value = cat;
    opt.textContent = cat;
    catSelect.appendChild(opt);
  }
  catSelect.value = categoryFilter;
  const datalist = $("category-list");
  datalist.innerHTML = "";
  for (const cat of categories) {
    const opt = document.createElement("option");
    opt.value = cat;
    datalist.appendChild(opt);
  }

  const query = cardSearchQuery.trim().toLowerCase();
  const filtering = !!query || starFilterOn || !!categoryFilter;
  const now = Date.now();
  renderDeckStats(deck, now);
  renderDeckColorSwatches(deck);
  const visible = deck.cards.filter((c) =>
    (!starFilterOn || c.starred) &&
    (!categoryFilter || c.category === categoryFilter) &&
    (!query || c.front.toLowerCase().includes(query) || c.back.toLowerCase().includes(query)));

  const starredCount = deck.cards.filter((c) => c.starred).length;
  $("study-starred-btn").classList.toggle("hidden", starredCount === 0);
  $("study-starred-btn").textContent = `★ Study Starred (${starredCount})`;

  // With a category selected, Study narrows to that category
  const studyPool = categoryFilter
    ? deck.cards.filter((c) => c.category === categoryFilter)
    : deck.cards;
  $("study-btn").textContent = categoryFilter ? `▶ Study (${categoryFilter})` : "▶ Study";
  $("study-btn").disabled = studyPool.length === 0;
  const dueCount = dueCards(deck, now).length;
  $("review-due-btn").textContent = `Review Due (${dueCount})`;
  $("review-due-btn").disabled = dueCount === 0;

  $("deck-title").textContent = deck.name;
  $("card-count").textContent = filtering
    ? `${visible.length} of ${deck.cards.length} card${deck.cards.length === 1 ? "" : "s"} match`
    : `${deck.cards.length} card${deck.cards.length === 1 ? "" : "s"} in this deck`;
  $("no-cards-msg").textContent = deck.cards.length === 0
    ? "This deck has no cards yet. Add one above!"
    : "No cards match your filters.";
  $("no-cards-msg").classList.toggle("hidden", visible.length > 0);
  document.querySelector("#cards-view .search-row").classList.toggle("hidden", deck.cards.length === 0);

  const list = $("card-list");
  list.innerHTML = "";

  for (const card of visible) {
    const li = document.createElement("li");
    li.className = "card-row";

    const text = document.createElement("div");
    text.className = "card-text";

    if (card.category) {
      const chip = document.createElement("span");
      chip.className = "card-cat-chip";
      chip.textContent = card.category;
      text.appendChild(chip);
    }

    const frontWrap = document.createElement("div");
    const frontLabel = document.createElement("span");
    frontLabel.className = "side-label";
    frontLabel.textContent = "FRONT";
    const frontP = document.createElement("p");
    setHighlightedText(frontP, card.front, query);
    frontWrap.append(frontLabel, frontP);

    const backWrap = document.createElement("div");
    const backLabel = document.createElement("span");
    backLabel.className = "side-label";
    backLabel.textContent = "BACK";
    const backP = document.createElement("p");
    setHighlightedText(backP, card.back, query);
    backWrap.append(backLabel, backP);

    text.append(frontWrap, backWrap);

    const srsMeta = document.createElement("span");
    srsMeta.className = "card-srs-meta" + (isCardDue(card, now) ? " due" : "");
    srsMeta.textContent = cardSrsSummary(card, now);
    text.appendChild(srsMeta);

    const actions = document.createElement("div");
    actions.className = "card-actions";

    const starBtn = document.createElement("button");
    starBtn.className = "star-toggle" + (card.starred ? " on" : "");
    starBtn.textContent = card.starred ? "★" : "☆";
    starBtn.title = card.starred ? "Unstar" : "Star as difficult";
    starBtn.addEventListener("click", () => {
      card.starred = !card.starred;
      saveAll();
      renderCards();
    });

    const editBtn = document.createElement("button");
    editBtn.className = "btn btn-ghost btn-small";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => startCardEdit(card.id));

    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-danger btn-small";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      const removedIndex = deck.cards.findIndex((c) => c.id === card.id);
      deck.cards.splice(removedIndex, 1);
      if (editingCardId === card.id) cancelCardEdit();
      saveAll();
      renderCards();
      showUndoToast("Card deleted.", () => {
        if (hasDuplicateCard(deck, card.front, card.back)) {
          alert("That card was not restored because it already exists in this deck.");
          return;
        }
        deck.cards.splice(removedIndex, 0, card);
        saveAll();
        renderCards();
      });
    });

    actions.append(starBtn, editBtn, delBtn);
    li.append(text, actions);
    list.appendChild(li);
  }
}

$("card-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const deck = currentDeck();
  if (!deck) return;

  const front = $("card-front").value.trim();
  const back = $("card-back").value.trim();
  const category = $("card-category").value.trim().slice(0, 40);
  if (!front || !back) return;

  if (hasDuplicateCard(deck, front, back, editingCardId)) {
    alert("That card already exists in this deck.");
    return;
  }

  if (editingCardId) {
    const card = deck.cards.find((c) => c.id === editingCardId);
    if (card) {
      card.front = front;
      card.back = back;
      if (category) card.category = category;
      else delete card.category;
    }
    cancelCardEdit();
  } else {
    deck.cards.push({ id: uid(), front, back, ...(category ? { category } : {}) });
    $("card-form").reset();
    // Keep the category between adds — users typically enter a run of
    // cards for the same topic before switching
    $("card-category").value = category;
    $("card-front").focus();
  }
  saveAll();
  renderCards();
});

function startCardEdit(cardId) {
  const deck = currentDeck();
  const card = deck && deck.cards.find((c) => c.id === cardId);
  if (!card) return;
  editingCardId = cardId;
  $("card-front").value = card.front;
  $("card-back").value = card.back;
  $("card-category").value = card.category || "";
  $("card-form-title").textContent = "Edit card";
  $("card-save-btn").textContent = "Save Changes";
  $("card-cancel-btn").classList.remove("hidden");
  $("card-front").focus();
}

function cancelCardEdit() {
  editingCardId = null;
  $("card-form").reset();
  $("card-form-title").textContent = "Add a card";
  $("card-save-btn").textContent = "Add Card";
  $("card-cancel-btn").classList.add("hidden");
}

$("card-cancel-btn").addEventListener("click", cancelCardEdit);

$("card-search").addEventListener("input", (e) => {
  cardSearchQuery = e.target.value;
  renderCards();
});

$("card-search").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && e.target.value) {
    e.stopPropagation();
    e.target.value = "";
    cardSearchQuery = "";
    renderCards();
  }
});

$("star-filter").addEventListener("change", (e) => {
  starFilterOn = e.target.checked;
  renderCards();
});

$("rename-deck-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  const name = prompt("Rename deck:", deck.name);
  if (name && name.trim()) {
    deck.name = name.trim();
    saveAll();
    renderCards();
  }
});

// Classify an answer so distractors can be drawn from the same kind:
// a numeric answer should get numeric wrong answers, not words.
function classifyAnswer(s) {
  const t = s.trim();
  const compact = t.replace(/[,\s]/g, "");
  if (/^[+-]?\d+(\.\d+)?%?$/.test(compact)) {
    return { kind: "number", digits: compact.replace(/\D/g, "").length };
  }
  return {
    kind: "text",
    words: t.split(/\s+/).length,
    caps: /^[A-Z]/.test(t),
    len: t.length,
  };
}

// Higher = more plausible as a wrong answer for `card`. Same-kind always
// beats cross-kind; same category is a strong signal of topical closeness;
// within a kind, similar shape scores higher. A little jitter keeps
// repeated conversions from picking identical distractors.
function scoreDistractor(card, candidate) {
  const a = classifyAnswer(card.back);
  const b = classifyAnswer(candidate.back);
  let score = 0;
  if (a.kind === b.kind) {
    score += 100;
    if (a.kind === "number") {
      if (a.digits === b.digits) score += 30;
    } else {
      if (a.words === b.words) score += 15;
      if (a.caps === b.caps) score += 10;
      score += (Math.min(a.len, b.len) / Math.max(a.len, b.len)) * 10;
    }
  }
  if (card.category && candidate.category && card.category === candidate.category) {
    score += 40;
  }
  return score + Math.random() * 8;
}

$("deck-to-test-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  if (deck.cards.length < 2) {
    alert("This deck needs at least 2 cards to make a test (wrong answers are pulled from the other cards).");
    return;
  }

  const questions = [];
  let skipped = 0;
  for (const card of deck.cards) {
    // Wrong answers come from OTHER cards' backs in this deck; dedupe and
    // drop any that happen to equal this card's correct answer.
    const seen = new Set();
    const distractorPool = [];
    for (const other of deck.cards) {
      if (other.id === card.id) continue;
      if (other.back.trim() === "" || other.back === card.back || seen.has(other.back)) continue;
      seen.add(other.back);
      distractorPool.push({ back: other.back, category: other.category });
    }
    if (distractorPool.length === 0) { skipped++; continue; }
    const distractors = distractorPool
      .map((cand) => ({ back: cand.back, score: scoreDistractor(card, cand) }))
      .sort((x, y) => y.score - x.score)
      .slice(0, 3)
      .map((d) => d.back);
    questions.push({
      id: uid(),
      prompt: card.front,
      choices: [card.back, ...distractors],
      correct: 0, // stored order is tidy; positions are shuffled at display time
    });
  }

  if (questions.length === 0) {
    alert("Couldn't create any questions — every card in this deck has the same answer.");
    return;
  }

  const test = { id: uid(), name: `${deck.name} Test`, shuffleQuestions: true, questions };
  tests.push(test);
  saveAll();
  if (skipped > 0) {
    alert(`Created "${test.name}" with ${questions.length} questions. ${skipped} card${skipped === 1 ? " was" : "s were"} skipped (no distinct wrong answers available).`);
  }
  renderTests();
  openTest(test.id);
});

$("delete-deck-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  if (!confirm(`Delete deck "${deck.name}" and all ${deck.cards.length} of its cards? This cannot be undone.`)) return;
  decks = decks.filter((d) => d.id !== deck.id);
  currentDeckId = null;
  saveAll();
  renderDecks();
  showView("decks");
});

/* ================= Pomodoro (study mode) ================= */

const POMODORO_KEY = "flashcards.pomodoro.v1";

// Device-level study preference, not deck data — deliberately kept out of
// exports so shared decks don't carry someone else's work rhythm.
function loadPomoSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(POMODORO_KEY)) || {};
    return {
      enabled: s.enabled === true,
      focusMinutes: Number.isFinite(s.focusMinutes) ? Math.min(120, Math.max(1, s.focusMinutes)) : 25,
      breakMinutes: Number.isFinite(s.breakMinutes) ? Math.min(60, Math.max(1, s.breakMinutes)) : 5,
    };
  } catch {
    return { enabled: false, focusMinutes: 25, breakMinutes: 5 };
  }
}

let pomoSettings = loadPomoSettings();
let pomoTimerId = null;
let pomoEndsAt = 0;
let pomoPhase = "focus"; // "focus" | "break"
let pomoRound = 1;

function savePomoSettings() {
  localStorage.setItem(POMODORO_KEY, JSON.stringify(pomoSettings));
}

function syncPomoUI() {
  $("pomodoro-toggle").checked = pomoSettings.enabled;
  $("pomo-focus-min").value = pomoSettings.focusMinutes;
  $("pomo-break-min").value = pomoSettings.breakMinutes;
  $("pomodoro-config").classList.toggle("hidden", !pomoSettings.enabled);
}

function setBreakUI(onBreak) {
  $("break-overlay").classList.toggle("hidden", !onBreak);
  document.querySelector("#study-view .flashcard-container").classList.toggle("hidden", onBreak);
  document.querySelector("#study-view .study-nav").classList.toggle("hidden", onBreak);
  document.querySelector("#study-view .hint").classList.toggle("hidden", onBreak);
}

function startPomoPhase(phase) {
  pomoPhase = phase;
  const minutes = phase === "focus" ? pomoSettings.focusMinutes : pomoSettings.breakMinutes;
  pomoEndsAt = Date.now() + minutes * 60000;
  setBreakUI(phase === "break");
  $("pomodoro-status").classList.remove("hidden");
  pomoTick();
  if (!pomoTimerId) pomoTimerId = setInterval(pomoTick, 250);
}

function stopPomo() {
  if (pomoTimerId) { clearInterval(pomoTimerId); pomoTimerId = null; }
  $("pomodoro-status").classList.add("hidden");
  setBreakUI(false);
  pomoRound = 1;
}

function pomoTick() {
  const remainingMs = pomoEndsAt - Date.now();
  const remaining = Math.max(0, Math.ceil(remainingMs / 1000));
  const clock = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
  $("pomodoro-status").textContent = pomoPhase === "focus"
    ? `🍅 ${clock} · Round ${pomoRound}`
    : `☕ ${clock}`;
  if (pomoPhase === "break") $("break-remaining").textContent = clock;

  if (remainingMs <= 0) {
    if (pomoPhase === "focus") {
      startPomoPhase("break");
    } else {
      pomoRound++;
      startPomoPhase("focus");
    }
  }
}

$("pomodoro-toggle").addEventListener("change", (e) => {
  pomoSettings.enabled = e.target.checked;
  savePomoSettings();
  syncPomoUI();
  if (pomoSettings.enabled) startPomoPhase("focus");
  else stopPomo();
});

$("pomo-focus-min").addEventListener("change", (e) => {
  pomoSettings.focusMinutes = Math.min(120, Math.max(1, Math.round(Number(e.target.value) || 25)));
  e.target.value = pomoSettings.focusMinutes;
  savePomoSettings();
  if (pomoTimerId && pomoPhase === "focus") startPomoPhase("focus");
});

$("pomo-break-min").addEventListener("change", (e) => {
  pomoSettings.breakMinutes = Math.min(60, Math.max(1, Math.round(Number(e.target.value) || 5)));
  e.target.value = pomoSettings.breakMinutes;
  savePomoSettings();
  if (pomoTimerId && pomoPhase === "break") startPomoPhase("break");
});

$("skip-break-btn").addEventListener("click", () => {
  if (pomoPhase !== "break") return;
  pomoRound++;
  startPomoPhase("focus");
});

/* ================= Test list (home) ================= */

function renderTests() {
  const list = $("test-list");
  list.innerHTML = "";
  $("no-tests-msg").classList.toggle("hidden", tests.length > 0);

  for (const test of tests) {
    const el = document.createElement("div");
    el.className = "deck-card test-card";
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    applyDeckAccent(el, test);

    const title = document.createElement("h3");
    title.textContent = test.name;

    const meta = document.createElement("span");
    meta.className = "deck-meta";
    let metaText = `${test.questions.length} question${test.questions.length === 1 ? "" : "s"}`;
    if (test.stats && test.stats.attempts > 0) {
      const stats = normalizeTestStats(test.stats);
      test.stats = stats;
      metaText += ` · Best ${formatBestScore(stats)}`;
    }
    meta.textContent = metaText;

    el.append(title, meta);
    const open = () => openTest(test.id);
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); }
    });
    list.appendChild(el);
  }
}

$("new-test-btn").addEventListener("click", () => {
  $("new-test-form").classList.remove("hidden");
  $("new-test-name").focus();
});

$("cancel-test-btn").addEventListener("click", () => {
  $("new-test-form").classList.add("hidden");
  $("new-test-form").reset();
});

$("new-test-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("new-test-name").value.trim();
  if (!name) return;
  const test = { id: uid(), name, shuffleQuestions: true, questions: [] };
  tests.push(test);
  saveAll();
  $("new-test-form").reset();
  $("new-test-form").classList.add("hidden");
  openTest(test.id);
});

/* ================= Test editor view ================= */

const choiceInputs = () => [...document.querySelectorAll(".choice-input")];
const correctRadio = () => document.querySelector('input[name="correct-choice"]:checked');

function openTest(id) {
  currentTestId = id;
  cancelQuestionEdit();
  questionSearchQuery = "";
  $("question-search").value = "";
  renderQuestions();
  showView("test");
}

function renderQuestions() {
  const test = currentTest();
  if (!test) { renderTests(); showView("decks"); return; }
  applyDeckAccent(testView, test);
  renderTestColorSwatches(test);

  $("test-title").textContent = test.name;

  const s = test.stats ? normalizeTestStats(test.stats) : null;
  if (s) test.stats = s;
  const hasStats = !!(s && s.attempts > 0);
  $("test-stats").classList.toggle("hidden", !hasStats);
  if (hasStats) {
    $("stat-attempts").textContent = s.attempts;
    $("stat-best").textContent = formatBestScore(s);
    $("stat-average").textContent = `${Math.round(s.averageScore)}%`;
    $("stat-accuracy").textContent = s.totalQuestionsAnswered > 0
      ? `${Math.round(s.weightedAccuracy)}%`
      : "—";
    $("stat-questions-answered").textContent = s.totalQuestionsAnswered.toLocaleString();
    $("stat-last").textContent = `${Math.round(s.lastScore)}%`;
    $("stat-last-taken").textContent = timeAgoLabel(s.lastTaken);
  }

  $("shuffle-questions-toggle").checked = test.shuffleQuestions !== false;
  $("exam-toggle").checked = test.examMode === true;
  $("timer-toggle").checked = !!test.timerEnabled;
  $("timer-minutes").value = test.timerMinutes || 5;
  $("timer-config").classList.toggle("hidden", !test.timerEnabled);

  const poolSize = test.questions.length;
  const limitOn = test.questionLimit > 0;
  $("limit-toggle").checked = limitOn;
  $("limit-config").classList.toggle("hidden", !limitOn);
  $("limit-count").max = Math.max(1, poolSize);
  $("limit-count").value = limitOn
    ? Math.min(test.questionLimit, Math.max(1, poolSize))
    : Math.min(25, Math.max(1, poolSize));
  $("limit-pool-note").textContent =
    `of ${poolSize} question${poolSize === 1 ? "" : "s"}, drawn randomly each attempt`;

  const query = questionSearchQuery.trim().toLowerCase();
  const visible = query
    ? test.questions.filter((q) =>
        q.prompt.toLowerCase().includes(query) ||
        q.choices.some((c) => c.toLowerCase().includes(query)))
    : test.questions;

  $("question-count").textContent = query
    ? `${visible.length} of ${test.questions.length} question${test.questions.length === 1 ? "" : "s"} match`
    : `${test.questions.length} question${test.questions.length === 1 ? "" : "s"} in this test`;
  $("no-questions-msg").textContent = test.questions.length === 0
    ? "No questions yet. Add one above!"
    : "No questions match your search.";
  $("no-questions-msg").classList.toggle("hidden", visible.length > 0);
  $("question-search").classList.toggle("hidden", test.questions.length === 0);
  $("take-test-btn").disabled = test.questions.length === 0;

  const list = $("question-list");
  list.innerHTML = "";

  for (const q of visible) {
    const li = document.createElement("li");
    li.className = "card-row";

    const text = document.createElement("div");
    text.className = "question-text";

    const promptP = document.createElement("p");
    promptP.className = "q-prompt";
    setHighlightedText(promptP, q.prompt, query);

    const choicesUl = document.createElement("ul");
    choicesUl.className = "q-choices";
    q.choices.forEach((choice, i) => {
      const choiceLi = document.createElement("li");
      choiceLi.textContent = i === q.correct ? "✓ " : "• ";
      const choiceSpan = document.createElement("span");
      setHighlightedText(choiceSpan, choice, query);
      choiceLi.appendChild(choiceSpan);
      if (i === q.correct) choiceLi.className = "is-correct";
      choicesUl.appendChild(choiceLi);
    });

    text.append(promptP, choicesUl);

    const actions = document.createElement("div");
    actions.className = "card-actions";

    const editBtn = document.createElement("button");
    editBtn.className = "btn btn-ghost btn-small";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => startQuestionEdit(q.id));

    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-danger btn-small";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      const removedIndex = test.questions.findIndex((x) => x.id === q.id);
      test.questions.splice(removedIndex, 1);
      if (editingQuestionId === q.id) cancelQuestionEdit();
      saveAll();
      renderQuestions();
      showUndoToast("Question deleted.", () => {
        test.questions.splice(removedIndex, 0, q);
        saveAll();
        renderQuestions();
      });
    });

    actions.append(editBtn, delBtn);
    li.append(text, actions);
    list.appendChild(li);
  }
}

$("question-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const test = currentTest();
  if (!test) return;

  const prompt = $("question-prompt").value.trim();
  if (!prompt) return;

  // Compact blanks out of the choice slots, remapping the correct index
  const rawChoices = choiceInputs().map((input) => input.value.trim());
  const correctSlot = Number(correctRadio().value);
  const choices = [];
  let correct = -1;
  rawChoices.forEach((choice, i) => {
    if (!choice) return;
    if (i === correctSlot) correct = choices.length;
    choices.push(choice);
  });

  if (choices.length < 2) { alert("Please fill in at least 2 answer choices."); return; }
  if (correct === -1) { alert("The choice marked as correct can't be blank."); return; }

  if (editingQuestionId) {
    const q = test.questions.find((x) => x.id === editingQuestionId);
    if (q) { q.prompt = prompt; q.choices = choices; q.correct = correct; }
    cancelQuestionEdit();
  } else {
    test.questions.push({ id: uid(), prompt, choices, correct });
    $("question-form").reset();
    $("question-prompt").focus();
  }
  saveAll();
  renderQuestions();
});

function startQuestionEdit(questionId) {
  const test = currentTest();
  const q = test && test.questions.find((x) => x.id === questionId);
  if (!q) return;
  editingQuestionId = questionId;
  $("question-prompt").value = q.prompt;
  choiceInputs().forEach((input, i) => { input.value = q.choices[i] || ""; });
  const radio = document.querySelector(`input[name="correct-choice"][value="${q.correct}"]`);
  if (radio) radio.checked = true;
  $("question-form-title").textContent = "Edit question";
  $("question-save-btn").textContent = "Save Changes";
  $("question-cancel-btn").classList.remove("hidden");
  $("question-prompt").focus();
}

function cancelQuestionEdit() {
  editingQuestionId = null;
  $("question-form").reset();
  $("question-form-title").textContent = "Add a question";
  $("question-save-btn").textContent = "Add Question";
  $("question-cancel-btn").classList.add("hidden");
}

$("question-cancel-btn").addEventListener("click", cancelQuestionEdit);

$("question-search").addEventListener("input", (e) => {
  questionSearchQuery = e.target.value;
  renderQuestions();
});

$("question-search").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && e.target.value) {
    e.stopPropagation();
    e.target.value = "";
    questionSearchQuery = "";
    renderQuestions();
  }
});

$("shuffle-questions-toggle").addEventListener("change", (e) => {
  const test = currentTest();
  if (!test) return;
  test.shuffleQuestions = e.target.checked;
  saveAll();
});

$("exam-toggle").addEventListener("change", (e) => {
  const test = currentTest();
  if (!test) return;
  test.examMode = e.target.checked;
  saveAll();
});

$("timer-toggle").addEventListener("change", (e) => {
  const test = currentTest();
  if (!test) return;
  test.timerEnabled = e.target.checked;
  if (!test.timerMinutes) test.timerMinutes = 5;
  $("timer-config").classList.toggle("hidden", !test.timerEnabled);
  $("timer-minutes").value = test.timerMinutes;
  saveAll();
});

$("timer-minutes").addEventListener("change", (e) => {
  const test = currentTest();
  if (!test) return;
  const minutes = Math.min(180, Math.max(1, Math.round(Number(e.target.value) || 5)));
  e.target.value = minutes;
  test.timerMinutes = minutes;
  saveAll();
});

function clampQuestionLimit(test, raw) {
  const pool = Math.max(1, test.questions.length);
  return Math.min(pool, Math.max(1, Math.round(Number(raw) || 1)));
}

$("limit-toggle").addEventListener("change", (e) => {
  const test = currentTest();
  if (!test) return;
  if (e.target.checked) {
    test.questionLimit = clampQuestionLimit(test, $("limit-count").value);
  } else {
    delete test.questionLimit;
  }
  saveAll();
  renderQuestions();
});

$("limit-count").addEventListener("change", (e) => {
  const test = currentTest();
  if (!test) return;
  const limit = clampQuestionLimit(test, e.target.value);
  e.target.value = limit;
  if (test.questionLimit > 0) {
    test.questionLimit = limit;
    saveAll();
  }
});

$("rename-test-btn").addEventListener("click", () => {
  const test = currentTest();
  if (!test) return;
  const name = prompt("Rename test:", test.name);
  if (name && name.trim()) {
    test.name = name.trim();
    saveAll();
    renderQuestions();
  }
});

$("delete-test-btn").addEventListener("click", () => {
  const test = currentTest();
  if (!test) return;
  if (!confirm(`Delete test "${test.name}" and all ${test.questions.length} of its questions? This cannot be undone.`)) return;
  tests = tests.filter((t) => t.id !== test.id);
  currentTestId = null;
  saveAll();
  renderTests();
  showView("decks");
});

/* ================= Quiz (take test) view ================= */

$("take-test-btn").addEventListener("click", () => {
  const test = currentTest();
  if (!test || test.questions.length === 0) return;
  startQuiz(test);
});

function startQuiz(test) {
  let ids = test.questions.map((q) => q.id);

  // Draw a fresh random subset each attempt when a question limit is set
  const limit = test.questionLimit > 0 ? Math.min(test.questionLimit, ids.length) : ids.length;
  if (limit < ids.length) {
    shuffleArray(ids);
    ids = ids.slice(0, limit);
    if (test.shuffleQuestions === false) {
      // Subset is random, but present it in authored order when shuffling is off
      const authoredIndex = new Map(test.questions.map((q, i) => [q.id, i]));
      ids.sort((a, b) => authoredIndex.get(a) - authoredIndex.get(b));
    }
  }

  beginQuizSession(test, ids);
}

// Same session setup as startQuiz, but for an explicit, pre-picked set of
// question ids — used by "Retake Missed" to skip the question-limit subset
// draw (that pool is already the deliberate subset: what was gotten wrong).
function beginQuizSession(test, ids) {
  quizOrder = [...ids];
  if (test.shuffleQuestions !== false) shuffleArray(quizOrder);
  quizIndex = 0;
  quizScore = 0;
  quizAnsweredCount = 0;
  quizTimedOut = false;
  quizExam = test.examMode === true;
  quizResponses = {};
  quizMissedIds = [];
  quizIsMissedRetake = false;
  $("quiz-title").textContent = test.name;
  $("quiz-results").classList.add("hidden");
  $("quiz-question-area").classList.remove("hidden");
  startQuizTimer(test);
  renderQuizQuestion();
  showView("quiz");
}

function startQuizTimer(test) {
  stopQuizTimer();
  const el = $("quiz-timer");
  if (!test.timerEnabled || !(test.timerMinutes > 0)) {
    el.classList.add("hidden");
    return;
  }
  quizEndsAt = Date.now() + test.timerMinutes * 60000;
  el.classList.remove("hidden");
  quizTimerTick();
  quizTimerId = setInterval(quizTimerTick, 250);
}

function stopQuizTimer() {
  if (quizTimerId) { clearInterval(quizTimerId); quizTimerId = null; }
}

function quizTimerTick() {
  const el = $("quiz-timer");
  const remainingMs = quizEndsAt - Date.now();
  const remaining = Math.max(0, Math.ceil(remainingMs / 1000));
  el.textContent = `⏱ ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
  el.classList.toggle("urgent", remaining <= 30);
  if (remainingMs <= 0) {
    stopQuizTimer();
    // Ignore a stale tick if the user already finished or left the quiz
    if (quizView.classList.contains("hidden")) return;
    if (!$("quiz-results").classList.contains("hidden")) return;
    quizTimedOut = true;
    showQuizResults();
  }
}

function renderQuizQuestion() {
  const test = currentTest();
  const q = test && test.questions.find((x) => x.id === quizOrder[quizIndex]);
  if (!q) { exitQuiz(); return; }

  quizAnswered = false;
  $("quiz-progress").textContent = `Question ${quizIndex + 1} of ${quizOrder.length}`;
  $("quiz-prompt").textContent = q.prompt;

  // Deal the choices into random positions for this rendering
  quizChoiceMap = shuffleArray(q.choices.map((_, i) => i));

  const wrap = $("quiz-choices");
  wrap.innerHTML = "";
  quizChoiceMap.forEach((originalIndex, displayPos) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "choice-btn";
    const key = document.createElement("span");
    key.className = "choice-key";
    key.textContent = displayPos + 1;
    btn.append(key, document.createTextNode(q.choices[originalIndex]));
    btn.addEventListener("click", () => answerQuiz(displayPos));
    wrap.appendChild(btn);
  });

  const nextBtn = $("quiz-next-btn");
  if (quizExam) {
    // Exam mode: navigation is always available; skipping is allowed
    nextBtn.textContent = quizIndex === quizOrder.length - 1 ? "Finish" : "Next →";
    nextBtn.classList.remove("hidden");
  } else {
    nextBtn.classList.add("hidden");
  }
}

function answerQuiz(displayPos) {
  const test = currentTest();
  const q = test.questions.find((x) => x.id === quizOrder[quizIndex]);
  const buttons = [...$("quiz-choices").children];

  if (quizExam) {
    // No feedback — just record the selection; re-picking is allowed
    quizResponses[q.id] = quizChoiceMap[displayPos];
    buttons.forEach((btn, pos) => btn.classList.toggle("selected", pos === displayPos));
    return;
  }

  if (quizAnswered) return;
  quizAnswered = true;
  quizAnsweredCount++;
  quizResponses[q.id] = quizChoiceMap[displayPos];

  buttons.forEach((btn, pos) => {
    btn.disabled = true;
    if (quizChoiceMap[pos] === q.correct) btn.classList.add("correct");
    else if (pos === displayPos) btn.classList.add("wrong");
    else btn.classList.add("dim");
  });

  if (quizChoiceMap[displayPos] === q.correct) quizScore++;

  const nextBtn = $("quiz-next-btn");
  nextBtn.textContent = quizIndex === quizOrder.length - 1 ? "See Results" : "Next →";
  nextBtn.classList.remove("hidden");
}

function nextQuizStep() {
  if (!quizExam && !quizAnswered) return;
  if (quizIndex === quizOrder.length - 1) {
    showQuizResults();
  } else {
    quizIndex++;
    renderQuizQuestion();
  }
}

function clampPercent(value) {
  return Math.min(100, Math.max(0, Number(value) || 0));
}

function normalizeTestStats(stats) {
  const source = stats && typeof stats === "object" ? stats : {};
  const attempts = Number.isFinite(Number(source.attempts)) && Number(source.attempts) > 0
    ? Math.floor(Number(source.attempts))
    : 0;
  const totalQuestionsAnswered = Number.isFinite(Number(source.totalQuestionsAnswered)) && Number(source.totalQuestionsAnswered) > 0
    ? Math.floor(Number(source.totalQuestionsAnswered))
    : 0;
  const totalCorrectAnswers = Number.isFinite(Number(source.totalCorrectAnswers)) && Number(source.totalCorrectAnswers) > 0
    ? Math.min(totalQuestionsAnswered, Math.floor(Number(source.totalCorrectAnswers)))
    : 0;
  const weightedAccuracy = totalQuestionsAnswered > 0
    ? (totalCorrectAnswers / totalQuestionsAnswered) * 100
    : 0;

  return {
    attempts,
    bestScore: clampPercent(source.bestScore),
    bestScoreQuestionCount: Number.isFinite(Number(source.bestScoreQuestionCount)) && Number(source.bestScoreQuestionCount) > 0
      ? Math.floor(Number(source.bestScoreQuestionCount))
      : 0,
    averageScore: clampPercent(source.averageScore),
    lastScore: clampPercent(source.lastScore),
    lastTaken: Number.isFinite(Number(source.lastTaken)) ? Number(source.lastTaken) : 0,
    totalQuestionsAnswered,
    totalCorrectAnswers,
    weightedAccuracy,
  };
}

function cleanTestStatsForStorage(stats) {
  const cleaned = normalizeTestStats(stats);
  return cleaned.attempts > 0 ? cleaned : undefined;
}

function formatQuestionCount(count) {
  return `${count.toLocaleString()} question${count === 1 ? "" : "s"}`;
}

function formatBestScore(stats) {
  const score = `${Math.round(stats.bestScore)}%`;
  return stats.bestScoreQuestionCount > 0
    ? `${score} (${formatQuestionCount(stats.bestScoreQuestionCount)})`
    : score;
}

function recordAttempt(test, pct, questionCount, correctCount, options = {}) {
  const now = Date.now();
  const total = Math.max(0, Math.floor(Number(questionCount) || 0));
  const correct = Math.min(total, Math.max(0, Math.floor(Number(correctCount) || 0)));

  // A "Retake Missed" run is a practice drill on a subset already known to be
  // wrong, not a real attempt at the test — mixing it into Attempts/Best/
  // Average would distort those numbers (e.g. acing 2 missed questions could
  // overwrite an 80%-on-20-questions "Best Score" with a misleading "100%
  // (2 questions)"). It still counts toward the study streak below.
  if (options.countsTowardStats !== false) {
    const s = normalizeTestStats(test.stats);
    const previousAttempts = s.attempts;

    s.averageScore = (s.averageScore * previousAttempts + pct) / (previousAttempts + 1);
    if (previousAttempts === 0 || pct > s.bestScore || (pct === s.bestScore && total > s.bestScoreQuestionCount)) {
      s.bestScore = pct;
      s.bestScoreQuestionCount = total;
    }
    s.attempts += 1;
    s.totalQuestionsAnswered += total;
    s.totalCorrectAnswers += correct;
    s.weightedAccuracy = s.totalQuestionsAnswered > 0
      ? (s.totalCorrectAnswers / s.totalQuestionsAnswered) * 100
      : 0;
    s.lastScore = pct;
    s.lastTaken = now;
    test.stats = s;
  }

  recordStudyProgress({
    kind: "test",
    testId: test.id,
    title: test.name,
    action: options.countsTowardStats === false ? "Practiced missed questions" : "Completed test",
  }, now);
  saveAll();
}

function statsSummary(s) {
  return `Attempts: ${s.attempts} · Best: ${formatBestScore(s)} · Average attempt: ${Math.round(s.averageScore)}% · True accuracy: ${s.totalQuestionsAnswered > 0 ? `${Math.round(s.weightedAccuracy)}%` : "—"} · Questions answered: ${s.totalQuestionsAnswered.toLocaleString()} · Last: ${Math.round(s.lastScore)}%`;
}

function timeAgoLabel(ts) {
  const days = Math.floor((Date.now() - ts) / DAY_MS);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : `${days} days ago`;
}

function showQuizResults() {
  stopQuizTimer();
  $("quiz-timer").classList.add("hidden");

  // Exam mode scores at the end, from the recorded selections
  const examTest = currentTest();
  if (quizExam && examTest) {
    quizScore = 0;
    quizAnsweredCount = 0;
    for (const id of quizOrder) {
      const q = examTest.questions.find((x) => x.id === id);
      const picked = quizResponses[id];
      if (picked !== undefined) quizAnsweredCount++;
      if (q && picked === q.correct) quizScore++;
    }
  }

  const total = quizOrder.length;
  const pct = total ? Math.round((quizScore / total) * 100) : 0;
  $("quiz-question-area").classList.add("hidden");
  $("quiz-results").classList.remove("hidden");
  $("quiz-score-line").textContent = `${quizScore} / ${total}`;
  $("quiz-score-detail").textContent = quizTimedOut
    ? `${pct}% — ⏱ time's up! You answered ${quizAnsweredCount} of ${total} question${total === 1 ? "" : "s"}; the rest counted as wrong.`
    :
    pct >= 90 ? `${pct}% — excellent!` :
    pct >= 70 ? `${pct}% — good work!` :
    pct >= 50 ? `${pct}% — keep practicing.` :
    `${pct}% — tough one. Try again!`;

  const test = currentTest();
  if (test) {
    recordAttempt(test, pct, total, quizScore, { countsTowardStats: !quizIsMissedRetake });
    $("quiz-stats-line").textContent = quizIsMissedRetake
      ? "Practice retry on missed questions — not counted toward this test's stats."
      : statsSummary(test.stats);
    renderMissedReview(test);
  }
}

function renderMissedReview(test) {
  const missed = [];
  for (const id of quizOrder) {
    const q = test.questions.find((x) => x.id === id);
    if (!q) continue;
    const picked = quizResponses[id];
    if (picked !== q.correct) missed.push({ q, picked });
  }

  quizMissedIds = missed.map(({ q }) => q.id);
  $("retake-missed-btn").classList.toggle("hidden", quizMissedIds.length === 0);

  const wrap = $("missed-review");
  wrap.classList.toggle("hidden", missed.length === 0);
  if (missed.length === 0) return;

  $("missed-review-title").textContent =
    `Review: ${missed.length} missed question${missed.length === 1 ? "" : "s"}`;
  const list = $("missed-list");
  list.innerHTML = "";
  for (const { q, picked } of missed) {
    const li = document.createElement("li");
    li.className = "missed-item";

    const promptP = document.createElement("p");
    promptP.className = "missed-prompt";
    promptP.textContent = q.prompt;

    const yourP = document.createElement("p");
    yourP.className = "missed-your";
    yourP.textContent = picked === undefined
      ? "Your answer: — (unanswered)"
      : `Your answer: ${q.choices[picked]}`;

    const correctP = document.createElement("p");
    correctP.className = "missed-correct";
    correctP.textContent = `Correct answer: ${q.choices[q.correct]}`;

    li.append(promptP, yourP, correctP);
    list.appendChild(li);
  }
}

function exitQuiz() {
  stopQuizTimer();
  renderQuestions();
  showView("test");
}

$("quiz-next-btn").addEventListener("click", nextQuizStep);
$("retake-quiz-btn").addEventListener("click", () => { const t = currentTest(); if (t) startQuiz(t); });
$("retake-missed-btn").addEventListener("click", () => {
  const t = currentTest();
  if (!t || quizMissedIds.length === 0) return;
  beginQuizSession(t, quizMissedIds);
  quizIsMissedRetake = true;
});
$("quiz-done-btn").addEventListener("click", exitQuiz);
$("exit-quiz-btn").addEventListener("click", exitQuiz);

document.addEventListener("keydown", (e) => {
  if (quizView.classList.contains("hidden")) return;
  if (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
  // A focused button already handles Enter/Space via its click event
  if ((e.key === "Enter" || e.key === " ") && e.target.tagName === "BUTTON") return;
  const num = Number(e.key);
  if (num >= 1 && num <= 9 && (quizExam || !quizAnswered)) {
    const btns = $("quiz-choices").children;
    if (btns[num - 1]) btns[num - 1].click();
  } else if (e.key === "Enter" || e.key === "ArrowRight") {
    e.preventDefault();
    nextQuizStep();
  } else if (e.key === "Escape") {
    exitQuiz();
  }
});

/* ================= Import / Export ================= */

function exportData(content, filename) {
  const payload = {
    type: "flashcards-export",
    version: 2,
    exportedAt: new Date().toISOString(),
  };
  if (content.decks && content.decks.length) {
    payload.decks = content.decks.map((d) => ({
      name: d.name,
      ...(cleanDeckColor(d.color) ? { color: cleanDeckColor(d.color) } : {}),
      cards: d.cards.map((c) => ({
        front: c.front,
        back: c.back,
        ...(c.starred ? { starred: true } : {}),
        ...(c.category ? { category: c.category } : {}),
        ...cleanSrsFields(c),
      })),
    }));
  }
  if (content.tests && content.tests.length) {
    payload.tests = content.tests.map((t) => ({
      name: t.name,
      ...(cleanDeckColor(t.color) ? { color: cleanDeckColor(t.color) } : {}),
      shuffleQuestions: t.shuffleQuestions !== false,
      examMode: t.examMode === true,
      timerEnabled: !!t.timerEnabled,
      timerMinutes: t.timerMinutes || 5,
      ...(t.questionLimit > 0 ? { questionLimit: t.questionLimit } : {}),
      ...(cleanTestStatsForStorage(t.stats) ? { stats: cleanTestStatsForStorage(t.stats) } : {}),
      questions: t.questions.map((q) => ({
        prompt: q.prompt,
        choices: [...q.choices],
        correct: q.correct,
      })),
    }));
  }
  downloadFile(JSON.stringify(payload, null, 2), filename, "application/json");
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// Quote a CSV field per RFC 4180 when it contains the delimiter, quotes,
// or line breaks; quotes are escaped by doubling.
function csvField(value) {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function safeFilename(name) {
  return name.replace(/[^a-z0-9\-_ ]/gi, "").trim().replace(/\s+/g, "-").toLowerCase() || "deck";
}

// RFC-4180-style CSV parser: quoted fields may contain the delimiter,
// newlines, and ""-escaped quotes. Returns an array of rows (string arrays).
function parseCSV(text, delimiter) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const CSV_HEADER_WORDS = new Set([
  "question", "answer", "front", "back", "term", "definition",
  "prompt", "response", "q", "a", "word", "meaning", "translation",
]);

// Turns a two-column CSV/TSV into card objects.
// Column 1 = card front, column 2 = card back, optional column 3 = category.
function cardsFromCSV(text) {
  text = text.replace(/^\uFEFF/, ""); // Excel's UTF-8 BOM

  // Detect the delimiter from the first line: comma, semicolon (common in
  // European Excel locales), or tab
  const firstLineEnd = text.indexOf("\n");
  const firstLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd);
  let delimiter = ",";
  let bestCount = 0;
  for (const d of [",", ";", "\t"]) {
    const count = firstLine.split(d).length - 1;
    if (count > bestCount) { bestCount = count; delimiter = d; }
  }

  const rows = parseCSV(text, delimiter);

  // Skip a header row like "Question,Answer" or "Front,Back"
  let start = 0;
  if (rows.length && rows[0].length >= 2 &&
      CSV_HEADER_WORDS.has(rows[0][0].trim().toLowerCase()) &&
      CSV_HEADER_WORDS.has(rows[0][1].trim().toLowerCase())) {
    start = 1;
  }

  const cards = [];
  for (let i = start; i < rows.length; i++) {
    const front = (rows[i][0] || "").trim();
    const back = (rows[i][1] || "").trim();
    const category = (rows[i][2] || "").trim().slice(0, 40); // optional 3rd column
    if (!front || !back) continue; // blank or incomplete row
    cards.push({ id: uid(), front, back, ...(category ? { category } : {}) });
  }

  if (cards.length === 0) {
    throw new Error("No usable rows found. Expected two columns: question/front, then answer/back.");
  }

  return cards;
}

let importPreviewResolve = null;

function deckNameFromCSVFilename(filename) {
  return (filename || "")
    .replace(/\.[^.]*$/, "")
    .replace(/[-_]+/g, " ")
    .trim() || "Imported deck";
}

function buildCSVImportPreview(text, existingCards = []) {
  const parsedCards = cardsFromCSV(text);
  const result = uniqueCards(parsedCards, existingCards);
  const categories = [...new Set(parsedCards.map((card) => card.category).filter(Boolean))].sort();
  return {
    rowsFound: parsedCards.length,
    newCards: result.cards.length,
    duplicates: result.skipped,
    categories,
  };
}

function renderImportPreview(preview, options = {}) {
  $("import-preview-title").textContent = options.mode === "append" ? "Append CSV Preview" : "Import Preview";
  $("preview-rows").textContent = preview.rowsFound.toLocaleString();
  $("preview-new-cards").textContent = preview.newCards.toLocaleString();
  $("preview-duplicates").textContent = preview.duplicates.toLocaleString();

  const categoryWrap = $("preview-categories-wrap");
  const categoryList = $("preview-categories");
  categoryList.innerHTML = "";
  categoryWrap.classList.toggle("hidden", preview.categories.length === 0);
  for (const category of preview.categories.slice(0, 12)) {
    const li = document.createElement("li");
    li.textContent = category;
    categoryList.appendChild(li);
  }
  if (preview.categories.length > 12) {
    const li = document.createElement("li");
    li.textContent = `+ ${preview.categories.length - 12} more`;
    categoryList.appendChild(li);
  }

  $("preview-note").textContent = options.mode === "append"
    ? `New cards will be added to "${options.deckName}". Existing cards will not be duplicated.`
    : `Import will create a new deck named "${options.deckName}". Duplicate rows in the file will be skipped.`;
}

function showImportPreview(preview, options = {}) {
  return new Promise((resolve) => {
    if (importPreviewResolve) importPreviewResolve(false);
    importPreviewResolve = resolve;
    renderImportPreview(preview, options);
    $("import-preview-modal").classList.remove("hidden");
    $("confirm-import-btn").focus();
  });
}

function closeImportPreview(confirmed) {
  $("import-preview-modal").classList.add("hidden");
  const resolve = importPreviewResolve;
  importPreviewResolve = null;
  if (resolve) resolve(confirmed);
}

$("confirm-import-btn").addEventListener("click", () => closeImportPreview(true));
$("cancel-import-btn").addEventListener("click", () => closeImportPreview(false));
$("import-preview-modal").addEventListener("click", (e) => {
  if (e.target === $("import-preview-modal")) closeImportPreview(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("import-preview-modal").classList.contains("hidden")) {
    closeImportPreview(false);
  }
});

// Turns a CSV/TSV into a new deck named after the file. Returns import counts.
function importFromCSV(text, filename) {
  const result = uniqueCards(cardsFromCSV(text));
  const cards = result.cards;

  const name = deckNameFromCSVFilename(filename);
  decks.push({ id: uid(), name, cards });
  saveAll();
  return { decks: 1, cards: cards.length, skippedCards: result.skipped, tests: 0, questions: 0 };
}

function appendCSVToDeck(text, deck) {
  const result = uniqueCards(cardsFromCSV(text), deck.cards);
  const cards = result.cards;
  deck.cards.push(...cards);
  if (cards.length) saveAll();
  return { cards: cards.length, skippedCards: result.skipped };
}

// Accepts a full export ({decks and/or tests}), a bare array, or a single
// deck/test object. Returns counts of what was imported.
function importFromJSON(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("That file is not valid JSON.");
  }

  const rawDecks = [];
  const rawTests = [];
  const classify = (item) => {
    if (!item || typeof item.name !== "string") return;
    if (Array.isArray(item.cards)) rawDecks.push(item);
    else if (Array.isArray(item.questions)) rawTests.push(item);
  };
  if (Array.isArray(data)) data.forEach(classify);
  else if (data && (Array.isArray(data.decks) || Array.isArray(data.tests))) {
    (data.decks || []).forEach(classify);
    (data.tests || []).forEach(classify);
  } else classify(data);

  if (rawDecks.length === 0 && rawTests.length === 0) {
    throw new Error("Unrecognized file format. Expected a flashcards export.");
  }

  let skippedDuplicateCards = 0;
  const cleanedDecks = rawDecks.map((d) => {
    const cleanedCards = d.cards
      .filter((c) => c && typeof c.front === "string" && typeof c.back === "string")
      .map((c) => ({
        id: uid(),
        front: c.front,
        back: c.back,
        ...(c.starred === true ? { starred: true } : {}),
        ...(typeof c.category === "string" && c.category.trim()
          ? { category: c.category.trim().slice(0, 40) }
          : {}),
        ...cleanSrsFields(c),
      }));
    const deduped = uniqueCards(cleanedCards);
    skippedDuplicateCards += deduped.skipped;
    return {
      id: uid(),
      name: d.name.trim() || "Untitled deck",
      ...(cleanDeckColor(d.color) ? { color: cleanDeckColor(d.color) } : {}),
      cards: deduped.cards,
    };
  });

  const cleanedTests = rawTests.map((t) => ({
    id: uid(),
    name: t.name.trim() || "Untitled test",
    ...(cleanDeckColor(t.color) ? { color: cleanDeckColor(t.color) } : {}),
    shuffleQuestions: t.shuffleQuestions !== false,
    examMode: t.examMode === true,
    timerEnabled: t.timerEnabled === true,
    timerMinutes: Number.isFinite(t.timerMinutes)
      ? Math.min(180, Math.max(1, Math.round(t.timerMinutes)))
      : 5,
    ...(Number.isFinite(t.questionLimit) && t.questionLimit >= 1
      ? { questionLimit: Math.round(t.questionLimit) }
      : {}),
    ...(cleanTestStatsForStorage(t.stats) ? { stats: cleanTestStatsForStorage(t.stats) } : {}),
    questions: t.questions
      .filter((q) =>
        q && typeof q.prompt === "string" &&
        Array.isArray(q.choices) && q.choices.length >= 2 &&
        q.choices.every((c) => typeof c === "string") &&
        Number.isInteger(q.correct) && q.correct >= 0 && q.correct < q.choices.length)
      .map((q) => ({ id: uid(), prompt: q.prompt, choices: [...q.choices], correct: q.correct })),
  }));

  decks.push(...cleanedDecks);
  tests.push(...cleanedTests);
  saveAll();
  return {
    decks: cleanedDecks.length,
    cards: cleanedDecks.reduce((n, d) => n + d.cards.length, 0),
    skippedCards: skippedDuplicateCards,
    tests: cleanedTests.length,
    questions: cleanedTests.reduce((n, t) => n + t.questions.length, 0),
  };
}

$("export-all-btn").addEventListener("click", () => {
  if (decks.length === 0 && tests.length === 0) {
    alert("Nothing to export yet — create a deck or test first.");
    return;
  }
  exportData({ decks, tests }, "flashcards-backup.json");
  localStorage.setItem(LAST_BACKUP_KEY, String(Date.now()));
  renderBackupHint();
});

$("export-deck-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  exportData({ decks: [deck] }, `flashcards-${safeFilename(deck.name)}.json`);
});

$("export-deck-csv-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  if (deck.cards.length === 0) { alert("This deck has no cards to export yet."); return; }
  // Only add the Category column when the deck actually uses categories
  const hasCategories = deck.cards.some((c) => c.category);
  const rows = hasCategories
    ? ["Front,Back,Category",
       ...deck.cards.map((c) => `${csvField(c.front)},${csvField(c.back)},${csvField(c.category || "")}`)]
    : ["Front,Back",
       ...deck.cards.map((c) => `${csvField(c.front)},${csvField(c.back)}`)];
  // Lead with a BOM so Excel opens non-ASCII text correctly.
  // (Built from a char code: source files keep visible characters only.)
  downloadFile(String.fromCharCode(0xfeff) + rows.join("\r\n"), `${safeFilename(deck.name)}.csv`, "text/csv");
});

$("append-csv-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  $("append-csv-file").click();
});

$("append-csv-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // allow appending the same file later
  if (!file) return;

  const deck = currentDeck();
  if (!deck) return;

  try {
    const text = await file.text();
    const preview = buildCSVImportPreview(text, deck.cards);
    const confirmed = await showImportPreview(preview, {
      mode: "append",
      deckName: deck.name,
    });
    if (!confirmed) return;

    const result = appendCSVToDeck(text, deck);
    renderCards();
    renderDecks();
    if (result.cards === 0) {
      alert(`No new cards added to "${deck.name}". ${result.skippedCards} duplicate card${result.skippedCards === 1 ? "" : "s"} skipped.`);
    } else if (result.skippedCards) {
      alert(`Appended ${result.cards} card${result.cards === 1 ? "" : "s"} to "${deck.name}". Skipped ${result.skippedCards} duplicate card${result.skippedCards === 1 ? "" : "s"}.`);
    } else {
      alert(`Appended ${result.cards} card${result.cards === 1 ? "" : "s"} to "${deck.name}".`);
    }
  } catch (err) {
    alert(`Append failed: We couldn't read that CSV. ${err.message}`);
  }
});

$("export-test-btn").addEventListener("click", () => {
  const test = currentTest();
  if (!test) return;
  exportData({ tests: [test] }, `practice-test-${safeFilename(test.name)}.json`);
});

$("import-btn").addEventListener("click", () => $("import-file").click());

$("import-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // allow re-importing the same file later
  if (!file) return;
  try {
    const text = await file.text();
    const isCSV = /\.(csv|tsv)$/i.test(file.name);
    let result;
    if (isCSV) {
      const deckName = deckNameFromCSVFilename(file.name);
      const preview = buildCSVImportPreview(text);
      const confirmed = await showImportPreview(preview, {
        mode: "import",
        deckName,
      });
      if (!confirmed) return;
      result = importFromCSV(text, file.name);
    } else {
      result = importFromJSON(text);
    }
    renderDecks();
    renderTests();
    const parts = [];
    if (result.decks) parts.push(`${result.decks} deck${result.decks === 1 ? "" : "s"} (${result.cards} card${result.cards === 1 ? "" : "s"})`);
    if (result.tests) parts.push(`${result.tests} test${result.tests === 1 ? "" : "s"} (${result.questions} question${result.questions === 1 ? "" : "s"})`);
    if (result.skippedCards) parts.push(`${result.skippedCards} duplicate card${result.skippedCards === 1 ? "" : "s"} skipped`);
    alert(`Imported ${parts.join(" and ")}.`);
  } catch (err) {
    const isCSV = /\.(csv|tsv)$/i.test(file.name);
    alert(isCSV
      ? `Import failed: We couldn't read that CSV. ${err.message}`
      : `Import failed: ${err.message}`);
  }
});

/* ================= Study view ================= */

function startStudy(ids, options = {}) {
  const deck = currentDeck();
  if (!deck || ids.length === 0) return;
  studyMode = options.mode || "normal";
  studyOrder = ids;
  studyIndex = 0;
  $("study-deck-title").textContent = options.title || deck.name;
  pomoRound = 1;
  syncPomoUI();
  if (pomoSettings.enabled) startPomoPhase("focus");
  renderStudyCard();
  showView("study");
  $("flashcard").focus();
}

function startDueStudy(deckId = currentDeckId) {
  currentDeckId = deckId;
  const deck = currentDeck();
  if (!deck) return;
  const due = dueCards(deck);
  if (due.length === 0) {
    alert(`No cards are due in "${deck.name}" right now.`);
    renderDecks();
    renderCards();
    return;
  }
  cancelCardEdit();
  startStudy(due.map((card) => card.id), {
    mode: "due",
    title: `${deck.name} · Due Review`,
  });
}

$("study-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  const pool = categoryFilter
    ? deck.cards.filter((c) => c.category === categoryFilter)
    : deck.cards;
  startStudy(pool.map((c) => c.id));
});

$("review-due-btn").addEventListener("click", () => startDueStudy());

$("category-filter").addEventListener("change", (e) => {
  categoryFilter = e.target.value;
  renderCards();
});

$("study-starred-btn").addEventListener("click", () => {
  const deck = currentDeck();
  if (!deck) return;
  startStudy(deck.cards.filter((c) => c.starred).map((c) => c.id));
});

function currentStudyCard() {
  const deck = currentDeck();
  return deck ? deck.cards.find((c) => c.id === studyOrder[studyIndex]) : null;
}

function syncStudyStarBtn() {
  const card = currentStudyCard();
  if (!card) return;
  const btn = $("study-star-btn");
  btn.textContent = card.starred ? "★ Starred" : "☆ Star";
  btn.classList.toggle("starred", !!card.starred);
}

$("study-star-btn").addEventListener("click", () => {
  const card = currentStudyCard();
  if (!card) return;
  card.starred = !card.starred;
  saveAll();
  syncStudyStarBtn();
});

function renderStudyCard() {
  const deck = currentDeck();
  if (!deck) return;

  // Drop ids of cards that no longer exist
  studyOrder = studyOrder.filter((id) => deck.cards.some((c) => c.id === id));
  if (studyOrder.length === 0) { exitStudy(); return; }
  if (studyIndex >= studyOrder.length) studyIndex = studyOrder.length - 1;

  const card = deck.cards.find((c) => c.id === studyOrder[studyIndex]);

  // Snap back to the question side WITHOUT animating: if we animated here,
  // the rotating card would briefly reveal the next card's answer.
  const flashcard = $("flashcard");
  if (flashcard.classList.contains("flipped")) {
    const inner = flashcard.querySelector(".flashcard-inner");
    inner.style.transition = "none";
    flashcard.classList.remove("flipped");
    void inner.offsetWidth; // force reflow so the snap lands before re-enabling
    inner.style.transition = "";
  }
  $("study-front").textContent = card.front;
  $("study-back").textContent = card.back;
  $("study-progress").textContent = `Card ${studyIndex + 1} of ${studyOrder.length}`;
  $("study-srs-info").textContent = cardSrsSummary(card);
  $("prev-card-btn").disabled = studyIndex === 0;
  $("next-card-btn").disabled = studyIndex === studyOrder.length - 1;
  syncStudyStarBtn();
  syncSrsGradeButtons();
}

function flipCard() {
  $("flashcard").classList.toggle("flipped");
  syncSrsGradeButtons();
}

function syncSrsGradeButtons() {
  const show = !!currentStudyCard() && $("flashcard").classList.contains("flipped");
  $("srs-grade-row").classList.toggle("hidden", !show);
}

function gradeCurrentCard(grade) {
  const card = currentStudyCard();
  if (!card) return;
  const deck = currentDeck();
  const now = Date.now();
  scheduleCard(card, grade, now);
  if (deck) {
    recordStudyProgress({
      kind: studyMode === "due" ? "due-review" : "deck-study",
      deckId: deck.id,
      title: deck.name,
      action: studyMode === "due" ? "Reviewed due cards" : "Studied",
    }, now);
  }
  saveAll();

  if (studyMode === "due") {
    studyOrder.splice(studyIndex, 1);
    if (studyOrder.length === 0) {
      alert("Due review complete.");
      exitStudy();
      return;
    }
    if (studyIndex >= studyOrder.length) studyIndex = studyOrder.length - 1;
  } else if (studyIndex < studyOrder.length - 1) {
    studyIndex++;
  }

  renderStudyCard();
}

function nextCard() {
  if (studyIndex < studyOrder.length - 1) { studyIndex++; renderStudyCard(); }
}

function prevCard() {
  if (studyIndex > 0) { studyIndex--; renderStudyCard(); }
}

function exitStudy() {
  stopPomo();
  studyMode = "normal";
  $("srs-grade-row").classList.add("hidden");
  renderCards();
  showView("cards");
}

$("flashcard").addEventListener("click", flipCard);
$("flip-btn").addEventListener("click", flipCard);
$("next-card-btn").addEventListener("click", nextCard);
$("prev-card-btn").addEventListener("click", prevCard);
$("exit-study-btn").addEventListener("click", exitStudy);
document.querySelectorAll("[data-srs-grade]").forEach((btn) => {
  btn.addEventListener("click", () => gradeCurrentCard(btn.dataset.srsGrade));
});

$("shuffle-btn").addEventListener("click", () => {
  shuffleArray(studyOrder);
  studyIndex = 0;
  renderStudyCard();
});

document.addEventListener("keydown", (e) => {
  if (studyView.classList.contains("hidden")) return;
  if (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
  if ((e.key === "Enter" || e.key === " ") && e.target.tagName === "BUTTON") return;
  if (e.key === " ") { e.preventDefault(); flipCard(); }
  else if (e.key === "ArrowRight") nextCard();
  else if (e.key === "ArrowLeft") prevCard();
  else if (e.key === "Escape") exitStudy();
});

/* ================= Navigation ================= */

backBtn.addEventListener("click", () => {
  if (!studyView.classList.contains("hidden")) { exitStudy(); return; }
  if (!quizView.classList.contains("hidden")) { exitQuiz(); return; }
  currentDeckId = null;
  currentTestId = null;
  renderDecks();
  renderTests();
  showView("decks");
});

/* ================= Init ================= */

(async () => {
  // On the web version, ask the browser to mark our storage as persistent so
  // it is never auto-evicted under disk pressure. Best-effort: some browsers
  // grant silently, some ignore it — either way localStorage keeps working.
  if (!chromeStorage && navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }

  const data = await loadDataAsync();
  decks = data.decks;
  tests = data.tests;
  progress = normalizeProgress(data.progress);
  renderDecks();
  renderTests();
  showView("decks");
})();
