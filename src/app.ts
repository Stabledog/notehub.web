import { validateToken, repoExists, searchNotes, getNote, updateNote, createNote, archiveNote, listAttachments, uploadAttachment, deleteAttachment, fetchAttachmentBlob, fetchAttachmentCounts, getAttachmentsRepoInfo, DEFAULT_HOST, type NoteSearchResult, type Attachment, type GitHubIssue } from './github';
import { logError, logWarn, logInfo, createLogViewer } from './logging-client';
import { parseHash, buildHash, navigate, replaceRoute, startRouter, type Route } from './router';
import { getThumb, putThumb } from './thumb-cache';
import { UI_SCALES, getUiScale, setUiScale } from './ui-scale';


const LS_TOKEN = 'notehub:token';

// veditor base URL — must be set via VITE_VEDITOR_BASE at build time.
const VEDITOR_BASE = import.meta.env.VITE_VEDITOR_BASE as string | undefined;
if (!VEDITOR_BASE) throw new Error('VITE_VEDITOR_BASE not set at build time');

// veditor API — populated by init() before use.
let veditor: typeof import('./veditor');
const LS_HOST = 'notehub:host';
const LS_DEFAULT_REPO = 'notehub:defaultRepo';
const LS_PINNED_ISSUE = 'notehub:pinnedIssue';
const LS_ATTACH_VIEW = 'notehub:attachView';

// Freshness check tuning (see checkFreshness). A buffer older than STALE_WINDOW_MS
// is treated as suspect on the next edit; focus/visibility checks use a much shorter
// debounce since "switch to this window" should catch changes almost immediately.
const STALE_WINDOW_MS = 1 * 60 * 1000;
const FOCUS_DEBOUNCE_MS = 5 * 1000;

interface AppState {
  host: string;
  token: string;
  username: string;
}

interface PinnedIssue {
  owner: string;
  repo: string;
  number: number;
}

const DEFAULT_NEW_TITLE = '\ud83c\udfab New note';
const DEFAULT_NEW_BODY = '# New note';

function getDefaultRepo(): string | null {
  return localStorage.getItem(LS_DEFAULT_REPO);
}

function getPinnedIssue(): PinnedIssue | null {
  const raw = localStorage.getItem(LS_PINNED_ISSUE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed.owner && parsed.repo && typeof parsed.number === 'number') {
      return parsed as PinnedIssue;
    }
  } catch { /* ignore */ }
  return null;
}

function isSetupComplete(): boolean {
  return getDefaultRepo() !== null;
}

function getAttachmentsRepo(): { owner: string; repo: string } | null {
  const defaultRepo = getDefaultRepo();
  if (!defaultRepo) return null;
  return getAttachmentsRepoInfo(defaultRepo);
}

async function ensureAttachmentRepo(): Promise<{ owner: string; repo: string } | null> {
  if (!state) return null;
  const ar = getAttachmentsRepo();
  if (!ar) {
    showStatus('No default repo configured — cannot use attachments.', true);
    return null;
  }
  const exists = await repoExists(state.host, state.token, ar.owner, ar.repo);
  if (!exists) {
    showStatus(`Attachments repo "${ar.owner}/${ar.repo}" not found. Create it on GitHub to use attachments.`, true);
    return null;
  }
  return ar;
}

interface NoteBuffer {
  note: NoteSearchResult;
  originalBody: string;
  originalTitle: string;
  loadedUpdatedAt: string | null;
  attachments: Attachment[];
  selectedAttachmentIndex: number;
  multiSelectedAttachments: Set<number>;
  // Freshness tracking (see checkFreshness): when this buffer's content was last
  // known to match the server, and which remote updated_at (if any) the user has
  // already dismissed a "changed upstream" banner for.
  lastFetchedAt: number;
  staleDismissedAt: string | null;
}

function createNoteBuffer(note: NoteSearchResult, body: string, title: string, updatedAt: string | null): NoteBuffer {
  return {
    note, originalBody: body, originalTitle: title, loadedUpdatedAt: updatedAt,
    attachments: [], selectedAttachmentIndex: 0, multiSelectedAttachments: new Set(),
    lastFetchedAt: Date.now(), staleDismissedAt: null,
  };
}

let state: AppState | null = null;
let newNoteTarget: { owner: string; repo: string } | null = null;
let titleHandle: ReturnType<typeof import('./veditor').createVimInput> | null = null;

// List overlay — reconciles the note list against searchNotes()'s eventual
// consistency. `add` force-shows notes the index hasn't caught up on yet
// (freshly created, or a move destination); `remove` force-hides notes we
// know are gone (a move source we just closed) even though the index may
// still list them as open for a while. Each entry converges (self-deletes)
// once a subsequent fetch confirms it, and the whole overlay expires as a
// backstop so a divergence from reality can never wedge the list permanently.
interface ListOverlay {
  add: Map<string, NoteSearchResult>;
  remove: Set<string>;
  expiresAt: number;
}
const OVERLAY_TTL_MS = 60_000;
const listOverlay: ListOverlay = { add: new Map(), remove: new Set(), expiresAt: 0 };

function noteKey(n: { owner: string; repo: string; number: number }): string {
  return `${n.owner}/${n.repo}/${n.number}`;
}

function overlayAdd(n: NoteSearchResult): void {
  listOverlay.add.set(noteKey(n), n);
  listOverlay.expiresAt = Date.now() + OVERLAY_TTL_MS;
}

function overlayRemove(n: { owner: string; repo: string; number: number }): void {
  listOverlay.remove.add(noteKey(n));
  listOverlay.expiresAt = Date.now() + OVERLAY_TTL_MS;
}

function applyListOverlay(fresh: NoteSearchResult[]): NoteSearchResult[] {
  if (Date.now() > listOverlay.expiresAt) {
    listOverlay.add.clear();
    listOverlay.remove.clear();
    return fresh;
  }
  const freshKeys = new Set(fresh.map(noteKey));
  for (const key of listOverlay.add.keys()) {
    if (freshKeys.has(key)) listOverlay.add.delete(key);
  }
  for (const key of listOverlay.remove) {
    if (!freshKeys.has(key)) listOverlay.remove.delete(key);
  }
  const kept = fresh.filter(n => !listOverlay.remove.has(noteKey(n)));
  const stillPending = [...listOverlay.add.values()].filter(n => !freshKeys.has(noteKey(n)));
  return [...stillPending, ...kept];
}

// Multi-buffer note state
const noteBuffers = new Map<string, NoteBuffer>();
let activeNoteKey: string | null = null; // "owner/repo/number"
let lastFetchedNotesList: NoteSearchResult[] = []; // cache for onListDocuments

// Freshness check state (see checkFreshness). saveInFlight prevents a background
// freshness check from racing the save path's own conflict check.
let saveInFlight = false;
let freshnessCheckInFlight = false;
let lastFocusFreshnessCheckAt = 0;

function activeBuffer(): NoteBuffer | null {
  return activeNoteKey ? (noteBuffers.get(activeNoteKey) ?? null) : null;
}

// Attachment panel state — always refers to the active buffer's note
let currentAttachments: Attachment[] = [];
let selectedAttachmentIndex = 0;
let multiSelectedAttachments = new Set<number>();

// Attachment view mode ('list' | 'grid'), persisted across sessions.
let attachmentViewMode: 'list' | 'grid' =
  localStorage.getItem(LS_ATTACH_VIEW) === 'grid' ? 'grid' : 'list';
// Session object URLs for grid thumbnails, keyed by sha; revoked on close.
const thumbObjectUrls = new Map<string, string>();
// Bumped whenever the grid is rebuilt/closed so in-flight loads can bail out.
let thumbLoadGeneration = 0;

let inBarouse = false;

// Routing state
let currentScreen: 'list' | 'edit' | 'settings' | null = null;
let currentEditKey: string | null = null; // "owner/repo/number"

function dispatchRoute(route: Route): void {
  if (!state) { showSettings(); return; }
  switch (route.screen) {
    case 'list':
      if (currentScreen === 'list') return;
      showNoteList();
      break;
    case 'edit': {
      const key = `${route.owner}/${route.repo}/${route.number}`;
      if (currentScreen === 'edit' && currentEditKey === key) return;
      openNote(route.owner, route.repo, route.number);
      break;
    }
    case 'new':
      openNewNote(route.owner, route.repo);
      break;
  }
}

/** Open a note — Ctrl/Meta modifier opens in a new tab, otherwise navigates in-place. */
function openNoteFromEvent(note: NoteSearchResult, e: { ctrlKey: boolean; metaKey: boolean }): void {
  const route: Route = { screen: 'edit', owner: note.owner, repo: note.repo, number: note.number };
  if (e.ctrlKey || e.metaKey) {
    window.open(`${location.pathname}${buildHash(route)}`, '_blank');
  } else {
    navigate(route);
  }
}

const app = document.getElementById('app')!;

export async function init(): Promise<void> {
  // Load veditor CSS + JS from Pages CDN
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  const cacheBust = `v=${Date.now()}`;
  link.href = `${VEDITOR_BASE}/veditor.css?${cacheBust}`;
  document.head.appendChild(link);

  try {
    veditor = await import(/* @vite-ignore */ `${VEDITOR_BASE}/veditor.js?${cacheBust}`);
    const badge = document.getElementById('version-badge');
    if (badge && veditor.VERSION) {
      badge.textContent += ` \u00b7 ve${veditor.VERSION}`;
    }
  } catch (err) {
    logError(`Failed to load editor from ${VEDITOR_BASE}/veditor.js: ${err instanceof Error ? err.message : err}`);
  }

  const token = localStorage.getItem(LS_TOKEN);
  const host = localStorage.getItem(LS_HOST) ?? DEFAULT_HOST;

  if (token && isSetupComplete()) {
    validateToken(host, token)
      .then(user => {
        state = { host, token, username: user.login };
        startRouter(dispatchRoute);
        dispatchRoute(parseHash(location.hash));
      })
      .catch(() => showSettings());
  } else {
    showSettings();
  }

  window.addEventListener('message', (e) => {
    if (e.data?.type !== 'barouse:activate') return;
    inBarouse = true;
    const row = document.querySelector<HTMLElement>('.note-row.selected')
      ?? document.querySelector<HTMLElement>('.note-row');
    if (row) {
      row.tabIndex = -1;
      row.focus();
    }
  });

  // Freshness check trigger: catch a note that changed upstream as soon as this
  // window/tab regains focus (see checkFreshness).
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleFocusFreshnessCheck();
  });
  window.addEventListener('focus', scheduleFocusFreshnessCheck);
}

function showSettings(error?: string): void {
  titleHandle?.destroy(); titleHandle = null;
  veditor?.destroyEditor();

  const savedHost = localStorage.getItem(LS_HOST) ?? DEFAULT_HOST;
  const savedToken = localStorage.getItem(LS_TOKEN) ?? '';
  const savedRepo = localStorage.getItem(LS_DEFAULT_REPO) ?? '';
  const savedPinned = getPinnedIssue();

  const canCancel = state !== null;

  app.innerHTML = `
    <div class="auth-screen">
      <h1>notehub</h1>
      <p>GitHub Issues as notes, with vi keybindings.</p>
      ${error ? `<div class="error">${error}</div>` : ''}
      <form id="settings-form">
        <label>GitHub Host
          <input type="text" id="settings-host" value="${escapeAttr(savedHost)}" required />
        </label>
        <label>Personal Access Token
          <input type="password" id="settings-pat" value="${escapeAttr(savedToken)}" placeholder="ghp_..." required />
        </label>
        <label>Default Repository
          <input type="text" id="settings-repo" value="${escapeAttr(savedRepo)}" placeholder="owner/repo" required />
        </label>
        <label>Pinned Issue Number <span style="color:#6c7086">(optional)</span>
          <input type="number" id="settings-pinned" value="${savedPinned?.number ?? ''}" placeholder="e.g. 7" min="1" />
        </label>
        <label>Text size <span style="color:#6c7086">(this device, applies at once)</span>
          <select id="settings-ui-scale">${UI_SCALES.map(p =>
            `<option value="${p}"${p === getUiScale() ? ' selected' : ''}>${p}%</option>`).join('')}</select>
        </label>
        <div class="settings-actions">
          <button type="submit">Save &amp; Continue</button>
          ${canCancel ? '<button type="button" id="settings-cancel">Cancel</button>' : ''}
        </div>
      </form>
    </div>
  `;

  document.getElementById('settings-ui-scale')!.addEventListener('change', (e) => {
    setUiScale(Number((e.target as HTMLSelectElement).value));
  });

  if (canCancel) {
    const cancelBack = () => showNoteList();
    document.getElementById('settings-cancel')!.addEventListener('click', cancelBack);
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { document.removeEventListener('keydown', onEsc); cancelBack(); }
    };
    document.addEventListener('keydown', onEsc);
  }

  document.getElementById('settings-form')!.addEventListener('submit', async (e) => {
    e.preventDefault();
    const host = (document.getElementById('settings-host') as HTMLInputElement).value.trim();
    const token = (document.getElementById('settings-pat') as HTMLInputElement).value.trim();
    const repoVal = (document.getElementById('settings-repo') as HTMLInputElement).value.trim();
    const pinnedVal = (document.getElementById('settings-pinned') as HTMLInputElement).value.trim();

    const parts = repoVal.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      showSettings('Repository must be in owner/repo format.');
      return;
    }

    try {
      logInfo(`Settings: Validating token for host=${host}`);
      const user = await validateToken(host, token);
      logInfo(`Settings: Token validated for user ${user.login} on ${host}`);
      localStorage.setItem(LS_HOST, host);
      localStorage.setItem(LS_TOKEN, token);
      localStorage.setItem(LS_DEFAULT_REPO, repoVal);
      state = { host, token, username: user.login };

      if (pinnedVal) {
        const num = parseInt(pinnedVal, 10);
        if (isNaN(num) || num < 1) {
          showSettings('Pinned issue must be a positive number.');
          return;
        }
        localStorage.setItem(LS_PINNED_ISSUE, JSON.stringify({ owner: parts[0], repo: parts[1], number: num }));
      } else {
        localStorage.removeItem(LS_PINNED_ISSUE);
      }

      startRouter(dispatchRoute);
      dispatchRoute(parseHash(location.hash));
    } catch (err) {
      logError(`Settings: Token validation failed for host=${host}: ${err instanceof Error ? err.message : err}`);
      showSettings(`Authentication failed: ${err instanceof Error ? err.message : err}`);
    }
  });
}

let cleanupListKeys: (() => void) | null = null;

interface SearchMatch {
  note: NoteSearchResult;
  index: number;
  context: string;
}

function performSearch(query: string, useRegex: boolean, notes: NoteSearchResult[]): SearchMatch[] | null {
  let matcher: (text: string) => { index: number; length: number } | null;

  if (useRegex) {
    let re: RegExp;
    try {
      re = new RegExp(query, 'gi');
    } catch {
      return null; // invalid regex — let caller report the error
    }
    matcher = (text: string) => {
      re.lastIndex = 0;
      const m = re.exec(text);
      return m ? { index: m.index, length: m[0].length } : null;
    };
  } else {
    const lower = query.toLowerCase();
    matcher = (text: string) => {
      const idx = text.toLowerCase().indexOf(lower);
      return idx >= 0 ? { index: idx, length: lower.length } : null;
    };
  }

  const results: SearchMatch[] = [];
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const body = n.body ?? '';
    const titleMatch = matcher(n.title);
    const bodyMatch = matcher(body);
    if (!titleMatch && !bodyMatch) continue;

    const match = bodyMatch ?? titleMatch!;
    const source = bodyMatch ? body : n.title;
    const contextRadius = 40;
    const start = Math.max(0, match.index - contextRadius);
    const end = Math.min(source.length, match.index + match.length + contextRadius);

    const before = escapeHtml(source.slice(start, match.index));
    const matched = escapeHtml(source.slice(match.index, match.index + match.length));
    const after = escapeHtml(source.slice(match.index + match.length, end));
    const prefix = start > 0 ? '...' : '';
    const suffix = end < source.length ? '...' : '';
    const context = `${prefix}${before}<mark>${matched}</mark>${after}${suffix}`;

    results.push({ note: n, index: i, context });
  }
  return results;
}

async function showNoteList(): Promise<void> {
  titleHandle?.destroy(); titleHandle = null;
  veditor?.destroyEditor();
  cleanupListKeys?.();
  cleanupListKeys = null;
  noteBuffers.clear();
  activeNoteKey = null;
  currentScreen = 'list';
  currentEditKey = null;
  replaceRoute({ screen: 'list' });

  if (!state) return;

  let notesList: NoteSearchResult[] = [];

  app.innerHTML = `
    <div class="note-list-screen">
      <header>
        <h1>notehub</h1>
        <div class="header-info">
          <span>@${state.username}</span>
          <button id="logs-btn" title="View debug logs">Logs</button>
          <button id="settings-btn" title="Settings">Settings</button>
          <button id="sign-out">Sign out</button>
        </div>
      </header>
      <div class="toolbar">
        <button id="new-note">New Note</button>
        <button id="move-notes" disabled>Move</button>
        <button id="refresh">Refresh</button>
        <span id="status-msg"></span>
      </div>
      <div id="notes-container"><p>Loading...</p></div>
      <footer class="note-list-footer">
        <span><kbd>j</kbd><kbd>k</kbd> Navigate</span>
        <span><kbd>Enter</kbd> Open note</span>
        <span><kbd>n</kbd> New note</span>
        <span><kbd>r</kbd> Refresh</span>
        <span><kbd>/</kbd> Search</span>
      </footer>
    </div>
  `;

  const container = document.getElementById('notes-container')!;
  let selectedIndex = 0;
  const selectedNoteIndices = new Set<number>();

  function updateMoveButtonState(): void {
    const btn = document.getElementById('move-notes') as HTMLButtonElement | null;
    if (!btn) return;
    btn.disabled = selectedNoteIndices.size === 0;
    btn.textContent = selectedNoteIndices.size > 0 ? `Move (${selectedNoteIndices.size})` : 'Move';
  }

  /** Binds checkbox change/click handlers for whatever `.note-select-cb` elements
   * currently exist in the container. Idempotent — safe to call after any
   * re-render (initial render, search dismiss, search results). */
  function bindNoteCheckboxes(): void {
    container.querySelectorAll<HTMLInputElement>('.note-select-cb').forEach(cb => {
      const idx = parseInt(cb.dataset.index!, 10);
      cb.checked = selectedNoteIndices.has(idx);
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) selectedNoteIndices.add(idx);
        else selectedNoteIndices.delete(idx);
        updateMoveButtonState();
      });
    });
    updateMoveButtonState();
  }

  function updateSelection() {
    const rows = container.querySelectorAll('.note-row');
    rows.forEach((row, i) => {
      row.classList.toggle('selected', i === selectedIndex);
    });
    rows[selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }

  const onListKey = (e: KeyboardEvent) => {
    // Ignore if typing in an input, or overlay is open
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (searchInputFocused) return; // let the search input handle its own keys
    if (document.getElementById('repo-picker-overlay')) return;

    if (e.key === 'n') {
      e.preventDefault();
      document.getElementById('new-note')!.click();
    } else if (e.key === 'r') {
      e.preventDefault();
      showNoteList();
    } else if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      const rows = container.querySelectorAll('.note-row');
      if (rows.length > 0) {
        selectedIndex = Math.min(selectedIndex + 1, rows.length - 1);
        updateSelection();
      }
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (selectedIndex > 0) {
        selectedIndex--;
        updateSelection();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const rows = container.querySelectorAll('.note-row');
      if (rows.length > 0) {
        const idx = parseInt(rows[selectedIndex].getAttribute('data-index')!, 10);
        const note = notesList[idx];
        openNoteFromEvent(note, e);
      }
    } else if (e.key === 'Escape' && searchActive) {
      e.preventDefault();
      dismissSearch();
    } else if (e.key === '/') {
      e.preventDefault();
      showSearchBar();
    }
  };
  document.addEventListener('keydown', onListKey);
  cleanupListKeys = () => document.removeEventListener('keydown', onListKey);

  // --- Federated search ---
  let searchBarHandle: ReturnType<typeof import('./veditor').createVimInput> | null = null;
  let searchActive = false;
  let searchInputFocused = false; // true only while the search input itself has keyboard focus
  let regexMode = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let fullTableHtml = ''; // stashed when search activates

  function showSearchBar(): void {
    if (searchActive) return;
    searchActive = true;
    searchInputFocused = true;

    // Stash the current table so we can restore on dismiss
    fullTableHtml = container.innerHTML;

    // Create search bar element
    const bar = document.createElement('div');
    bar.className = 'search-bar';
    bar.id = 'search-bar';
    bar.innerHTML = `
      <span class="search-slash">/</span>
      <div id="search-input-container"></div>
      <button id="search-regex-toggle" class="search-regex-toggle" title="Toggle regex (Ctrl+R)">.*</button>
      <span id="search-count" class="search-count"></span>
    `;

    // Insert before the notes container
    container.parentElement!.insertBefore(bar, container);

    // Track whether the search input has keyboard focus so onListKey knows
    // whether to handle j/k/Enter (list mode) or stay hands-off (input mode).
    bar.addEventListener('focusin', () => { searchInputFocused = true; });
    bar.addEventListener('focusout', () => { searchInputFocused = false; });

    // Create vim input for the search field
    searchBarHandle = veditor.createVimInput(
      document.getElementById('search-input-container')!,
      {
        placeholder: 'Search notes...',
        initialInsert: true,
        onEscape: dismissSearch,
        onChange: (value: string) => {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => runSearch(value), 150);
        },
        onEnter: () => {
          container.tabIndex = -1;
          container.focus();
        },
        storagePrefix: 'notehub',
      },
    );
    searchBarHandle.focus();

    updateRegexToggle();

    document.getElementById('search-regex-toggle')!.addEventListener('click', () => {
      regexMode = !regexMode;
      updateRegexToggle();
      // Re-run search with current query
      if (searchBarHandle) runSearch(searchBarHandle.getValue());
    });

    // Tab/Ctrl+R key handling while search bar is focused
    bar.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        container.tabIndex = -1;
        container.focus();
      } else if (e.key === 'r' && e.ctrlKey) {
        e.preventDefault();
        regexMode = !regexMode;
        updateRegexToggle();
        if (searchBarHandle) runSearch(searchBarHandle.getValue());
      }
    });
  }

  function updateRegexToggle(): void {
    const btn = document.getElementById('search-regex-toggle');
    if (btn) btn.classList.toggle('active', regexMode);
  }

  function dismissSearch(): void {
    if (!searchActive) return;
    searchActive = false;
    searchInputFocused = false;

    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    searchBarHandle?.destroy();
    searchBarHandle = null;

    document.getElementById('search-bar')?.remove();
    container.removeAttribute('tabindex');

    // Restore original table
    if (fullTableHtml) {
      container.innerHTML = fullTableHtml;
      fullTableHtml = '';
      rebindNoteRows();
    }
    selectedIndex = 0;
    updateSelection();
  }

  function runSearch(query: string): void {
    const countEl = document.getElementById('search-count');
    if (!query.trim()) {
      // Empty query — restore full list
      if (fullTableHtml) {
        container.innerHTML = fullTableHtml;
        rebindNoteRows();
      }
      if (countEl) countEl.textContent = '';
      selectedIndex = 0;
      updateSelection();
      return;
    }

    const matches = performSearch(query, regexMode, notesList);
    if (matches === null) {
      if (countEl) { countEl.textContent = 'invalid regex'; countEl.classList.add('error'); }
      return;
    }
    if (countEl) { countEl.textContent = `${matches.length} match${matches.length !== 1 ? 'es' : ''}`; countEl.classList.remove('error'); }
    renderSearchResults(matches);
  }

  function renderSearchResults(matches: SearchMatch[]): void {
    if (matches.length === 0) {
      container.innerHTML = '<p class="empty">No matches found.</p>';
      return;
    }

    container.innerHTML = `
      <table>
        <thead><tr><th></th><th>Title</th><th>#</th><th></th><th>Context</th><th class="col-updated">Updated</th><th class="col-repo">Repo</th></tr></thead>
        <tbody>
          ${matches.map((m, i) => `
            <tr class="note-row" data-index="${m.index}" data-result-index="${i}">
              <td><input type="checkbox" class="note-select-cb" data-index="${m.index}" onclick="event.stopPropagation()"></td>
              <td>${escapeHtml(m.note.title)}</td>
              <td>${m.note.number}</td>
              <td></td>
              <td class="search-context">${m.context}</td>
              <td class="col-updated">${new Date(m.note.updated_at).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: '2-digit' })}</td>
              <td class="col-repo"><span title="${escapeAttr(m.note.owner)}/${escapeAttr(m.note.repo)}">${escapeHtml(m.note.repo)}</span></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;

    selectedIndex = 0;
    updateSelection();
    bindNoteCheckboxes();

    // Bind click handlers for search result rows
    container.querySelectorAll('.note-row').forEach(row => {
      row.addEventListener('click', (e) => {
        const idx = parseInt(row.getAttribute('data-index')!, 10);
        const note = notesList[idx];
        openNoteFromEvent(note, e as MouseEvent);
      });
    });
  }

  // Re-bind click handlers after restoring the full table HTML
  function rebindNoteRows(): void {
    container.querySelectorAll('.copy-url-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt((btn as HTMLElement).dataset.index!, 10);
        const note = notesList[idx];
        showCopyMenu(
          btn as HTMLElement,
          notehubUrl(note.owner, note.repo, note.number),
          issueUrl(state!.host, note.owner, note.repo, note.number),
        );
      });
    });

    container.querySelectorAll('.context-menu-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        document.querySelector('.note-context-menu')?.remove();

        const idx = parseInt((btn as HTMLElement).dataset.index!, 10);
        const note = notesList[idx];
        const rect = (btn as HTMLElement).getBoundingClientRect();

        const menu = document.createElement('div');
        menu.className = 'note-context-menu';
        menu.innerHTML = `
          <button class="context-github-btn">${externalIcon} Edit on GitHub</button>
          <button class="context-delete-btn">${xIcon} Delete</button>
        `;
        menu.style.top = `${rect.bottom + 4}px`;
        menu.style.left = `${rect.right}px`;
        document.body.appendChild(menu);

        const closeMenu = () => { menu.remove(); document.removeEventListener('click', closeMenu); };
        setTimeout(() => document.addEventListener('click', closeMenu), 0);

        menu.querySelector('.context-github-btn')!.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeMenu();
          window.open(issueUrl(state!.host, note.owner, note.repo, note.number) + '#new_comment_field', '_blank');
        });

        menu.querySelector('.context-delete-btn')!.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          closeMenu();
          try {
            await archiveNote(state!.host, state!.token, note.owner, note.repo, note.number);
            const row = container.querySelector(`.note-row[data-index="${idx}"]`);
            row?.remove();
          } catch (err) {
            alert(`Failed to delete note: ${err instanceof Error ? err.message : err}`);
          }
        });
      });
    });

    container.querySelectorAll('.note-row').forEach(row => {
      row.addEventListener('click', (e) => {
        const idx = parseInt(row.getAttribute('data-index')!, 10);
        const note = notesList[idx];
        openNoteFromEvent(note, e as MouseEvent);
      });
    });

    bindNoteCheckboxes();
  }

  document.getElementById('settings-btn')!.addEventListener('click', () => showSettings());

  document.getElementById('sign-out')!.addEventListener('click', () => {
    localStorage.removeItem(LS_TOKEN);
    localStorage.removeItem(LS_HOST);
    state = null;
    showSettings();
  });

  document.getElementById('refresh')!.addEventListener('click', () => showNoteList());

  document.getElementById('logs-btn')!.addEventListener('click', () => {
    document.body.appendChild(createLogViewer());
  });

  try {
    logInfo(`Note list: Fetching notes for all configured repos`);
    const fetched = await searchNotes(state.host, state.token);
    notesList = applyListOverlay(fetched);
    // Snapshot which keys are still overlay-pending (i.e. not yet confirmed by
    // the fetch above) so rows can be marked while the index catches up.
    const overlayPendingKeys = new Set(listOverlay.add.keys());
    lastFetchedNotesList = notesList;
    logInfo(`Note list: Loaded ${notesList.length} notes`);

    // Pin the default issue to the top (if configured)
    const pinned = getPinnedIssue();
    if (pinned) {
      const isPinned = (n: NoteSearchResult) =>
        n.owner === pinned.owner && n.repo === pinned.repo && n.number === pinned.number;
      notesList.sort((a, b) => (isPinned(a) ? -1 : isPinned(b) ? 1 : 0));
    }

    document.getElementById('new-note')!.addEventListener('click', () => {
      showRepoPicker(notesList);
    });
    document.getElementById('move-notes')!.addEventListener('click', () => {
      if (selectedNoteIndices.size === 0) return;
      const selected = [...selectedNoteIndices].sort((a, b) => a - b).map(i => notesList[i]);
      showRepoPicker(notesList, {
        title: `Move ${selected.length} note${selected.length !== 1 ? 's' : ''}`,
        excludeRepos: new Set(selected.map(n => `${n.owner}/${n.repo}`)),
        onPick: (owner, repo) => { void runMove(selected, owner, repo); },
      });
    });
    if (notesList.length === 0) {
      container.innerHTML = '<p class="empty">No notes found.</p>';
      return;
    }

    container.innerHTML = `
      <table>
        <thead><tr><th></th><th>Title</th><th>#</th><th></th><th class="col-updated">Updated</th><th></th><th class="col-repo">Repo</th></tr></thead>
        <tbody>
          ${notesList.map((n, i) => `
            <tr class="note-row${overlayPendingKeys.has(noteKey(n)) ? ' note-row-recent' : ''}" data-index="${i}"${overlayPendingKeys.has(noteKey(n)) ? ` title="Recently moved — GitHub's search index is catching up"` : ''}>
              <td><input type="checkbox" class="note-select-cb" data-index="${i}" onclick="event.stopPropagation()"></td>
              <td>${escapeHtml(n.title)}<span class="attachment-count-badge" data-owner="${escapeAttr(n.owner)}" data-repo="${escapeAttr(n.repo)}" data-issue="${n.number}"></span></td>
              <td><a href="${escapeAttr(issueUrl(state!.host, n.owner, n.repo, n.number))}" target="${hashTarget(issueUrl(state!.host, n.owner, n.repo, n.number))}" class="issue-link" onclick="event.stopPropagation()">${n.number}</a></td>
              <td><button class="copy-url-btn" data-index="${i}" title="Copy URL">${clipboardIcon}</button></td>
              <td class="col-updated">${new Date(n.updated_at).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: '2-digit' })}</td>
              <td><button class="context-menu-btn" data-index="${i}" title="More actions">&#x2026;</button></td>
              <td class="col-repo"><span title="${escapeAttr(n.owner)}/${escapeAttr(n.repo)}">${escapeHtml(n.repo)}</span></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    bindNoteCheckboxes();

    container.querySelectorAll('.copy-url-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt((btn as HTMLElement).dataset.index!, 10);
        const note = notesList[idx];
        showCopyMenu(
          btn as HTMLElement,
          notehubUrl(note.owner, note.repo, note.number),
          issueUrl(state!.host, note.owner, note.repo, note.number),
        );
      });
    });

    container.querySelectorAll('.context-menu-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        // Close any existing context menu
        document.querySelector('.note-context-menu')?.remove();

        const idx = parseInt((btn as HTMLElement).dataset.index!, 10);
        const note = notesList[idx];
        const rect = (btn as HTMLElement).getBoundingClientRect();

        const menu = document.createElement('div');
        menu.className = 'note-context-menu';
        menu.innerHTML = `
          <button class="context-github-btn">${externalIcon} Edit on GitHub</button>
          <button class="context-delete-btn">${xIcon} Delete</button>
        `;
        menu.style.top = `${rect.bottom + 4}px`;
        menu.style.left = `${rect.right}px`;
        document.body.appendChild(menu);

        const closeMenu = () => { menu.remove(); document.removeEventListener('click', closeMenu); };
        // Close on next click anywhere
        setTimeout(() => document.addEventListener('click', closeMenu), 0);

        menu.querySelector('.context-github-btn')!.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeMenu();
          window.open(issueUrl(state!.host, note.owner, note.repo, note.number) + '#new_comment_field', '_blank');
        });

        menu.querySelector('.context-delete-btn')!.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          closeMenu();
          try {
            await archiveNote(state!.host, state!.token, note.owner, note.repo, note.number);
            // Remove the row from the list
            const row = container.querySelector(`.note-row[data-index="${idx}"]`);
            row?.remove();
          } catch (err) {
            alert(`Failed to delete note: ${err instanceof Error ? err.message : err}`);
          }
        });
      });
    });

    container.querySelectorAll('.note-row').forEach(row => {
      row.addEventListener('click', (e) => {
        const idx = parseInt(row.getAttribute('data-index')!, 10);
        const note = notesList[idx];
        openNoteFromEvent(note, e as MouseEvent);
      });
    });

    updateSelection();
    const firstRow = container.querySelector<HTMLElement>('.note-row.selected');
    if (firstRow) {
      firstRow.tabIndex = -1;
      firstRow.focus();
    }

    // Async: fetch attachment counts per unique repo and populate badges
    loadAttachmentBadges(notesList).catch(() => {});
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logError(`Note list: Failed to load notes: ${msg}`);
    document.getElementById('notes-container')!.innerHTML =
      `<p class="error">Failed to load notes: ${msg}</p>`;
  }
}

async function loadAttachmentBadges(_notes: NoteSearchResult[]): Promise<void> {
  if (!state) return;
  const ar = getAttachmentsRepo();
  if (!ar) return;

  const counts = await fetchAttachmentCounts(state.host, state.token, ar.owner, ar.repo);
  document.querySelectorAll<HTMLElement>('.attachment-count-badge').forEach(badge => {
    const key = `${badge.dataset.owner}/${badge.dataset.repo}/${badge.dataset.issue}`;
    const count = counts.get(key);
    if (count) badge.textContent = ` 📎${count}`;
  });
}

function showRepoPicker(
  notesList: NoteSearchResult[],
  opts?: { title?: string; onPick?: (owner: string, repo: string) => void; excludeRepos?: Set<string> },
): void {
  // Remove existing picker if any
  document.getElementById('repo-picker-overlay')?.remove();

  const onPick = opts?.onPick ?? openNewNote;
  const title = opts?.title ?? 'Select repository';

  // Extract unique owner/repo pairs, sorted with default repo first
  const repoSet = new Map<string, { owner: string; repo: string }>();
  // Always include the default repo if configured (unless excluded — e.g. it's
  // one of the notes being moved, and moving to its own repo is a no-op)
  const defaultRepo = getDefaultRepo();
  if (defaultRepo && !opts?.excludeRepos?.has(defaultRepo)) {
    const [defOwner, defRepo] = defaultRepo.split('/');
    repoSet.set(defaultRepo, { owner: defOwner, repo: defRepo });
  }
  for (const n of notesList) {
    const key = `${n.owner}/${n.repo}`;
    if (opts?.excludeRepos?.has(key)) continue;
    if (!repoSet.has(key)) repoSet.set(key, { owner: n.owner, repo: n.repo });
  }
  const sortedRepos = Array.from(repoSet.entries()).sort((a, b) => {
    if (defaultRepo) {
      if (a[0] === defaultRepo) return -1;
      if (b[0] === defaultRepo) return 1;
    }
    return a[0].localeCompare(b[0]);
  });

  const overlay = document.createElement('div');
  overlay.id = 'repo-picker-overlay';
  overlay.innerHTML = `
    <div class="repo-picker">
      <h2>${escapeHtml(title)}</h2>
      <div class="repo-list">
        ${sortedRepos.map(([key, r]) => `
          <button class="repo-option" data-owner="${escapeAttr(r.owner)}" data-repo="${escapeAttr(r.repo)}">${escapeHtml(key)}</button>
        `).join('')}
      </div>
      <div class="repo-other">
        <label>Other
          <input type="text" id="repo-other-input" placeholder="owner/repo" />
        </label>
        <button id="repo-other-go">Go</button>
      </div>
    </div>
  `;

  app.appendChild(overlay);

  // Close on overlay background click
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });

  // Close on Escape
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { overlay.remove(); document.removeEventListener('keydown', onKey); }
  };
  document.addEventListener('keydown', onKey);

  // Repo buttons
  overlay.querySelectorAll('.repo-option').forEach(btn => {
    btn.addEventListener('click', () => {
      const owner = (btn as HTMLElement).dataset.owner!;
      const repo = (btn as HTMLElement).dataset.repo!;
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      onPick(owner, repo);
    });
  });

  // Other input
  const goBtn = document.getElementById('repo-other-go')!;
  const otherInput = document.getElementById('repo-other-input') as HTMLInputElement;

  const submitOther = () => {
    const val = otherInput.value.trim();
    const parts = val.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      otherInput.classList.add('error');
      return;
    }
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    onPick(parts[0], parts[1]);
  };

  goBtn.addEventListener('click', submitOther);
  otherInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitOther();
  });
}

async function openNewNote(owner: string, repo: string): Promise<void> {
  if (!state) return;
  if (!await repoExists(state.host, state.token, owner, repo)) {
    logError(`Auth: Repo validation failed for ${owner}/${repo}`);
    alert(`Repository "${owner}/${repo}" not found. Check the owner and repo name.`);
    return;
  }
  newNoteTarget = { owner, repo };
  activeNoteKey = null;
  currentScreen = 'edit';
  currentEditKey = null;
  replaceRoute({ screen: 'new', owner, repo });
  renderEditor(DEFAULT_NEW_TITLE, DEFAULT_NEW_BODY, null);
}

// ---------------------------------------------------------------------------
// Move Note
//
// There is no delete-issue endpoint in GitHub's REST v3 API (GraphQL's
// deleteIssue mutation needs admin rights most collaborators won't have), so
// "move" is copy-then-close: create the note at the destination with a
// backlink to the source, copy its attachments, then close the source with a
// forward footer. Nothing is ever destroyed — the worst outcome of any
// failure partway through is a harmless duplicate, never lost data. That
// invariant is what allows every step below to fail forward instead of
// rolling back.
// ---------------------------------------------------------------------------

interface NoteRef { owner: string; repo: string; number: number; title?: string }

const MOVE_FROM_MARKER = '<!-- notehub:moved-from -->';
const MOVE_TO_MARKER = '<!-- notehub:moved-to -->';

function movedFromFooter(host: string, src: NoteRef): string {
  return `\n\n---\n${MOVE_FROM_MARKER}\n> Moved from [${src.owner}/${src.repo}#${src.number}](${issueUrl(host, src.owner, src.repo, src.number)})`;
}

function movedToFooter(host: string, dest: NoteRef): string {
  return `\n\n---\n${MOVE_TO_MARKER}\n> Moved to [${dest.owner}/${dest.repo}#${dest.number}](${issueUrl(host, dest.owner, dest.repo, dest.number)})`;
}

function hasMoveMarker(body: string): boolean {
  return body.includes(MOVE_FROM_MARKER) || body.includes(MOVE_TO_MARKER);
}

type MoveOutcome =
  | { status: 'moved'; src: NoteRef; dest: NoteSearchResult; attachmentsCopied: number }
  | { status: 'partial'; src: NoteRef; dest: NoteSearchResult; stage: 'attachments' | 'close';
      message: string; attachmentsCopied: number; attachmentsFailed: string[] }
  | { status: 'failed'; src: NoteRef; stage: 'fetch' | 'create'; message: string }
  | { status: 'skipped'; src: NoteRef; reason: 'aborted' };

/** fetchAttachmentBlob has no retry of its own (unlike apiFetch-backed calls) —
 * it's also the largest-payload call in the move pipeline, so give it one
 * local retry here rather than changing the shared function's behavior for
 * every caller. */
async function fetchAttachmentBlobRetried(
  host: string, token: string, owner: string, repo: string, path: string,
): Promise<{ blob: Blob; filename: string }> {
  try {
    return await fetchAttachmentBlob(host, token, owner, repo, path);
  } catch {
    return await fetchAttachmentBlob(host, token, owner, repo, path);
  }
}

async function moveOneNote(
  src: NoteSearchResult,
  dest: { owner: string; repo: string },
  attachRepo: { owner: string; repo: string } | null,
  knownAttachmentCount: number,
  onProgress: (msg: string) => void,
): Promise<MoveOutcome> {
  const srcRef: NoteRef = { owner: src.owner, repo: src.repo, number: src.number, title: src.title };
  if (!state) return { status: 'failed', src: srcRef, stage: 'fetch', message: 'Not authenticated' };
  const host = state.host, token = state.token;

  let fresh: GitHubIssue;
  try {
    onProgress(`Reading #${src.number}: ${src.title}`);
    fresh = await getNote(host, token, src.owner, src.repo, src.number);
  } catch (err) {
    return { status: 'failed', src: srcRef, stage: 'fetch', message: err instanceof Error ? err.message : String(err) };
  }

  let created: GitHubIssue;
  try {
    onProgress(`Creating in ${dest.owner}/${dest.repo}: ${fresh.title}`);
    const destBody = (fresh.body ?? '') + movedFromFooter(host, srcRef);
    created = await createNote(host, token, dest.owner, dest.repo, fresh.title, destBody);
  } catch (err) {
    return { status: 'failed', src: srcRef, stage: 'create', message: err instanceof Error ? err.message : String(err) };
  }
  const destNote: NoteSearchResult = { ...created, owner: dest.owner, repo: dest.repo };

  let attachmentsCopied = 0;
  const attachmentsFailed: string[] = [];
  if (attachRepo && knownAttachmentCount > 0) {
    let files;
    try {
      onProgress(`Checking attachments for #${src.number}`);
      files = await listAttachments(host, token, attachRepo.owner, attachRepo.repo, src.owner, src.repo, src.number);
    } catch (err) {
      return {
        status: 'partial', src: srcRef, dest: destNote, stage: 'attachments',
        message: `Could not list attachments: ${err instanceof Error ? err.message : String(err)}`,
        attachmentsCopied, attachmentsFailed,
      };
    }
    for (const file of files) {
      try {
        onProgress(`Copying attachment ${file.name}`);
        const { blob } = await fetchAttachmentBlobRetried(host, token, attachRepo.owner, attachRepo.repo, file.path);
        const base64 = await blobToBase64(blob);
        await uploadAttachment(host, token, attachRepo.owner, attachRepo.repo, dest.owner, dest.repo, created.number, file.name, base64);
        attachmentsCopied++;
      } catch (err) {
        logError(`Move: attachment copy failed for ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
        attachmentsFailed.push(file.name);
      }
    }
    if (attachmentsFailed.length > 0) {
      return {
        status: 'partial', src: srcRef, dest: destNote, stage: 'attachments',
        message: `${attachmentsFailed.length} of ${files.length} attachment(s) failed to copy`,
        attachmentsCopied, attachmentsFailed,
      };
    }
  }

  const srcBody = fresh.body ?? '';
  const closedBody = hasMoveMarker(srcBody) ? srcBody : srcBody + movedToFooter(host, destNote);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      onProgress(`Closing source #${src.number}`);
      const closed = await updateNote(host, token, src.owner, src.repo, src.number, { body: closedBody, state: 'closed' });
      if (closed.state !== 'closed') throw new Error('note was not closed');
      return { status: 'moved', src: srcRef, dest: destNote, attachmentsCopied };
    } catch (err) {
      if (attempt === 1) {
        return {
          status: 'partial', src: srcRef, dest: destNote, stage: 'close',
          message: err instanceof Error ? err.message : String(err),
          attachmentsCopied, attachmentsFailed,
        };
      }
    }
  }
  // Unreachable — the loop above always returns.
  return { status: 'moved', src: srcRef, dest: destNote, attachmentsCopied };
}

/** Sequential by design: GitHub applies secondary rate limits to content-creating
 * requests, and each note is a multi-step pipeline whose progress messages need
 * to stay honest about "note i of N" — a concurrent pool would blur that. */
async function moveNotes(
  sources: NoteSearchResult[],
  dest: { owner: string; repo: string },
  attachmentCounts: Map<string, number> | null,
  onStep: (i: number, total: number, msg: string) => void,
  shouldStop: () => boolean,
): Promise<MoveOutcome[]> {
  if (!state) return [];
  const attachRepo = getAttachmentsRepo();
  const outcomes: MoveOutcome[] = [];
  let aborted = false;

  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    const srcRef: NoteRef = { owner: src.owner, repo: src.repo, number: src.number, title: src.title };

    if (aborted || (i > 0 && shouldStop())) {
      outcomes.push({ status: 'skipped', src: srcRef, reason: 'aborted' });
      continue;
    }

    const knownCount = attachmentCounts?.get(noteKey(src)) ?? 0;
    const outcome = await moveOneNote(src, dest, attachRepo, knownCount, msg => onStep(i, sources.length, msg));
    outcomes.push(outcome);

    if (outcome.status === 'failed') {
      // 401 = dead token, 403 = permission or secondary rate limit — neither
      // will resolve itself for the remaining notes in this batch.
      const status = /^GitHub API (\d+):/.exec(outcome.message)?.[1];
      if (status === '401' || status === '403') aborted = true;
    }

    if (i < sources.length - 1) await new Promise(r => setTimeout(r, 300));
  }
  return outcomes;
}

function showMoveProgress(total: number): { update(i: number, msg: string): void; stopRequested(): boolean; close(): void } {
  document.getElementById('move-progress-overlay')?.remove();
  let stopFlag = false;

  const overlay = document.createElement('div');
  overlay.id = 'move-progress-overlay';
  overlay.innerHTML = `
    <div class="move-progress-dialog">
      <h3 id="move-progress-title">Moving 1 of ${total}...</h3>
      <p id="move-progress-detail"></p>
      <div class="move-progress-actions">
        <button id="move-progress-stop">Stop after this note</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const stopBtn = overlay.querySelector('#move-progress-stop') as HTMLButtonElement;
  stopBtn.addEventListener('click', () => {
    stopFlag = true;
    stopBtn.disabled = true;
    stopBtn.textContent = 'Stopping after current note...';
  });

  return {
    update(i: number, msg: string): void {
      const titleEl = document.getElementById('move-progress-title');
      const detailEl = document.getElementById('move-progress-detail');
      if (titleEl) titleEl.textContent = `Moving ${i + 1} of ${total}...`;
      if (detailEl) detailEl.textContent = msg;
    },
    stopRequested: () => stopFlag,
    close: () => overlay.remove(),
  };
}

function showMoveReport(outcomes: MoveOutcome[], dest: { owner: string; repo: string }): void {
  if (!state) return;
  document.getElementById('move-report-overlay')?.remove();

  const movedCount = outcomes.filter(o => o.status === 'moved').length;
  const total = outcomes.length;
  const header = `Moved ${movedCount} of ${total} note${total !== 1 ? 's' : ''} to ${dest.owner}/${dest.repo}`;

  if (movedCount === total) {
    const toast = document.createElement('div');
    toast.id = 'move-report-overlay';
    toast.className = 'move-report-toast';
    toast.textContent = header;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 1500);
    return;
  }

  const rows = outcomes.filter(o => o.status !== 'moved').map(o => {
    const srcLink = `<a href="${escapeAttr(issueUrl(state!.host, o.src.owner, o.src.repo, o.src.number))}" target="_blank">${escapeHtml(o.src.owner)}/${escapeHtml(o.src.repo)}#${o.src.number}</a>`;
    if (o.status === 'partial') {
      const destLink = `<a href="${escapeAttr(issueUrl(state!.host, o.dest.owner, o.dest.repo, o.dest.number))}" target="_blank">${escapeHtml(o.dest.owner)}/${escapeHtml(o.dest.repo)}#${o.dest.number}</a>`;
      const remedy = o.stage === 'close'
        ? 'Copy succeeded, but the source could not be closed — close it manually.'
        : 'Note copied, but not all attachments made it — check the destination and re-attach if needed.';
      return `<div class="move-report-row move-report-partial"><strong>${srcLink} → ${destLink}</strong><p>${escapeHtml(remedy)} (${escapeHtml(o.message)})</p></div>`;
    }
    if (o.status === 'failed') {
      return `<div class="move-report-row move-report-failed"><strong>${srcLink}</strong><p>Failed at ${o.stage}: ${escapeHtml(o.message)}. Source untouched.</p></div>`;
    }
    return `<div class="move-report-row move-report-skipped"><strong>${srcLink}</strong><p>Not attempted — batch stopped early. Source untouched.</p></div>`;
  }).join('');

  const reportText = [header, '', ...outcomes.map(o => {
    if (o.status === 'moved') return `MOVED    ${noteKey(o.src)} -> ${noteKey(o.dest)}`;
    if (o.status === 'partial') return `PARTIAL(${o.stage})  ${noteKey(o.src)} -> ${noteKey(o.dest)}: ${o.message}`;
    if (o.status === 'failed') return `FAILED(${o.stage})   ${noteKey(o.src)}: ${o.message}`;
    return `SKIPPED  ${noteKey(o.src)}`;
  })].join('\n');

  const overlay = document.createElement('div');
  overlay.id = 'move-report-overlay';
  overlay.innerHTML = `
    <div class="move-report-dialog">
      <h3>${escapeHtml(header)}</h3>
      <div class="move-report-rows">${rows}</div>
      <div class="move-report-actions">
        <button id="move-report-copy">Copy report</button>
        <button id="move-report-close">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.querySelector('#move-report-close')!.addEventListener('click', () => overlay.remove());
  overlay.querySelector('#move-report-copy')!.addEventListener('click', () => { void copyText(reportText); });
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}

async function runMove(selected: NoteSearchResult[], destOwner: string, destRepo: string): Promise<void> {
  if (!state || selected.length === 0) return;

  if (!await repoExists(state.host, state.token, destOwner, destRepo)) {
    alert(`Repository "${destOwner}/${destRepo}" not found. Check the owner and repo name.`);
    return;
  }

  const ar = getAttachmentsRepo();
  let attachmentCounts: Map<string, number> | null = null;
  if (ar) {
    try {
      attachmentCounts = await fetchAttachmentCounts(state.host, state.token, ar.owner, ar.repo);
    } catch {
      attachmentCounts = null;
    }
  }

  const progress = showMoveProgress(selected.length);
  const outcomes = await moveNotes(
    selected,
    { owner: destOwner, repo: destRepo },
    attachmentCounts,
    (i, _total, msg) => progress.update(i, msg),
    () => progress.stopRequested(),
  );
  progress.close();

  for (const outcome of outcomes) {
    if (outcome.status === 'moved' || outcome.status === 'partial') overlayAdd(outcome.dest);
    if (outcome.status === 'moved') overlayRemove(outcome.src);
  }

  showMoveReport(outcomes, { owner: destOwner, repo: destRepo });
  void showNoteList();
}

async function openNote(owner: string, repo: string, number: number): Promise<void> {
  if (!state) return;
  currentScreen = 'edit';
  const key = `${owner}/${repo}/${number}`;
  currentEditKey = key;
  replaceRoute({ screen: 'edit', owner, repo, number });

  // If we already have a buffer for this note, re-render it.
  // We must always call renderEditor (not the onBufferActivated shortcut) so that
  // veditor.createEditor runs, which cancels any pending auto-save timer from the
  // previous note and resets veditor's buffer manager.  Skipping createEditor leaves
  // veditor pointing at the old buffer; if its auto-save then fires it reads the old
  // content but resolves the save target via activeNoteKey (now pointing here),
  // overwriting this note with the previous one's content.
  if (noteBuffers.has(key)) {
    activeNoteKey = key;
    const buf = noteBuffers.get(key)!;
    renderEditor(buf.note.title, buf.originalBody, buf);
    void checkFreshness('switch');
    return;
  }

  app.innerHTML = `<div class="editor-screen"><p>Loading note #${number}...</p></div>`;

  try {
    logInfo(`Note: Opening note #${number} from ${owner}/${repo}`);
    const note = await getNote(state.host, state.token, owner, repo, number);
    logInfo(`Note: Loaded note #${number}: "${note.title}"`);
    const noteResult = { ...note, owner, repo };
    const buf = createNoteBuffer(noteResult, note.body ?? '', note.title, note.updated_at);
    noteBuffers.set(key, buf);
    activeNoteKey = key;
    renderEditor(note.title, buf.originalBody, buf);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logError(`Note: Failed to load note #${number}: ${msg}`);
    app.innerHTML = `<div class="editor-screen"><p class="error">Failed to load note: ${msg}</p></div>`;
  }
}

/** Update header chrome and URL when a buffer becomes active (without re-rendering the editor). */
function onBufferActivated(key: string, buf: NoteBuffer): void {
  if (activeNoteKey === key) return;
  activeNoteKey = key;
  currentEditKey = key;
  const note = buf.note;
  replaceRoute({ screen: 'edit', owner: note.owner, repo: note.repo, number: note.number });

  titleHandle?.setValue(note.title);

  const numEl = document.getElementById('note-number');
  if (numEl) numEl.innerHTML = noteNumberHtml(state!.host, note.owner, note.repo, note.number);

  // Sync attachment panel state to incoming buffer
  currentAttachments = buf.attachments;
  selectedAttachmentIndex = buf.selectedAttachmentIndex;
  multiSelectedAttachments = buf.multiSelectedAttachments;
  if (document.getElementById('attachment-panel')) {
    closeAttachmentPanel();
  }

  // A freshness banner belongs to the buffer that was active when it appeared;
  // this path doesn't re-render the editor screen, so it wouldn't otherwise be
  // cleared when switching away from that buffer.
  hideFreshnessBanner();
  void checkFreshness('switch');
}

// ---------------------------------------------------------------------------
// Freshness checks — catch a stale note *before* it becomes a save conflict.
//
// This does not replace the save-path conflict check above; it just shrinks the
// window in which a conflict can happen by refreshing the active buffer earlier:
//   - 'edit'  — the buffer just went clean->dirty (see onDirty), and it's been
//               more than STALE_WINDOW_MS since we last confirmed it was current.
//               This is the case where the window never lost focus — e.g. editing
//               continuously on machine A while machine B saved in the background.
//   - 'focus' — the window/tab just became visible. No staleness gate: switching
//               to this window shortly after another machine saved is the most
//               common case, and re-checking every time is cheap and immediate.
//   - 'switch'— veditor (or notehub's own re-open-an-existing-buffer path) just
//               activated this buffer. No staleness gate, for the same reason.
// A clean buffer is refreshed silently; a dirty one gets a dismissible banner
// instead — never a modal, and never a nag on network failure.
// ---------------------------------------------------------------------------

function isBufferDirty(buf: NoteBuffer): boolean {
  const bodyDirty = veditor.getEditorContent() !== buf.originalBody;
  const titleDirty = (titleHandle?.getValue() ?? '').trim() !== buf.originalTitle;
  return bodyDirty || titleDirty;
}

async function checkFreshness(reason: 'edit' | 'focus' | 'switch'): Promise<void> {
  if (!state || freshnessCheckInFlight || saveInFlight) return;
  const key = activeNoteKey;
  const buf = activeBuffer();
  if (!key || !buf) return; // no active note (list/settings screen, or an unsaved new note)

  if (reason === 'edit' && Date.now() - buf.lastFetchedAt < STALE_WINDOW_MS) return;

  freshnessCheckInFlight = true;
  try {
    const fresh = await getNote(state.host, state.token, buf.note.owner, buf.note.repo, buf.note.number);

    // The user may have saved, switched buffers, or navigated to the list while
    // this was in flight; only apply the result if it's still the same buffer.
    if (activeNoteKey !== key || noteBuffers.get(key) !== buf) return;

    buf.lastFetchedAt = Date.now();
    if (!buf.loadedUpdatedAt || fresh.updated_at === buf.loadedUpdatedAt) return; // not stale

    const canSilentRefresh = typeof veditor.setEditorContent === 'function';
    if (!isBufferDirty(buf) && canSilentRefresh) {
      applyRefresh(buf, fresh);
      return;
    }

    if (buf.staleDismissedAt === fresh.updated_at) return; // already warned + dismissed for this version
    showFreshnessBanner(buf, fresh);
  } catch (err) {
    // Never nag on a failed check (network blip, note deleted upstream, etc) —
    // the save-path conflict check remains the backstop of record.
    logWarn(`Note: Freshness check (${reason}) failed for #${buf.note.number}: ${err instanceof Error ? err.message : err}`);
  } finally {
    freshnessCheckInFlight = false;
  }
}

/** Apply a confirmed-fresh remote copy to the active buffer, in place. */
function applyRefresh(buf: NoteBuffer, fresh: GitHubIssue): void {
  const isStillActive = activeNoteKey !== null && noteBuffers.get(activeNoteKey) === buf;
  if (isStillActive && typeof veditor.setEditorContent === 'function') {
    veditor.setEditorContent(fresh.body ?? '');
    titleHandle?.setValue(fresh.title);
  }
  buf.originalBody = fresh.body ?? '';
  buf.originalTitle = fresh.title;
  buf.loadedUpdatedAt = fresh.updated_at;
  buf.note = { ...fresh, owner: buf.note.owner, repo: buf.note.repo };
  buf.lastFetchedAt = Date.now();
  buf.staleDismissedAt = null;
  hideFreshnessBanner();
  if (isStillActive) showStatus('Refreshed from upstream');
}

function hideFreshnessBanner(): void {
  document.getElementById('freshness-banner')?.remove();
}

function showFreshnessBanner(buf: NoteBuffer, fresh: GitHubIssue): void {
  hideFreshnessBanner();
  const screen = document.querySelector('.editor-screen');
  const container = document.getElementById('editor-container');
  if (!screen || !container) return;

  const canSilentRefresh = typeof veditor.setEditorContent === 'function';
  const bar = document.createElement('div');
  bar.id = 'freshness-banner';
  bar.className = 'freshness-banner';
  bar.innerHTML = `
    <span>This note changed upstream.</span>
    <button id="freshness-reload">Reload</button>
    <button id="freshness-keep">Keep mine</button>
  `;
  screen.insertBefore(bar, container);

  bar.querySelector('#freshness-reload')!.addEventListener('click', () => {
    if (canSilentRefresh) {
      applyRefresh(buf, fresh);
    } else {
      // Belt-and-braces fallback for an old cached veditor build without
      // setEditorContent — this should only matter if notehub was deployed
      // ahead of veditor.web. There's no in-place way to reload without it.
      location.reload();
    }
  });
  bar.querySelector('#freshness-keep')!.addEventListener('click', () => {
    buf.staleDismissedAt = fresh.updated_at;
    hideFreshnessBanner();
  });
}

/** Focus/visibility trigger, debounced so a focus+visibilitychange pair (or rapid
 * alt-tabbing) doesn't fire the check twice in quick succession. */
function scheduleFocusFreshnessCheck(): void {
  if (currentScreen !== 'edit' || !activeNoteKey || newNoteTarget || document.hidden) return;
  const now = Date.now();
  if (now - lastFocusFreshnessCheckAt < FOCUS_DEBOUNCE_MS) return;
  lastFocusFreshnessCheckAt = now;
  void checkFreshness('focus');
}

function makeSaveCallback(getBuf: () => NoteBuffer | null): () => Promise<void> {
  return async () => {
    if (!state) return;

    const body = veditor.getEditorContent();
    const title = (titleHandle?.getValue() ?? '').trim();
    const buf = getBuf();

    // Creating a new note
    if (!buf && newNoteTarget) {
      if (!title) { showStatus('Title required', true); return; }
      try {
        showStatus('Creating...');
        logInfo(`Note: Creating new note in ${newNoteTarget.owner}/${newNoteTarget.repo}`);
        const created = await createNote(state.host, state.token, newNoteTarget.owner, newNoteTarget.repo, title, body);
        logInfo(`Note: Created new note: #${created.number}`);
        const noteResult = { ...created, owner: newNoteTarget.owner, repo: newNoteTarget.repo };
        overlayAdd(noteResult);
        newNoteTarget = null;

        const key = `${noteResult.owner}/${noteResult.repo}/${noteResult.number}`;
        const newBuf = createNoteBuffer(noteResult, created.body ?? '', created.title, created.updated_at);
        noteBuffers.set(key, newBuf);
        activeNoteKey = key;
        currentEditKey = key;
        replaceRoute({ screen: 'edit', owner: noteResult.owner, repo: noteResult.repo, number: noteResult.number });

        const numEl = document.getElementById('note-number');
        if (numEl) numEl.innerHTML = noteNumberHtml(state.host, noteResult.owner, noteResult.repo, noteResult.number);
        showStatus('Created');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logError(`Note: Failed to create note: ${msg}`);
        showStatus(`Create failed: ${msg}`, true);
      }
      return;
    }

    if (!buf) return;

    const data: { title?: string; body?: string } = {};
    if (body !== buf.originalBody) data.body = body;
    if (title !== buf.originalTitle) data.title = title;

    if (Object.keys(data).length === 0) { showStatus('No changes'); return; }

    saveInFlight = true;
    try {
      showStatus('Saving...');
      logInfo(`Note: Save initiated for #${buf.note.number}`);

      const fresh = await getNote(state.host, state.token, buf.note.owner, buf.note.repo, buf.note.number);
      buf.lastFetchedAt = Date.now(); // we just talked to the server, regardless of outcome below
      if (buf.loadedUpdatedAt && fresh.updated_at !== buf.loadedUpdatedAt) {
        logWarn(`Note: Remote conflict detected for #${buf.note.number}; awaiting user choice`);
        const overwrite = await showConflictDialog();
        if (!overwrite) { logInfo(`Note: Save cancelled due to conflict`); showStatus('Save cancelled'); return; }
        logWarn(`Note: Remote conflict for #${buf.note.number}; user chose to overwrite`);
      }

      const updated = await updateNote(state.host, state.token, buf.note.owner, buf.note.repo, buf.note.number, data);
      logInfo(`Note: Save successful for #${buf.note.number}: "${updated.title}"`);
      buf.originalBody = updated.body ?? '';
      buf.originalTitle = updated.title;
      buf.loadedUpdatedAt = updated.updated_at;
      buf.note = { ...updated, owner: buf.note.owner, repo: buf.note.repo };
      buf.lastFetchedAt = Date.now();
      buf.staleDismissedAt = null;
      hideFreshnessBanner();
      showStatus('Saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logError(`Note: Save failed for #${buf.note.number}: ${msg}`);
      showStatus(`Save failed: ${msg}`, true);
    } finally {
      saveInFlight = false;
    }
  };
}

async function loadDocument(id: string): Promise<{ content: string; label: string; callbacks: import('./veditor').VEditorCallbacks }> {
  if (!state) throw new Error('Not authenticated');

  if (noteBuffers.has(id)) {
    const buf = noteBuffers.get(id)!;
    return {
      content: buf.originalBody,
      label: buf.note.title,
      callbacks: makeBufferCallbacks(() => noteBuffers.get(id) ?? null),
    };
  }

  const parts = id.split('/');
  if (parts.length !== 3) throw new Error(`Invalid document id: ${id}`);
  const [owner, repo, numStr] = parts;
  const number = parseInt(numStr, 10);

  logInfo(`Note: Loading document ${id} for new buffer`);
  const note = await getNote(state.host, state.token, owner, repo, number);
  const noteResult = { ...note, owner, repo };
  const buf = createNoteBuffer(noteResult, note.body ?? '', note.title, note.updated_at);
  noteBuffers.set(id, buf);

  return {
    content: buf.originalBody,
    label: note.title,
    callbacks: makeBufferCallbacks(() => noteBuffers.get(id) ?? null),
  };
}

function makeBufferCallbacks(getBuf: () => NoteBuffer | null): import('./veditor').VEditorCallbacks {
  return {
    onSave: makeSaveCallback(getBuf),
    onQuit: () => {
      noteBuffers.clear();
      navigate({ screen: 'list' });
    },
    isAppDirty: () => {
      const buf = getBuf();
      if (!buf) return false;
      return titleHandle?.getValue().trim() !== buf.originalTitle;
    },
    onBufferSwitch: (newId: string) => {
      const buf = noteBuffers.get(newId);
      if (buf) onBufferActivated(newId, buf);
    },
    onDirty: () => { void checkFreshness('edit'); },
    onListDocuments: async () =>
      lastFetchedNotesList.map(n => ({ id: `${n.owner}/${n.repo}/${n.number}`, label: n.title })),
    onLoadDocument: loadDocument,
  };
}

type PickerMode = 'search' | 'throw' | 'kick';

const PICKER_LABELS: Record<PickerMode, { badge: string; placeholder: string; confirmHint: string }> = {
  search: {
    badge: '',
    placeholder: 'Search all notes...',
    confirmHint: '<span><kbd>Enter</kbd> Open</span><span><kbd>Ctrl+Enter</kbd> New tab</span>',
  },
  throw: {
    badge: 'Throw',
    placeholder: 'Throw a note into a new tab...',
    confirmHint: '<span><kbd>Enter</kbd> Open in new tab</span>',
  },
  kick: {
    badge: 'Kick',
    placeholder: 'Kick current note out, load another...',
    confirmHint: '<span><kbd>Enter</kbd> Swap</span>',
  },
};

function noteRoute(note: { owner: string; repo: string; number: number }): Route {
  return { screen: 'edit', owner: note.owner, repo: note.repo, number: note.number };
}

function isActiveNote(note: { owner: string; repo: string; number: number }): boolean {
  const buf = activeBuffer();
  return !!buf && buf.note.owner === note.owner && buf.note.repo === note.repo && buf.note.number === note.number;
}

async function throwNote(note: NoteSearchResult): Promise<void> {
  if (isActiveNote(note)) await veditor.requestSave();
  window.open(`${location.pathname}${buildHash(noteRoute(note))}`, '_blank');
  showStatus(`Opened "${note.title}" in new tab`);
}

async function kickCurrentAndLoad(note: NoteSearchResult): Promise<void> {
  const chosenRoute = noteRoute(note);
  const selfKick = isActiveNote(note);
  await veditor.requestSave();
  const buf = activeBuffer();
  const failed = !buf
    || veditor.getEditorContent() !== buf.originalBody
    || (titleHandle?.getValue() ?? '').trim() !== buf.originalTitle;
  if (failed) { showStatus('Save failed — kick cancelled', true); return; }
  window.open(`${location.pathname}${buildHash(noteRoute(buf.note))}`, '_blank');
  if (selfKick) return; // second view of the same note — keep editing in place
  navigate(chosenRoute);
}

function showNotePicker(mode: PickerMode = 'search'): void {
  if (document.getElementById('global-search-overlay')) return;
  if (!state) return;

  let allNotes: NoteSearchResult[] = [];
  let gsRegexMode = false;
  let gsSelectedIndex = 0;
  let gsDebounce: ReturnType<typeof setTimeout> | null = null;
  let currentMatches: SearchMatch[] = [];
  const labels = PICKER_LABELS[mode];

  const overlay = document.createElement('div');
  overlay.id = 'global-search-overlay';
  overlay.className = `global-search-overlay${mode !== 'search' ? ` mode-${mode}` : ''}`;
  overlay.innerHTML = `
    <div class="global-search-card">
      <div class="global-search-header">
        ${labels.badge ? `<span class="global-search-badge">${labels.badge}</span>` : ''}
        <input id="gs-input" class="global-search-input" type="text" placeholder="${labels.placeholder}" autocomplete="off" spellcheck="false" />
        <button id="gs-regex" class="search-regex-toggle" title="Toggle regex (Ctrl+R)">.*</button>
        <span id="gs-count" class="search-count"></span>
      </div>
      <div id="gs-results" class="global-search-results">
        <p class="global-search-status">Loading notes...</p>
      </div>
      <div class="global-search-footer">
        <span><kbd>Tab</kbd> Results</span>
        <span><kbd>j</kbd><kbd>k</kbd> Navigate</span>
        ${labels.confirmHint}
        <span><kbd>Ctrl+R</kbd> Regex</span>
        <span><kbd>Esc</kbd> Close</span>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const input = document.getElementById('gs-input') as HTMLInputElement;
  const resultsEl = document.getElementById('gs-results')!;
  const countEl = document.getElementById('gs-count')!;
  const regexBtn = document.getElementById('gs-regex')!;

  input.focus();

  function dismiss(): void {
    overlay.remove();
    veditor?.focusEditor();
  }

  function updateRegexBtn(): void {
    regexBtn.classList.toggle('active', gsRegexMode);
  }

  function updateSelection(): void {
    resultsEl.querySelectorAll('.global-search-result').forEach((row, i) => {
      row.classList.toggle('selected', i === gsSelectedIndex);
    });
    resultsEl.querySelector('.global-search-result.selected')?.scrollIntoView({ block: 'nearest' });
  }

  function renderResults(matches: SearchMatch[]): void {
    currentMatches = matches;
    gsSelectedIndex = 0;
    if (matches.length === 0) {
      resultsEl.innerHTML = '<p class="global-search-status">No matches.</p>';
      return;
    }
    resultsEl.innerHTML = matches.map((m, i) => `
      <div class="global-search-result${i === 0 ? ' selected' : ''}" data-index="${i}">
        <span class="global-search-result-title">${escapeHtml(m.note.title)}</span>
        <span class="global-search-result-repo">${escapeHtml(m.note.repo)}</span>
        <span class="global-search-result-context search-context">${m.context}</span>
      </div>
    `).join('');

    resultsEl.querySelectorAll('.global-search-result').forEach(row => {
      const idx = parseInt((row as HTMLElement).dataset.index!, 10);
      row.addEventListener('mousemove', () => {
        if (gsSelectedIndex !== idx) { gsSelectedIndex = idx; updateSelection(); }
      });
      row.addEventListener('click', (e) => {
        gsSelectedIndex = idx;
        confirmSelection((e as MouseEvent).ctrlKey || (e as MouseEvent).metaKey);
      });
    });
  }

  function showAllNotes(): void {
    countEl.textContent = `${allNotes.length} note${allNotes.length !== 1 ? 's' : ''}`;
    countEl.classList.remove('error');
    renderResults(allNotes.map((note, index) => ({ note, index, context: '' })));
  }

  function runSearch(): void {
    const query = input.value;
    if (!query.trim()) {
      if (mode !== 'search') { showAllNotes(); return; }
      countEl.textContent = allNotes.length > 0 ? `${allNotes.length} note${allNotes.length !== 1 ? 's' : ''}` : '';
      countEl.classList.remove('error');
      resultsEl.innerHTML = '<p class="global-search-status">Type to search…</p>';
      currentMatches = [];
      return;
    }
    const matches = performSearch(query, gsRegexMode, allNotes);
    if (matches === null) {
      countEl.textContent = 'invalid regex';
      countEl.classList.add('error');
      return;
    }
    countEl.textContent = `${matches.length} match${matches.length !== 1 ? 'es' : ''}`;
    countEl.classList.remove('error');
    renderResults(matches);
  }

  function confirmSelection(withModifier: boolean): void {
    const m = currentMatches[gsSelectedIndex];
    if (!m) return;
    dismiss();
    if (mode === 'search') {
      const route = { screen: 'edit' as const, owner: m.note.owner, repo: m.note.repo, number: m.note.number };
      if (withModifier) {
        window.open(`${location.pathname}${buildHash(route)}`, '_blank');
      } else {
        navigate(route);
      }
    } else if (mode === 'throw') {
      void throwNote(m.note);
    } else {
      void kickCurrentAndLoad(m.note);
    }
  }

  input.addEventListener('input', () => {
    if (gsDebounce) clearTimeout(gsDebounce);
    if (allNotes.length > 0) gsDebounce = setTimeout(runSearch, 150);
  });

  resultsEl.tabIndex = -1;

  overlay.addEventListener('keydown', (e: KeyboardEvent) => {
    const inInput = e.target === input;
    if (e.key === 'Escape') {
      e.preventDefault();
      dismiss();
    } else if (e.key === 'Tab' && !e.shiftKey && inInput) {
      e.preventDefault();
      resultsEl.focus();
    } else if (e.key === 'Tab' && e.shiftKey && e.target === resultsEl) {
      e.preventDefault();
      input.focus();
    } else if (e.key === 'ArrowDown' || (e.key === 'j' && !inInput)) {
      e.preventDefault();
      if (currentMatches.length > 0) {
        gsSelectedIndex = Math.min(gsSelectedIndex + 1, currentMatches.length - 1);
        updateSelection();
      }
    } else if (e.key === 'ArrowUp' || (e.key === 'k' && !inInput)) {
      e.preventDefault();
      if (gsSelectedIndex > 0) { gsSelectedIndex--; updateSelection(); }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      confirmSelection(e.ctrlKey || e.metaKey);
    } else if (e.key === 'r' && e.ctrlKey) {
      e.preventDefault();
      gsRegexMode = !gsRegexMode;
      updateRegexBtn();
      if (allNotes.length > 0) runSearch();
    }
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) dismiss();
  });

  regexBtn.addEventListener('click', () => {
    gsRegexMode = !gsRegexMode;
    updateRegexBtn();
    if (allNotes.length > 0) runSearch();
  });

  searchNotes(state.host, state.token)
    .then(notes => {
      allNotes = notes;
      if (input.value.trim()) {
        runSearch();
      } else if (mode !== 'search') {
        showAllNotes();
      } else {
        countEl.textContent = `${notes.length} note${notes.length !== 1 ? 's' : ''}`;
        resultsEl.innerHTML = '<p class="global-search-status">Type to search…</p>';
      }
    })
    .catch(err => {
      resultsEl.innerHTML = `<p class="global-search-status error">Failed to load: ${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`;
    });
}

const MD_LINK_RE = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

/** Strip [title](url) decoration, leaving the bare URLs behind. */
function stripLinkDecoration(text: string): string {
  return text.replace(MD_LINK_RE, '$2');
}

/** All bare URLs in the text, in order, deduplicated. */
function extractUrls(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of stripLinkDecoration(text).matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?)]+$/, '');
    if (url && !seen.has(url)) { seen.add(url); out.push(url); }
  }
  return out;
}

function renderEditor(title: string, body: string, buf: NoteBuffer | null): void {  cleanupListKeys?.();
  cleanupListKeys = null;

  const note = buf?.note ?? null;

  app.innerHTML = `
    <div class="editor-screen">
      <header>
        <button id="back-to-list" title="Back to notes">&larr;</button>
        <div id="note-title-container"></div>
        <span id="note-number">${note ? noteNumberHtml(state!.host, note.owner, note.repo, note.number) : 'Title'}</span>
        ${note ? `<button id="copy-note-url" class="copy-url-btn" title="Copy URL">${clipboardIcon}</button>` : ''}
        ${note ? `<button id="attachment-toggle-btn" class="attachment-toggle-btn" title="Attachments (ga)">${paperclipIcon}</button>` : ''}
        ${note ? `<button id="screen-capture-btn" class="screen-capture-btn" title="Screen capture (gS)">${cameraIcon}</button>` : ''}
        <button id="icon-insert-btn" class="icon-insert-btn" title="Insert icon (Ctrl+.)">${smileIcon}</button>
        ${note ? `<button id="delete-note-btn" class="delete-note-btn" title="Delete note">${xIcon}</button>` : ''}
        <span id="status-msg"></span>
      </header>
      <div id="editor-container"></div>
    </div>
  `;

  document.getElementById('back-to-list')!.addEventListener('click', () => {
    veditor.requestQuit();
  });

  const copyBtn = document.getElementById('copy-note-url');
  if (copyBtn && note) {
    const n = note;
    copyBtn.addEventListener('click', () => {
      showCopyMenu(
        copyBtn as HTMLElement,
        notehubUrl(n.owner, n.repo, n.number),
        issueUrl(state!.host, n.owner, n.repo, n.number),
      );
    });
  }

  document.getElementById('attachment-toggle-btn')?.addEventListener('click', () => toggleAttachmentPanel());
  document.getElementById('screen-capture-btn')?.addEventListener('click', () => handleScreenCapture());
  document.getElementById('delete-note-btn')?.addEventListener('click', () => handleDelete());
  document.getElementById('icon-insert-btn')!.addEventListener('click', (e) => {
    e.stopPropagation();
    showIconPalette();
  });

  titleHandle = veditor.createVimInput(
    document.getElementById('note-title-container')!,
    {
      value: title,
      onEnter: () => veditor.focusEditor(),
      onEscape: () => veditor.focusEditor(),
      storagePrefix: 'notehub',
    },
  );

  const initialCallbacks = makeBufferCallbacks(
    () => activeNoteKey ? (noteBuffers.get(activeNoteKey) ?? null) : null,
  );

  veditor.createEditor(document.getElementById('editor-container')!, body, initialCallbacks, {
    storagePrefix: 'notehub',
    autoSaveMs: veditor.getAutoSaveMs(),
    initialBufferId: activeNoteKey ?? undefined,
    initialBufferLabel: title,
    normalMappings: {
      'gt': () => titleHandle!.focus(),
      'ga': () => toggleAttachmentPanel(),
      'gS': () => handleScreenCapture(),
      'gs': () => showNotePicker('search'),
      'gT': () => showNotePicker('throw'),
      'gk': () => showNotePicker('kick'),
    },
    exCommands: {
      throw: () => showNotePicker('throw'),
      kick: () => showNotePicker('kick'),
      icon: () => showIconPalette(),
    },
    helpSections: [
      {
        title: 'notehub — Normal mode',
        entries: [
          ['gt', 'Focus title input'],
          ['ga', 'Toggle attachment panel'],
          ['gS', 'Screen capture'],
          ['gs', 'Search all notes'],
          ['gT', 'Throw a note into a new tab (:throw)'],
          ['gk', 'Kick current note to a new tab, load another (:kick)'],
        ],
      },
      {
        title: 'notehub — Any mode',
        entries: [
          ['Ctrl+.', 'Insert icon palette (:icon) — 1-9/0 picks, Esc cancels'],
        ],
      },
      {
        title: 'notehub — Note list (outside editor)',
        entries: [
          ['j / k', 'Navigate notes'],
          ['n', 'New note'],
          ['r', 'Refresh note list'],
          ['/', 'Open search bar'],
        ],
      },
    ],
  });

  // Intercept image pastes: upload to attachments repo and insert markdown ref
  document.getElementById('editor-container')!.addEventListener('paste', (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const blob = item.getAsFile();
        if (!blob) return;
        const ext = item.type.split('/')[1] || 'png';
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const file = new File([blob], `screenshot-${ts}.${ext}`, { type: item.type });
        uploadAndInsertImage(file).catch(err => showStatus(`Screenshot upload failed: ${err instanceof Error ? err.message : err}`, true));
        return;
      }
    }
  });

  // Ctrl+. opens the icon palette from either vim mode (cf. Windows' Win+.).
  document.getElementById('editor-container')!.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === '.' && e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      showIconPalette();
    }
  }, { capture: true });

  // Intercept URL drops (e.g. dragged from the browser address bar): insert
  // each bare URL on its own new line below the cursor's line. The drop text
  // is regex-scanned for URLs rather than trusted as-is, so any
  // [title](url) decoration applied outside our code is stripped. Only
  // claimed when the drop carries nothing but URLs — anything else falls
  // through to the default handler.
  document.getElementById('editor-container')!.addEventListener('drop', (e: DragEvent) => {
    const dt = e.dataTransfer;
    if (!dt) return;
    // NOTE: do not bail when dt.files is non-empty. Edge/Windows presents an
    // address-bar URL drag as a .url *file*; the text flavors still carry the
    // URL, and the claim checks below are the decider. Pure file drops carry
    // no URL text and fall through to the attachment flow exactly as before.
    let text = dt.getData('text/uri-list') || dt.getData('text/plain');
    if (!text) return;
    // Windows drag sources (Edge, shell) may deliver the .url file format
    // ("[InternetShortcut]\nURL=<url>") instead of a bare URL — normalize it
    // before the nothing-but-URLs claim check below.
    const shortcut = text.match(/^\s*\[InternetShortcut\]\s*\r?\nURL=(\S+)\s*$/i);
    if (shortcut) text = shortcut[1];
    const urls = extractUrls(text);
    if (urls.length === 0) return;
    if (stripLinkDecoration(text).replace(URL_RE, '').trim() !== '') return;
    // The deployed veditor bundle may predate insertLineBelowCursor; fall
    // through to CodeMirror's default drop when it's unavailable.
    if (typeof veditor.insertLineBelowCursor !== 'function') return;
    e.preventDefault();
    e.stopPropagation();
    for (const url of urls) veditor.insertLineBelowCursor(url);
  }, { capture: true });

  // Auto-open attachment panel if the note already has attachments
  if (note) {
    const ar = getAttachmentsRepo();
    if (ar) {
      listAttachments(state!.host, state!.token, ar.owner, ar.repo, note.owner, note.repo, note.number)
        .then(attachments => {
          if (attachments.length > 0 && document.querySelector('.editor-screen')) {
            openAttachmentPanel(attachments, { skipFocus: true });
          }
        })
        .catch(() => {});
    }
  }
}


async function handleDelete(): Promise<void> {
  if (!state) return;
  const buf = activeBuffer();
  if (!buf) return;

  const confirmed = confirm(`Delete note "#${buf.note.number}: ${buf.originalTitle}"?`);
  if (!confirmed) return;

  try {
    showStatus('Deleting...');
    const result = await archiveNote(state.host, state.token, buf.note.owner, buf.note.repo, buf.note.number);

    if (result.state !== 'closed') {
      const msg = 'Delete failed: note was not closed';
      showStatus(msg, true);
      logError(msg);
      return;
    }

    logInfo(`Deleted note #${buf.note.number}: ${buf.originalTitle}`);
    showStatus('Deleted');
    setTimeout(() => { navigate({ screen: 'list' }); }, 500);
  } catch (err) {
    const msg = `Delete failed: ${err instanceof Error ? err.message : err}`;
    showStatus(msg, true);
    logError(msg);
  }
}

// ---------------------------------------------------------------------------
// Conflict Dialog
// ---------------------------------------------------------------------------

function showConflictDialog(): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.id = 'conflict-overlay';
    overlay.innerHTML = `
      <div class="conflict-dialog">
        <h3>Note changed</h3>
        <p>This note has been modified since you opened it. Saving will overwrite those changes.</p>
        <div class="conflict-actions">
          <button id="conflict-cancel">Cancel</button>
          <button id="conflict-overwrite" class="danger">Overwrite</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const cleanup = (result: boolean) => {
      overlay.remove();
      document.removeEventListener('keydown', keyHandler);
      resolve(result);
    };

    function keyHandler(e: KeyboardEvent): void {
      if (e.key === 'Escape') cleanup(false);
    }

    overlay.querySelector('#conflict-cancel')!.addEventListener('click', () => cleanup(false));
    overlay.querySelector('#conflict-overwrite')!.addEventListener('click', () => cleanup(true));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) cleanup(false);
    });
    document.addEventListener('keydown', keyHandler);
  });
}

// ---------------------------------------------------------------------------
// Attachment Panel
// ---------------------------------------------------------------------------

function toggleAttachmentPanel(): void {
  if (document.getElementById('attachment-panel')) {
    closeAttachmentPanel();
  } else {
    openAttachmentPanel();
  }
}

function closeAttachmentPanel(): void {
  closeAttachmentContextMenu();
  document.getElementById('attachment-panel')?.remove();
  currentAttachments = [];
  selectedAttachmentIndex = 0;
  multiSelectedAttachments.clear();
  thumbLoadGeneration++;
  for (const url of thumbObjectUrls.values()) URL.revokeObjectURL(url);
  thumbObjectUrls.clear();
  veditor?.focusEditor();
}

async function openAttachmentPanel(prefetchedAttachments?: Attachment[], opts?: { skipFocus?: boolean }): Promise<void> {
  const buf = activeBuffer();
  if (!buf || !state) return;

  const editorScreen = document.querySelector('.editor-screen');
  if (!editorScreen) return;

  const currentNote = buf.note;

  // Build repo link for header
  const ar = getAttachmentsRepo();
  const repoLink = ar && state && currentNote
    ? `https://${state.host}/${ar.owner}/${ar.repo}/tree/main/${currentNote.owner}/${currentNote.repo}/${currentNote.number}`
    : '';

  const panel = document.createElement('div');
  panel.id = 'attachment-panel';
  panel.className = 'attachment-panel' + (attachmentViewMode === 'grid' ? ' attachment-panel-grid' : '');
  panel.tabIndex = 0;
  panel.innerHTML = `
    <div class="attachment-panel-header">
      <span class="attachment-panel-title">
        ${paperclipIcon} Attachments
        ${repoLink ? `<a href="${repoLink}" target="_blank" class="attachment-repo-link" title="Open attachments folder on GitHub">\u2197</a>` : ''}
      </span>
      <span id="attachment-panel-version" class="attachment-panel-version"></span>
      <button id="attachment-close-btn" class="attachment-close-btn" title="Close (Esc)">\u2715</button>
    </div>
    <div id="attachment-list" class="attachment-list"><p class="attachment-loading">Loading...</p></div>
    <div class="attachment-panel-footer">
      <span class="footer-action" data-action="navigate"><kbd>j</kbd><kbd>k</kbd> Nav</span>
      <span class="footer-action" data-action="select"><kbd>Space</kbd> Select</span>
      <span class="footer-action" data-action="view"><kbd>v</kbd> <span id="attach-view-label">Grid</span></span>
      <span class="footer-action" data-action="upload"><kbd>a</kbd> Upload</span>
      <span class="footer-action" data-action="download"><kbd>Enter</kbd> Download</span>
      <span class="footer-action" data-action="preview"><kbd>p</kbd> Preview</span>
      <span class="footer-action" data-action="copylink"><kbd>y</kbd> Copy link</span>
      <span class="footer-action" data-action="delete"><kbd>x</kbd> Delete</span>
      <span class="footer-action" data-action="close"><kbd>Esc</kbd> Close</span>
    </div>
  `;

  // The fixed #version-badge would sit on top of the panel footer, so CSS hides
  // it while the panel exists (body:has(#attachment-panel)) and the header shows
  // a copy. Copied, not moved: #version-badge stays the single source of the text
  // (main.ts + the veditor suffix in init()), and nothing has to put it back on
  // the many paths that remove the panel.
  const srcBadge = document.getElementById('version-badge');
  const panelBadge = panel.querySelector<HTMLElement>('#attachment-panel-version')!;
  if (srcBadge) {
    panelBadge.textContent = srcBadge.textContent;
    panelBadge.title = srcBadge.title;
  } else {
    panelBadge.remove();
  }

  editorScreen.appendChild(panel);
  updateViewToggleChip();
  if (!opts?.skipFocus) panel.focus();

  document.getElementById('attachment-close-btn')!.addEventListener('click', (e) => {
    e.stopPropagation();
    closeAttachmentPanel();
  });

  // Clickable footer actions
  panel.querySelectorAll('.footer-action[data-action]').forEach(el => {
    const action = (el as HTMLElement).dataset.action;
    if (action === 'navigate') return; // j/k not meaningful as click
    (el as HTMLElement).style.cursor = 'pointer';
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (action === 'select') toggleMultiSelect();
      else if (action === 'view') toggleAttachmentView();
      else if (action === 'upload') await handleAttachmentUpload();
      else if (action === 'download') await downloadSelectedAttachment();
      else if (action === 'preview') await previewSelectedAttachment();
      else if (action === 'copylink') await copySelectedAttachmentLinks();
      else if (action === 'delete') await deleteSelectedAttachments();
      else if (action === 'close') closeAttachmentPanel();
      panel.focus();
    });
  });

  panel.addEventListener('keydown', async (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeAttachmentPanel();
    } else if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      moveAttachmentSelection(1);
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveAttachmentSelection(-1);
    } else if (e.key === 'a') {
      e.preventDefault();
      await handleAttachmentUpload();
    } else if (e.key === 'Enter' || e.key === 'd') {
      e.preventDefault();
      await downloadSelectedAttachment();
    } else if (e.key === 'p') {
      e.preventDefault();
      await previewSelectedAttachment();
    } else if (e.key === ' ') {
      e.preventDefault();
      toggleMultiSelect();
    } else if (e.key === 'v' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      toggleAttachmentView();
    } else if (e.key === 'y' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      await copySelectedAttachmentLinks();
    } else if (e.key === 'x') {
      e.preventDefault();
      await deleteSelectedAttachments();
    }
  });

  // Paste an image (e.g. a Win+Shift+S screenshot) directly into the panel to
  // upload it as an attachment. Reads from the paste event's own clipboardData,
  // so it needs no clipboard permission and is unaffected by cross-origin rules.
  panel.addEventListener('paste', (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const blob = item.getAsFile();
        if (!blob) return;
        const ext = item.type.split('/')[1] || 'png';
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const file = new File([blob], `pasted-${ts}.${ext}`, { type: item.type });
        void uploadFiles([file]);
        return;
      }
    }
  });

  panel.addEventListener('dragover', (e: DragEvent) => {
    e.preventDefault();
    panel.classList.add('attachment-panel-dragover');
  });
  panel.addEventListener('dragleave', () => {
    panel.classList.remove('attachment-panel-dragover');
  });
  panel.addEventListener('drop', async (e: DragEvent) => {
    e.preventDefault();
    panel.classList.remove('attachment-panel-dragover');
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) await uploadFiles(files);
  });

  await refreshAttachmentList(prefetchedAttachments);
}

async function refreshAttachmentList(prefetched?: Attachment[]): Promise<void> {
  const buf = activeBuffer();
  if (!buf || !state) return;
  const listEl = document.getElementById('attachment-list');
  if (!listEl) return;

  if (prefetched) {
    currentAttachments = prefetched;
    buf.attachments = currentAttachments;
  } else {
    const ar = await ensureAttachmentRepo();
    if (!ar) {
      listEl.innerHTML = '<p class="attachment-error">Attachments repo not available.</p>';
      return;
    }

    try {
      currentAttachments = await listAttachments(
        state.host, state.token, ar.owner, ar.repo, buf.note.owner, buf.note.repo, buf.note.number,
      );
      buf.attachments = currentAttachments;
    } catch (err) {
      listEl.innerHTML = `<p class="attachment-error">Failed to load: ${err instanceof Error ? err.message : err}</p>`;
      return;
    }
  }

  selectedAttachmentIndex = 0;
  buf.selectedAttachmentIndex = 0;
  renderAttachmentList(listEl);
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'avif']);

function isImageAttachment(name: string): boolean {
  return IMAGE_EXTS.has(name.split('.').pop()?.toLowerCase() ?? '');
}

// Full (re)build of the attachment area for the current view mode. Attaches
// event handlers exactly once per build; selection changes afterward go through
// the lightweight updateAttachmentSelection() (class toggles only), so we never
// tear down and rebuild rows/tiles \u2014 and their <img> elements \u2014 on every j/k.
function renderAttachmentList(listEl: HTMLElement): void {
  if (currentAttachments.length === 0) {
    listEl.className = 'attachment-list';
    listEl.innerHTML = '<p class="attachment-empty">No attachments yet. Press <kbd>a</kbd> to upload.</p>';
    return;
  }
  if (attachmentViewMode === 'grid') renderAttachmentGrid(listEl);
  else renderAttachmentRows(listEl);
}

function renderAttachmentRows(listEl: HTMLElement): void {
  listEl.className = 'attachment-list';
  listEl.innerHTML = currentAttachments.map((a, i) => {
    const classes = ['attachment-row', i === selectedAttachmentIndex ? 'selected' : '', multiSelectedAttachments.has(i) ? 'multi-selected' : ''].filter(Boolean).join(' ');
    return `
    <div class="${classes}" data-index="${i}">
      <span class="attachment-checkbox">${multiSelectedAttachments.has(i) ? '\u2611' : '\u2610'}</span>
      <span class="attachment-name" title="Click to preview, Ctrl+click to download">${escapeHtml(a.name)}</span>
      <span class="attachment-size">${formatAttachmentSize(a.size)}</span>
    </div>`;
  }).join('');
  attachSelectionHandlers(listEl);
  updateAttachmentSelection(listEl);
}

function renderAttachmentGrid(listEl: HTMLElement): void {
  listEl.className = 'attachment-list attachment-grid';
  listEl.innerHTML = currentAttachments.map((a, i) => {
    const classes = ['attachment-tile', i === selectedAttachmentIndex ? 'selected' : '', multiSelectedAttachments.has(i) ? 'multi-selected' : ''].filter(Boolean).join(' ');
    const ext = (a.name.split('.').pop() ?? '').toUpperCase();
    const thumb = isImageAttachment(a.name)
      ? `<div class="attachment-thumb" title="Click to preview, Ctrl+click to download"><span class="attachment-thumb-spinner">\u2026</span></div>`
      : `<div class="attachment-thumb attachment-thumb-file" title="Click to preview, Ctrl+click to download"><span class="attachment-file-ext">${escapeHtml(ext || 'FILE')}</span></div>`;
    return `
    <div class="${classes}" data-index="${i}">
      <span class="attachment-checkbox">${multiSelectedAttachments.has(i) ? '\u2611' : '\u2610'}</span>
      ${thumb}
      <span class="attachment-name attachment-tile-caption" title="${escapeAttr(a.name)}">${escapeHtml(a.name)}</span>
    </div>`;
  }).join('');
  attachSelectionHandlers(listEl);
  updateAttachmentSelection(listEl);
  loadGridThumbnails(listEl);
}

// Wire click handlers once per full build. Works for both rows and tiles via
// the shared [data-index] / .attachment-checkbox / .attachment-name contract;
// the thumbnail area also triggers preview/download.
function attachSelectionHandlers(listEl: HTMLElement): void {
  // Track whether the panel had focus before this mousedown (a click steals it).
  let panelHadFocus = false;
  const panel = document.getElementById('attachment-panel');
  listEl.addEventListener('mousedown', () => {
    panelHadFocus = panel === document.activeElement;
  });

  listEl.querySelectorAll<HTMLElement>('[data-index]').forEach(item => {
    const idx = parseInt(item.dataset.index!, 10);

    item.querySelector('.attachment-checkbox')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!panelHadFocus) { panel?.focus(); return; }
      selectedAttachmentIndex = idx;
      if (multiSelectedAttachments.has(idx)) multiSelectedAttachments.delete(idx);
      else multiSelectedAttachments.add(idx);
      updateAttachmentSelection(listEl);
      panel?.focus();
    });

    // Name (and thumbnail) click: Ctrl/Cmd+click downloads, plain click previews.
    item.querySelectorAll('.attachment-name, .attachment-thumb').forEach(el => {
      el.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!panelHadFocus) { panel?.focus(); return; }
        selectedAttachmentIndex = idx;
        updateAttachmentSelection(listEl);
        if ((e as MouseEvent).ctrlKey || (e as MouseEvent).metaKey) {
          await downloadAttachmentByIndex(idx);
        } else {
          await previewSelectedAttachment();
        }
        panel?.focus();
      });
    });

    // Click elsewhere on the row/tile: focus-only if unfocused, else move cursor.
    item.addEventListener('click', () => {
      if (!panelHadFocus) { panel?.focus(); return; }
      selectedAttachmentIndex = idx;
      updateAttachmentSelection(listEl);
      panel?.focus();
    });

    // Right-click: our own menu with browser-worthy links. Acts on the whole
    // multi-selection if the target is part of it, else on just this item.
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const inMulti = multiSelectedAttachments.has(idx);
      const indices = inMulti ? [...multiSelectedAttachments].sort((a, b) => a - b) : [idx];
      if (!inMulti) {
        selectedAttachmentIndex = idx;
        updateAttachmentSelection(listEl);
      }
      showAttachmentContextMenu((e as MouseEvent).clientX, (e as MouseEvent).clientY, indices);
    });
  });
}

// Lightweight selection update \u2014 toggles classes/checkbox glyphs only, no DOM
// teardown. Safe to call on every navigation keystroke.
function updateAttachmentSelection(listEl: HTMLElement): void {
  listEl.querySelectorAll<HTMLElement>('[data-index]').forEach(item => {
    const idx = parseInt(item.dataset.index!, 10);
    const isMulti = multiSelectedAttachments.has(idx);
    item.classList.toggle('selected', idx === selectedAttachmentIndex);
    item.classList.toggle('multi-selected', isMulti);
    const cb = item.querySelector('.attachment-checkbox');
    if (cb) cb.textContent = isMulti ? '\u2611' : '\u2610';
  });
  listEl.querySelector<HTMLElement>('[data-index].selected')?.scrollIntoView({ block: 'nearest' });
}

// Browser-worthy link to a file's GitHub/GHES "blob" page — i.e. what you'd get
// by putting the file's path in the URL bar. Points at the PRIVATE attachments
// repo, so it resolves only in a browser authenticated to that repo (accepted).
function attachmentBlobUrl(a: Attachment | undefined): string | null {
  if (!a || !state) return null;
  const ar = getAttachmentsRepo();
  if (!ar) return null;
  return `https://${state.host}/${ar.owner}/${ar.repo}/blob/main/${a.path}`;
}

function attachmentsFolderUrl(): string | null {
  const buf = activeBuffer();
  const ar = getAttachmentsRepo();
  if (!buf || !ar || !state) return null;
  const n = buf.note;
  return `https://${state.host}/${ar.owner}/${ar.repo}/tree/main/${n.owner}/${n.repo}/${n.number}`;
}

async function copyAttachmentLinks(indices: number[]): Promise<void> {
  const urls = indices
    .map(i => attachmentBlobUrl(currentAttachments[i]))
    .filter((u): u is string => !!u);
  if (urls.length === 0) return;
  try {
    await copyText(urls.join('\n'));
    showStatus(urls.length === 1 ? 'Link copied' : `${urls.length} links copied`);
  } catch (err) {
    showStatus(`Copy failed: ${err instanceof Error ? err.message : err}`, true);
  }
}

// Copy links for the active selection: the multi-selection if any, else the cursor.
async function copySelectedAttachmentLinks(): Promise<void> {
  const indices = multiSelectedAttachments.size > 0
    ? [...multiSelectedAttachments].sort((a, b) => a - b)
    : [selectedAttachmentIndex];
  await copyAttachmentLinks(indices);
}

// --- Attachment right-click context menu ---------------------------------
// The menu is appended to <body> with fixed positioning so the panel's
// overflow:auto never clips it, and torn down on outside-click/Esc/scroll/resize.

function closeAttachmentContextMenu(): void {
  document.getElementById('attachment-context-menu')?.remove();
  document.removeEventListener('keydown', onContextMenuKeydown, true);
  document.removeEventListener('click', closeAttachmentContextMenu);
  window.removeEventListener('scroll', closeAttachmentContextMenu, true);
  window.removeEventListener('resize', closeAttachmentContextMenu);
}

function onContextMenuKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation(); // don't let the panel's Esc handler also close the panel
    closeAttachmentContextMenu();
    document.getElementById('attachment-panel')?.focus();
  }
}

function showAttachmentContextMenu(x: number, y: number, indices: number[]): void {
  closeAttachmentContextMenu();
  const n = indices.length;
  const actions: { label: string; run: () => void | Promise<void> }[] = [
    { label: n > 1 ? `Copy ${n} links` : 'Copy link', run: () => copyAttachmentLinks(indices) },
  ];
  if (n === 1) {
    const url = attachmentBlobUrl(currentAttachments[indices[0]]);
    if (url) actions.push({ label: 'Open in GitHub', run: () => { window.open(url, '_blank'); } });
  } else {
    const folder = attachmentsFolderUrl();
    if (folder) actions.push({ label: 'Open folder in GitHub', run: () => { window.open(folder, '_blank'); } });
  }

  const menu = document.createElement('div');
  menu.id = 'attachment-context-menu';
  menu.className = 'attachment-context-menu';
  menu.innerHTML = actions
    .map((a, i) => `<button class="attachment-context-item" data-i="${i}">${escapeHtml(a.label)}</button>`)
    .join('');
  document.body.appendChild(menu);

  // Clamp into the viewport.
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;

  menu.querySelectorAll<HTMLButtonElement>('.attachment-context-item').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation(); // keep the outside-click closer from firing first
      closeAttachmentContextMenu();
      await actions[parseInt(btn.dataset.i!, 10)].run();
      document.getElementById('attachment-panel')?.focus();
    });
  });

  // Defer the outside-click listener so the current event doesn't instantly close it.
  setTimeout(() => document.addEventListener('click', closeAttachmentContextMenu), 0);
  document.addEventListener('keydown', onContextMenuKeydown, true);
  window.addEventListener('scroll', closeAttachmentContextMenu, true);
  window.addEventListener('resize', closeAttachmentContextMenu);
}

// Simple concurrency-limited runner: process items with at most `limit` in
// flight at once. Keeps the burst of contents-API calls polite on grid open.
async function runPool<T>(items: T[], worker: (item: T) => Promise<void>, limit = 4): Promise<void> {
  let next = 0;
  const runNext = async (): Promise<void> => {
    const idx = next++;
    if (idx >= items.length) return;
    await worker(items[idx]);
    return runNext();
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runNext));
}

// Fetch image bytes for an attachment, cache-first (IndexedDB keyed by sha).
async function loadThumbBlob(a: Attachment): Promise<Blob | null> {
  const cached = await getThumb(a.sha);
  if (cached) return cached;
  const ar = getAttachmentsRepo();
  if (!ar || !state) return null;
  const { blob } = await fetchAttachmentBlob(state.host, state.token, ar.owner, ar.repo, a.path);
  await putThumb(a.sha, blob);
  return blob;
}

// Populate the <img> thumbnails for image tiles in the current grid build.
function loadGridThumbnails(listEl: HTMLElement): void {
  const myGen = ++thumbLoadGeneration;
  const images = currentAttachments
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => isImageAttachment(a.name));

  const setImg = (thumb: HTMLElement, url: string, alt: string): void => {
    const img = document.createElement('img');
    img.className = 'attachment-thumb-img';
    img.alt = alt;
    img.src = url;
    img.onerror = () => {
      thumb.classList.add('attachment-thumb-file');
      thumb.innerHTML = '<span class="attachment-file-ext">IMG</span>';
    };
    thumb.innerHTML = '';
    thumb.appendChild(img);
  };

  void runPool(images, async ({ a, i }) => {
    if (myGen !== thumbLoadGeneration) return; // grid rebuilt/closed since
    const thumb = listEl.querySelector<HTMLElement>(`[data-index="${i}"] .attachment-thumb`);
    if (!thumb || !document.body.contains(thumb)) return;

    // Reuse a session object URL if we already minted one for these bytes.
    const existing = thumbObjectUrls.get(a.sha);
    if (existing) { setImg(thumb, existing, a.name); return; }

    try {
      const blob = await loadThumbBlob(a);
      if (!blob || myGen !== thumbLoadGeneration || !document.body.contains(thumb)) return;
      let url = thumbObjectUrls.get(a.sha);
      if (!url) { url = URL.createObjectURL(blob); thumbObjectUrls.set(a.sha, url); }
      setImg(thumb, url, a.name);
    } catch {
      thumb.classList.add('attachment-thumb-file');
      thumb.innerHTML = '<span class="attachment-file-ext">ERR</span>';
    }
  }, 4);
}

function toggleAttachmentView(): void {
  attachmentViewMode = attachmentViewMode === 'grid' ? 'list' : 'grid';
  localStorage.setItem(LS_ATTACH_VIEW, attachmentViewMode);
  document.getElementById('attachment-panel')?.classList.toggle('attachment-panel-grid', attachmentViewMode === 'grid');
  const listEl = document.getElementById('attachment-list');
  if (listEl) renderAttachmentList(listEl);
  updateViewToggleChip();
  document.getElementById('attachment-panel')?.focus();
}

function updateViewToggleChip(): void {
  const label = document.getElementById('attach-view-label');
  if (label) label.textContent = attachmentViewMode === 'grid' ? 'List' : 'Grid';
}

function moveAttachmentSelection(delta: number): void {
  if (currentAttachments.length === 0) return;
  selectedAttachmentIndex = Math.max(0, Math.min(currentAttachments.length - 1, selectedAttachmentIndex + delta));
  const listEl = document.getElementById('attachment-list');
  if (listEl) updateAttachmentSelection(listEl);
}

/** Blob → base64, chunked to avoid blowing the call stack on String.fromCharCode
 * for large files. */
async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const CHUNK = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function uploadAndInsertImage(file: File): Promise<void> {
  const buf = activeBuffer();
  if (!buf || !state) return;
  const note = buf.note;

  const ar = await ensureAttachmentRepo();
  if (!ar) return;

  showStatus('Uploading screenshot...');
  const base64 = await blobToBase64(file);

  const attachment = await uploadAttachment(
    state.host, state.token, ar.owner, ar.repo,
    note.owner, note.repo, note.number,
    file.name, base64,
  );

  const rawUrl = `https://${state.host}/${ar.owner}/${ar.repo}/raw/main/${attachment.path}`;
  veditor.insertAtCursor(`\n![screenshot](${rawUrl})\n`);
  showStatus('Screenshot inserted');
}

async function handleScreenCapture(): Promise<void> {
  if (!activeBuffer()?.note || !state) return;
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
    const track = stream.getVideoTracks()[0];
    const video = document.createElement('video');
    video.srcObject = stream;
    await video.play();
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    track.stop();
    canvas.toBlob(async blob => {
      if (!blob) { showStatus('Screen capture failed', true); return; }
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const file = new File([blob], `screenshot-${ts}.png`, { type: 'image/png' });
      await uploadAndInsertImage(file).catch(err => showStatus(`Screenshot upload failed: ${err instanceof Error ? err.message : err}`, true));
    }, 'image/png');
  } catch (err) {
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (err instanceof Error && err.name !== 'NotAllowedError') {
      showStatus(`Screen capture failed: ${err.message}`, true);
    }
  }
}

async function uploadFiles(files: File[]): Promise<void> {
  const buf = activeBuffer();
  if (!buf || !state || files.length === 0) return;

  // Capture note at upload start time so mid-upload buffer switches land on the right note
  const uploadNote = buf.note;

  const ar = await ensureAttachmentRepo();
  if (!ar) return;

  // Fetch current SHA list once for all files
  let existingShas: Record<string, string> = {};
  try {
    const fresh = await listAttachments(
      state!.host, state!.token, ar.owner, ar.repo, uploadNote.owner, uploadNote.repo, uploadNote.number,
    );
    existingShas = Object.fromEntries(fresh.map(a => [a.name, a.sha]));
  } catch { /* ignore — treat as new files */ }

  const uploadedLinks: string[] = [];
  const failed: string[] = [];
  const failReasons: string[] = [];

  for (const file of files) {
    try {
      showStatus(`Uploading ${uploadedLinks.length + 1}/${files.length}...`);
      logInfo(`Attachment: Uploading ${file.name}`);

      const base64 = await blobToBase64(file);

      const attachment = await uploadAttachment(
        state!.host, state!.token, ar.owner, ar.repo,
        uploadNote.owner, uploadNote.repo, uploadNote.number,
        file.name, base64, existingShas[file.name],
      );

      logInfo(`Attachment: Uploaded ${file.name} (${file.size} bytes)`);

      const rawUrl = `https://${state!.host}/${ar.owner}/${ar.repo}/raw/main/${attachment.path}`;
      uploadedLinks.push(`[${file.name}](${rawUrl})`);

      const existingIdx = currentAttachments.findIndex(a => a.name === file.name);
      if (existingIdx >= 0) {
        currentAttachments[existingIdx] = attachment;
      } else {
        currentAttachments.push(attachment);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logError(`Attachment: Upload failed for ${file.name}: ${msg}`);
      failed.push(file.name);
      failReasons.push(`${file.name}: ${msg}`);
    }
  }

  const listEl = document.getElementById('attachment-list');
  if (listEl) renderAttachmentList(listEl);

  if (uploadedLinks.length > 0) {
    let copied = false;
    try {
      await copyText(uploadedLinks.join('\n'));
      copied = true;
    } catch (err) {
      logError(`Attachment: clipboard write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const base = uploadedLinks.length === 1
      ? (copied ? 'Uploaded — link copied' : 'Uploaded')
      : (copied
          ? `Uploaded ${uploadedLinks.length} files — links copied`
          : `Uploaded ${uploadedLinks.length} files`);
    showStatus(failed.length > 0 ? `${base} (${failed.length} failed)` : base, failed.length > 0);
  } else {
    showStatus(`Upload failed: ${failReasons.join('; ')}`, true);
  }

  document.getElementById('attachment-panel')?.focus();
}

async function handleAttachmentUpload(): Promise<void> {
  if (!activeBuffer() || !state) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.onchange = async () => {
    await uploadFiles(Array.from(input.files || []));
  };
  input.click();
}

async function downloadAttachmentByIndex(idx: number): Promise<void> {
  const a = currentAttachments[idx];
  if (!a || !activeBuffer() || !state) return;
  const ar = getAttachmentsRepo();
  if (!ar) return;
  try {
    showStatus('Downloading...');
    const { blob, filename } = await fetchAttachmentBlob(
      state.host, state.token, ar.owner, ar.repo, a.path,
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 100);
    showStatus('');
  } catch (err) {
    showStatus(`Download failed: ${err instanceof Error ? err.message : err}`, true);
  }
}

async function downloadSelectedAttachment(): Promise<void> {
  // Honor multi-select (like delete): download all checked items, else the cursor item.
  const indices = multiSelectedAttachments.size > 0
    ? [...multiSelectedAttachments].sort((a, b) => a - b)
    : [selectedAttachmentIndex];
  for (const idx of indices) {
    await downloadAttachmentByIndex(idx);
  }
}

async function previewSelectedAttachment(): Promise<void> {
  const a = currentAttachments[selectedAttachmentIndex];
  if (!a || !activeBuffer() || !state) return;
  const ar = getAttachmentsRepo();
  if (!ar) return;
  try {
    showStatus('Loading preview...');
    const { blob } = await fetchAttachmentBlob(
      state.host, state.token, ar.owner, ar.repo, a.path,
    );
    const ext = a.name.split('.').pop()?.toLowerCase() ?? '';
    const mimeTypes: Record<string, string> = {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
      webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
      pdf: 'application/pdf', txt: 'text/plain', md: 'text/plain',
      json: 'application/json', csv: 'text/csv', html: 'text/html',
    };
    const typed = mimeTypes[ext] ? new Blob([blob], { type: mimeTypes[ext] }) : blob;
    const url = URL.createObjectURL(typed);
    window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showStatus('');
  } catch (err) {
    showStatus(`Preview failed: ${err instanceof Error ? err.message : err}`, true);
  }
}

function toggleMultiSelect(): void {
  if (currentAttachments.length === 0) return;
  if (multiSelectedAttachments.has(selectedAttachmentIndex)) {
    multiSelectedAttachments.delete(selectedAttachmentIndex);
  } else {
    multiSelectedAttachments.add(selectedAttachmentIndex);
  }
  const listEl = document.getElementById('attachment-list');
  if (listEl) updateAttachmentSelection(listEl);
}

async function deleteSelectedAttachments(): Promise<void> {
  const buf = activeBuffer();
  if (!buf || !state) return;
  const currentNote = buf.note;
  const ar = getAttachmentsRepo();
  if (!ar) return;

  // If multi-selected, delete those; otherwise delete the cursor item
  const indices = multiSelectedAttachments.size > 0
    ? [...multiSelectedAttachments].sort((a, b) => b - a) // descending for safe splicing
    : [selectedAttachmentIndex];

  const names = indices.map(i => currentAttachments[i]?.name).filter(Boolean);
  if (names.length === 0) return;

  const msg = names.length === 1 ? `Delete "${names[0]}"?` : `Delete ${names.length} attachments?\n${names.join('\n')}`;
  if (!confirm(msg)) {
    document.getElementById('attachment-panel')?.focus();
    return;
  }

  try {
    showStatus(`Deleting ${names.length === 1 ? '' : names.length + ' '}...`);
    for (const idx of indices) {
      const a = currentAttachments[idx];
      if (!a) continue;
      logInfo(`Attachment: Deleting ${a.name} from note #${currentNote?.number}`);
      await deleteAttachment(state.host, state.token, ar.owner, ar.repo, a.path, a.sha);
      logInfo(`Attachment: Deleted ${a.name}`);
    }
    showStatus(names.length === 1 ? 'Deleted' : `Deleted ${names.length} attachments`);

    // Remove from array in descending order so indices stay valid
    for (const idx of indices) {
      currentAttachments.splice(idx, 1);
    }
    multiSelectedAttachments.clear();
    selectedAttachmentIndex = Math.min(selectedAttachmentIndex, Math.max(0, currentAttachments.length - 1));
    const listEl = document.getElementById('attachment-list');
    if (listEl) renderAttachmentList(listEl);
    document.getElementById('attachment-panel')?.focus();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logError(`Attachment: Delete failed for ${names.join(', ')}: ${msg}`);
    showStatus(`Delete failed: ${err instanceof Error ? err.message : err}`, true);
    document.getElementById('attachment-panel')?.focus();
  }
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function showStatus(msg: string, isError = false): void {
  const el = document.getElementById('status-msg');
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? 'error' : 'success';
  if (!isError) {
    setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 2000);
  }
}

function escapeHtml(s: string): string {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

const clipboardIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const paperclipIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
const checkIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
const xIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
const externalIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';
const cameraIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
const smileIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>';

function copyText(text: string): Promise<void> {
  if (inBarouse) {
    window.postMessage({ type: 'barouse:clipboard-write', text }, '*');
    return Promise.resolve();
  }
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  return Promise.resolve();
}

function issueUrl(host: string, owner: string, repo: string, number: number): string {
  return `https://${host}/${owner}/${repo}/issues/${number}`;
}

function noteNumberHtml(host: string, owner: string, repo: string, number: number): string {
  const url = issueUrl(host, owner, repo, number);
  return `<a href="${escapeAttr(url)}" target="${hashTarget(url)}" class="issue-link">#${number}</a>`;
}

function notehubUrl(owner: string, repo: string, number: number): string {
  return `${location.origin}${location.pathname}${buildHash({ screen: 'edit', owner, repo, number })}`;
}

function showCopyMenu(btn: HTMLElement, nhUrl: string, ghUrl: string): void {
  // Close any existing copy menu
  document.querySelector('.copy-url-menu')?.remove();

  const rect = btn.getBoundingClientRect();
  const menu = document.createElement('div');
  menu.className = 'note-context-menu copy-url-menu';
  menu.innerHTML = `
    <button class="copy-menu-btn" data-url="${escapeAttr(nhUrl)}">Notehub URL</button>
    <button class="copy-menu-btn" data-url="${escapeAttr(ghUrl)}">GitHub URL</button>
  `;
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.left = `${rect.right}px`;
  document.body.appendChild(menu);

  const closeMenu = () => { menu.remove(); document.removeEventListener('click', closeMenu); };
  setTimeout(() => document.addEventListener('click', closeMenu), 0);

  menu.querySelectorAll('.copy-menu-btn').forEach(item => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMenu();
      const url = (item as HTMLElement).dataset.url!;
      copyText(url).then(() => {
        btn.innerHTML = checkIcon;
        setTimeout(() => { btn.innerHTML = clipboardIcon; }, 1500);
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Icon Palette
// ---------------------------------------------------------------------------

// Hardcoded on purpose (issue #3): a short list beats a full emoji catalogue.
// Order matters — position N is picked with digit key N (10th is 0).
const INSERT_ICONS = ['🎫', '🚀', '➡️', '✅', '⏰', '⚠️', '❓', '💡', '📌', '⭐'];

function showIconPalette(): void {
  document.querySelector('.icon-palette')?.remove();
  const btn = document.getElementById('icon-insert-btn');
  if (!btn) return;

  const rect = btn.getBoundingClientRect();
  const palette = document.createElement('div');
  palette.className = 'note-context-menu icon-palette';
  palette.tabIndex = -1;
  palette.innerHTML = INSERT_ICONS.map((icon, i) =>
    `<button class="icon-palette-btn" data-index="${i}" tabindex="-1">` +
    `<span class="icon-palette-key">${(i + 1) % 10}</span>${icon}</button>`,
  ).join('');
  palette.style.top = `${rect.bottom + 4}px`;
  palette.style.left = `${rect.right}px`;
  document.body.appendChild(palette);

  const buttons = Array.from(palette.querySelectorAll<HTMLElement>('.icon-palette-btn'));
  let selected = 0;
  const select = (i: number) => {
    selected = (i + buttons.length) % buttons.length;
    buttons.forEach((b, j) => b.classList.toggle('selected', j === selected));
  };

  const close = (icon?: string) => {
    palette.remove();
    document.removeEventListener('click', onOutsideClick);
    veditor.focusEditor();
    if (icon) veditor.insertAtCursor(icon);
  };
  const onOutsideClick = (e: MouseEvent) => {
    if (!palette.contains(e.target as Node)) close();
  };
  setTimeout(() => document.addEventListener('click', onOutsideClick), 0);

  buttons.forEach((b, i) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    close(INSERT_ICONS[i]);
  }));

  palette.addEventListener('keydown', (e: KeyboardEvent) => {
    e.stopPropagation();
    if (/^[0-9]$/.test(e.key)) {
      const i = (Number(e.key) + 9) % 10;
      if (i < INSERT_ICONS.length) { e.preventDefault(); close(INSERT_ICONS[i]); }
      return;
    }
    switch (e.key) {
      case 'Escape': e.preventDefault(); close(); break;
      case 'Enter': e.preventDefault(); close(INSERT_ICONS[selected]); break;
      case 'ArrowRight': case 'l': case 'Tab': e.preventDefault(); select(selected + 1); break;
      case 'ArrowLeft': case 'h': e.preventDefault(); select(selected - 1); break;
    }
  });

  select(0);
  palette.focus();
}

function hashTarget(url: string): string {
  return veditor ? veditor.hashTarget(url) : '_blank';
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
