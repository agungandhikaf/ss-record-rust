import { rectangle, drawAnnotation } from './annotation-drawing.js';
import { appWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/tauri';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog } from '@tauri-apps/api/dialog';
import { getVersion } from '@tauri-apps/api/app';
import { open as openExternal } from '@tauri-apps/api/shell';
import { fetch as tauriFetch, ResponseType } from '@tauri-apps/api/http';
import { configureCaptureNotification, getFullscreenCaptureDelayMs, showCaptureNotification, notifyCapture } from './capture-toast-settings.js';

const elements = {
  statusBadge: document.querySelector('#statusBadge'),
  flowStateCard: document.querySelector('#flowStateCard'),
  flowStateTitle: document.querySelector('#flowStateTitle'),
  flowStateDescription: document.querySelector('#flowStateDescription'),
  parentFolder: document.querySelector('#parentFolder'),
  currentTc: document.querySelector('#currentTc'),
  capturedCount: document.querySelector('#capturedCount'),
  chooseFolderBtn: document.querySelector('#chooseFolderBtn'),
  startBtn: document.querySelector('#startBtn'),
  captureBtn: document.querySelector('#captureBtn'),
  captureMarkBtn: document.querySelector('#captureMarkBtn'),
  markEditor: document.querySelector('#markEditor'),
  markCanvas: document.querySelector('#markCanvas'),
  markSaveBtn: document.querySelector('#markSaveBtn'),
  markCancelBtn: document.querySelector('#markCancelBtn'),
  captureDualWindowBtn: document.querySelector('#captureDualWindowBtn'),
  captureLongBtn: document.querySelector('#captureLongBtn'),
  captureFullscreenBtn: document.querySelector('#captureFullscreenBtn'),
  nextTcBtn: document.querySelector('#nextTcBtn'),
  markPendingBtn: document.querySelector('#markPendingBtn'),
  finishBtn: document.querySelector('#finishBtn'),
  refreshTcListBtn: document.querySelector('#refreshTcListBtn'),
  openParentBtn: document.querySelector('#openParentBtn'),
  openTcBtn: document.querySelector('#openTcBtn'),
  tcList: document.querySelector('#tcList'),
  captureShortcut: document.querySelector('#captureShortcut'),
  captureMarkShortcut: document.querySelector('#captureMarkShortcut'),
  dualWindowCaptureShortcut: document.querySelector('#dualWindowCaptureShortcut'),
  longCaptureShortcut: document.querySelector('#longCaptureShortcut'),
  nextTcShortcut: document.querySelector('#nextTcShortcut'),
  pendingShortcut: document.querySelector('#pendingShortcut'),
  finishShortcut: document.querySelector('#finishShortcut'),
  shortcutWarning: document.querySelector('#shortcutWarning'),
  lastCapturePanel: document.querySelector('#lastCapturePanel'),
  appVersion: document.querySelector('#appVersion'),
  updateStatusText: document.querySelector('#updateStatusText'),
  checkUpdateBtn: document.querySelector('#checkUpdateBtn'),
  downloadUpdateBtn: document.querySelector('#downloadUpdateBtn'),
  openReleaseBtn: document.querySelector('#openReleaseBtn'),
  toast: document.querySelector('#toast')
};

const isMac = navigator.platform.toLowerCase().includes('mac');
const GITHUB_REPO = 'agungandhikaf/ss-record-rust';
const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;
const GITHUB_RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const UPDATE_CHECK_TIMEOUT_MS = 15000;


let state = {
  parentFolder: '',
  currentTcName: '',
  currentTcFolder: '',
  currentStep: 0,
  status: 'idle',
  tcList: [],
  lastCapture: null,
  shortcuts: {
    capture: isMac ? '⌘ + Shift + S' : 'Ctrl + Shift + S',
    captureMark: isMac ? '⌘ + Shift + M' : 'Ctrl + Shift + M',
    dualWindowCapture: isMac ? '⌘ + Shift + D' : 'Ctrl + Shift + D',
    longCapture: isMac ? '⌘ + Shift + A' : 'Ctrl + Shift + A',
    fullscreenCapture: isMac ? '⌘ + Shift + 1' : 'Ctrl + Shift + 1',
    nextTc: isMac ? '⌘ + Shift + N' : 'Ctrl + Shift + N',
    pending: isMac ? '⌘ + Shift + P' : 'Ctrl + Shift + P',
    finish: isMac ? '⌘ + Shift + F' : 'Ctrl + Shift + F'
  },
  shortcutStatus: [],
  appVersion: '-',
  updateInfo: {
    checking: false,
    hasUpdate: false,
    latestVersion: '',
    downloadUrl: '',
    releaseUrl: GITHUB_RELEASES_URL,
    message: 'Klik Check Update untuk mengecek versi terbaru dari GitHub Releases.'
  }
};

let busy = false;
let appReady = false;
let folderPickerBusy = false;
let toastTimer;

function showToast(message, type = 'info') {
  window.clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle('error', type === 'error');
  elements.toast.classList.remove('hidden');
  toastTimer = window.setTimeout(() => elements.toast.classList.add('hidden'), 3600);
}

// Do not use native notifications: they can remain on-screen during the next capture.
async function notifyUser(title, body) {
  await showCaptureNotification({ title, body, error: title === 'MyTBC' });
}

function prepareCaptureNotification() {
  window.clearTimeout(toastTimer);
  elements.toast.classList.add('hidden');
  // The Rust capture guard now hides the native toast and waits for the
  // remaining compositor interval. Permission checks also stay in Rust.
}

function allButtons() {
  return [
    elements.chooseFolderBtn,
    elements.startBtn,
    elements.captureBtn,
    elements.captureMarkBtn,
    document.querySelector('#captureAreaBtn'),
    document.querySelector('#galleryBtn'),
    document.querySelector('#hideToTrayBtn'),
    elements.captureDualWindowBtn,
    elements.captureLongBtn,
    elements.captureFullscreenBtn,
    elements.nextTcBtn,
    elements.markPendingBtn,
    elements.finishBtn,
    elements.refreshTcListBtn,
    elements.openParentBtn,
    elements.openTcBtn,
    elements.checkUpdateBtn,
    elements.downloadUpdateBtn,
    elements.openReleaseBtn,
    ...elements.tcList.querySelectorAll('button'),
    ...document.querySelectorAll('#recentEvidenceList button')
  ].filter(Boolean);
}

function setBusy(isBusy) {
  busy = isBusy;
  allButtons().forEach((button) => {
    button.disabled = isBusy;
  });
}

async function saveLastParentFolder(parentFolder) {
  if (!parentFolder) return;

  try {
    // [LAST_PARENT_FOLDER_FIX]
    // Simpan lokasi parent terakhir supaya setelah aplikasi di-update, session.json lama bisa auto-dibaca.
    await invoke('save_last_parent_folder', { parentFolder });
  } catch (_) {
    // Ini bukan fitur utama. Kalau gagal, user tetap bisa Browse manual.
  }
}

async function restoreLastParentFolder() {
  try {
    const folder = await invoke('load_last_parent_folder');
    if (!folder) return false;

    const restored = await invoke('read_session', { parentFolder: folder });
    state = { ...state, ...restored, parentFolder: folder };
    showToast(`Session terakhir dibaca: ${state.currentTcName || 'belum ada TC'}`);
    return true;
  } catch (_) {
    return false;
  }
}

function normalizeVersion(version) {
  return String(version || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
}

function compareVersions(a, b) {
  const left = normalizeVersion(a).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = normalizeVersion(b).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff;
  }

  return 0;
}

function getPlatformAsset(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const platformMatchers = isMac
    ? [/mytbc.*mac.*\.dmg$/i, /mac.*\.dmg$/i, /\.dmg$/i]
    : [/mytbc.*x64.*\.exe$/i, /mytbc.*windows.*\.exe$/i, /windows.*setup.*\.exe$/i, /win.*setup.*\.exe$/i, /x64.*\.exe$/i, /\.exe$/i];

  for (const matcher of platformMatchers) {
    const asset = assets.find((item) => matcher.test(item.name || ''));
    if (asset?.browser_download_url) return asset.browser_download_url;
  }

  return release?.html_url || GITHUB_RELEASES_URL;
}


function getHeaderValue(headers, headerName) {
  if (!headers || !headerName) return '';

  if (typeof headers.get === 'function') {
    return headers.get(headerName) || '';
  }

  const targetHeader = headerName.toLowerCase();
  const match = Object.entries(headers).find(([key]) => key.toLowerCase() === targetHeader);
  if (!match) return '';

  const value = match[1];
  return Array.isArray(value) ? value.join(', ') : String(value || '');
}

function formatRateLimitReset(headers) {
  const resetUnix = Number.parseInt(getHeaderValue(headers, 'x-ratelimit-reset'), 10);
  if (!Number.isFinite(resetUnix) || resetUnix <= 0) return '';

  const resetDate = new Date(resetUnix * 1000);
  return resetDate.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getGitHubApiErrorMessage(response) {
  const status = response?.status;
  const headers = response?.headers;
  const apiMessage = typeof response?.data?.message === 'string' ? response.data.message : '';

  if (status === 404) {
    return 'Belum ada GitHub Release. Buat release/tag dulu, lalu coba Check Update lagi.';
  }

  if (status === 403) {
    const remaining = getHeaderValue(headers, 'x-ratelimit-remaining');
    const resetTime = formatRateLimitReset(headers);
    const isRateLimited = remaining === '0' || /rate limit/i.test(apiMessage);

    if (isRateLimited) {
      return `GitHub API sedang kena rate limit${resetTime ? ` sampai sekitar ${resetTime}` : ''}. Link Releases tetap bisa dibuka manual lewat tombol Open Releases.`;
    }

    return `GitHub API menolak request update checker (HTTP 403)${apiMessage ? `: ${apiMessage}` : ''}. Link Releases tetap bisa dibuka manual lewat tombol Open Releases.`;
  }

  return `Gagal cek update dari GitHub API. HTTP ${status || '-'}`;
}

async function fetchLatestReleaseWithTauriHttp() {
  // [GITHUB_UPDATE_403_FIX]
  // Pakai Tauri HTTP client agar request update punya User-Agent resmi dan tidak bergantung pada browser fetch/CORS.
  const response = await tauriFetch(GITHUB_RELEASES_API, {
    method: 'GET',
    timeout: UPDATE_CHECK_TIMEOUT_MS,
    responseType: ResponseType.JSON,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': `MyTBC/${state.appVersion || 'unknown'} update-checker`
    }
  });

  return {
    ok: response.ok,
    status: response.status,
    data: response.data,
    headers: response.headers || response.rawHeaders || {}
  };
}

async function fetchLatestReleaseWithBrowserFetch() {
  // [GITHUB_UPDATE_403_FIX]
  // Fallback untuk mode dev/browser biasa. Header User-Agent tidak bisa diset dari browser fetch.
  const response = await window.fetch(GITHUB_RELEASES_API, {
    cache: 'no-store',
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
  });

  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    data = null;
  }

  return {
    ok: response.ok,
    status: response.status,
    data,
    headers: response.headers
  };
}

async function fetchLatestRelease() {
  try {
    return await fetchLatestReleaseWithTauriHttp();
  } catch (tauriError) {
    console.warn('[GITHUB_UPDATE_403_FIX] Tauri HTTP update check failed, fallback to browser fetch:', tauriError);
    return fetchLatestReleaseWithBrowserFetch();
  }
}

function statusLabel(status) {
  const map = {
    in_progress: 'In Progress',
    pending: 'Pending',
    done: 'Done',
    empty: 'Empty'
  };
  return map[status] || status || '-';
}

function statusClass(status) {
  return ['in_progress', 'pending', 'done', 'empty'].includes(status) ? status : 'empty';
}

function getFlowUiState() {
  const hasParent = Boolean(state.parentFolder);
  const hasCurrentTc = Boolean(state.currentTcName);
  const isRecording = state.status === 'recording';
  const isFinished = state.status === 'finished';

  if (!hasParent) {
    return {
      key: 'no-folder',
      badge: 'Idle',
      title: 'Belum ada parent folder',
      description: 'Pilih parent folder dulu sebelum membuat TC001.',
      startLabel: 'Pilih Folder Dulu',
      startDisabled: true
    };
  }

  if (isRecording) {
    return {
      key: 'recording',
      badge: state.currentTcName ? `Recording ${state.currentTcName}` : 'Recording',
      title: `${state.currentTcName || 'TC'} sedang berjalan`,
      description: 'Flow sudah aktif. Sekarang gunakan Capture, Next TC, Mark Pending, atau Finish. Start dikunci agar tidak ambigu.',
      startLabel: 'Recording Aktif',
      startDisabled: true
    };
  }

  if (isFinished) {
    return {
      key: 'finished',
      badge: 'Finished',
      title: 'Flow terakhir sudah selesai',
      description: 'Klik Start TC Baru kalau mau lanjut membuat TC berikutnya pada parent folder yang sama.',
      startLabel: 'Start TC Baru',
      startDisabled: false
    };
  }

  if (hasCurrentTc) {
    return {
      key: 'resume',
      badge: 'Paused',
      title: `Session ditemukan: ${state.currentTcName}`,
      description: 'Klik Resume Flow untuk melanjutkan TC terakhir yang tersimpan.',
      startLabel: 'Resume Flow',
      startDisabled: false
    };
  }

  return {
    key: 'ready',
    badge: 'Ready',
    title: 'Siap membuat TC001',
    description: 'Klik Start Flow untuk mulai recording dan membuat folder TC001 otomatis.',
    startLabel: 'Start Flow',
    startDisabled: false
  };
}


function renderTcList() {
  const tcList = Array.isArray(state.tcList) ? state.tcList : [];

  if (!tcList.length) {
    elements.tcList.className = 'tc-list empty';
    elements.tcList.textContent = state.parentFolder
      ? 'Belum ada TC. Klik Start Flow dulu.'
      : 'Belum ada TC. Pilih parent folder lalu klik Start.';
    return;
  }

  elements.tcList.className = 'tc-list';
  elements.tcList.innerHTML = tcList
    .map((item) => {
      const isCurrent = item.tcName === state.currentTcName && state.status === 'recording';
      const canResume = state.parentFolder && item.tcName && !isCurrent;
      return `
        <div class="tc-row ${isCurrent ? 'current' : ''}">
          <div class="tc-main">
            <strong>${item.tcName}</strong>
            <span class="tc-status ${statusClass(item.status)}">${statusLabel(item.status)}</span>
          </div>
          <div class="tc-meta">
            <span>${item.stepCount || 0} screenshot</span>
            <span>${isCurrent ? 'Aktif sekarang' : item.updatedAt || ''}</span>
          </div>
          <button class="resume-btn" data-tc-name="${item.tcName}" ${canResume ? '' : 'disabled'}>${isCurrent ? 'Active' : 'Resume'}</button>
        </div>`;
    })
    .join('');
}

function render() {
  elements.parentFolder.textContent = state.parentFolder || 'Belum dipilih';
  elements.parentFolder.title = state.parentFolder || 'Belum dipilih';
  elements.currentTc.textContent = state.currentTcName || '-';
  elements.capturedCount.textContent = String(state.currentStep || 0);

  const flowUi = getFlowUiState();
  elements.statusBadge.textContent = flowUi.badge;
  elements.statusBadge.className = `status-badge ${flowUi.key}`;
  elements.flowStateCard.className = `flow-state-card ${flowUi.key}`;
  elements.flowStateTitle.textContent = flowUi.title;
  elements.flowStateDescription.textContent = flowUi.description;
  elements.startBtn.textContent = flowUi.startLabel;
  elements.startBtn.dataset.flowState = flowUi.key;

  elements.captureShortcut.textContent = state.shortcuts.capture;
  elements.captureMarkShortcut.textContent = state.shortcuts.captureMark;
  $('#areaShortcut').textContent = $('#areaShortcutSettings').textContent = isMac ? '⌘ + Shift + E' : 'Ctrl + Shift + E';
  elements.dualWindowCaptureShortcut.textContent = state.shortcuts.dualWindowCapture;
  elements.longCaptureShortcut.textContent = state.shortcuts.longCapture;
  elements.nextTcShortcut.textContent = state.shortcuts.nextTc;
  elements.pendingShortcut.textContent = state.shortcuts.pending;
  elements.finishShortcut.textContent = state.shortcuts.finish;

  const failedShortcuts = (state.shortcutStatus || []).filter((item) => !item.registered);
  if (failedShortcuts.length) {
    elements.shortcutWarning.textContent = `Ada shortcut yang gagal aktif: ${failedShortcuts.map((item) => item.accelerator).join(', ')}. Kemungkinan sedang dipakai aplikasi lain. Tombol manual tetap bisa digunakan.`;
    elements.shortcutWarning.classList.remove('hidden');
  } else {
    elements.shortcutWarning.classList.add('hidden');
  }

  void refreshRecentEvidence();

  elements.appVersion.textContent = state.appVersion || '-';
  document.querySelector('#versionTop').textContent = `v${state.appVersion || '-'}`;
  document.querySelector('#footerVersion').textContent = state.appVersion || '-';
  document.querySelector('#footerStatus').textContent = state.status === 'recording' ? 'Recording' : flowUi.badge;
  document.querySelector('#flowStatusMini').textContent = state.status === 'recording' ? '● Recording' : `● ${flowUi.badge}`;
  document.querySelector('#flowStatusMini').className = `state-dot ${flowUi.key}`;
  document.querySelector('#overviewTcSummary').textContent = Array.isArray(state.tcList) && state.tcList.length
    ? `${state.tcList.length} test cases · ${state.tcList.filter(item => item.status === 'pending').length} pending · Current: ${state.currentTcName || '-'}`
    : 'Pilih parent folder untuk mulai.';
  document.querySelector('#captureShortcutSettings').textContent = state.shortcuts.capture;


  if (state.updateInfo?.checking) {
    elements.updateStatusText.textContent = 'Sedang mengecek GitHub Releases...';
  } else {
    elements.updateStatusText.textContent = state.updateInfo?.message || 'Klik Check Update untuk mengecek versi terbaru.';
  }

  const hasDownloadUrl = Boolean(state.updateInfo?.downloadUrl);
  elements.downloadUpdateBtn.classList.toggle('hidden', !hasDownloadUrl || !state.updateInfo?.hasUpdate);
  elements.openReleaseBtn.classList.toggle('hidden', !state.updateInfo?.releaseUrl);

  renderTcList();
  void invoke('update_tray_status', {recording:state.status==='recording',tcName:state.currentTcName||'',count:Math.max(0,Number(state.tcList?.find(t=>t.tcName===state.currentTcName)?.stepCount||0))}).catch(()=>{});

  if (!busy) {
    const hasParent = Boolean(state.parentFolder);
    const isRecording = state.status === 'recording';
    elements.startBtn.disabled = flowUi.startDisabled;
    elements.captureBtn.disabled = !isRecording;
    elements.captureMarkBtn.disabled = !isRecording;
    $('#captureAreaBtn').disabled = !isRecording;
    $('#galleryBtn').disabled = !hasParent || !state.tcList?.length;
    $('#hideToTrayBtn').disabled = false;
    elements.captureDualWindowBtn.disabled = !isRecording;
    elements.captureLongBtn.disabled = !isRecording;
    elements.captureFullscreenBtn.disabled = !isRecording;
    elements.nextTcBtn.disabled = !isRecording;
    elements.markPendingBtn.disabled = !isRecording;
    elements.finishBtn.disabled = !hasParent;
    elements.refreshTcListBtn.disabled = !hasParent;
    elements.openParentBtn.disabled = !hasParent;
    elements.openTcBtn.disabled = !state.currentTcFolder;
    elements.checkUpdateBtn.disabled = Boolean(state.updateInfo?.checking);
    elements.downloadUpdateBtn.disabled = !state.updateInfo?.downloadUrl;
    elements.openReleaseBtn.disabled = !state.updateInfo?.releaseUrl;
  }
}

async function runAction(action, successMessage) {
  if (!appReady || busy || folderPickerBusy || markActive || markSaving || galleryOpen) return null;
  setBusy(true);
  try {
    const result = await action();
    if (successMessage) showToast(successMessage);
    return result;
  } catch (error) {
    const message = typeof error === 'string' ? error : error?.message || 'Terjadi error.';
    showToast(message, 'error');
    if (isMac && message.startsWith('Permission macOS:')) {
      permissionMenu.open = true;
      void refreshPermissions();
    }
    await notifyUser('MyTBC', message);
    return null;
  } finally {
    setBusy(false);
    render();
  }
}

async function chooseFolder() {
  // Browser folder picker dibuat khusus tanpa runAction/setBusy global.
  // Di beberapa mesin, dialog folder native Tauri bisa terasa freeze kalau seluruh UI dikunci.
  // Dengan cara ini hanya tombol Browse yang dikunci, sementara app tetap responsif.
  if (folderPickerBusy) return;

  folderPickerBusy = true;
  elements.chooseFolderBtn.disabled = true;
  elements.chooseFolderBtn.textContent = 'Membuka Folder Picker...';

  try {
    const selected = await openDialog({
      title: 'Pilih Parent Folder',
      directory: true,
      multiple: false
    });

    if (!selected) return;

    const folder = Array.isArray(selected) ? selected[0] : selected;
    if (!folder) return;

    state.parentFolder = folder;
    await saveLastParentFolder(folder);
    const restored = await invoke('read_session', { parentFolder: folder });
    state = { ...state, ...restored };
    showToast(state.currentTcName ? `Session ditemukan: ${state.currentTcName}` : 'Parent folder dipilih.');
  } catch (error) {
    const message = typeof error === 'string' ? error : error?.message || 'Gagal membuka folder picker.';
    showToast(message, 'error');
    await notifyUser('MyTBC', message);
  } finally {
    folderPickerBusy = false;
    elements.chooseFolderBtn.disabled = false;
    elements.chooseFolderBtn.textContent = 'Browse';
    render();
  }
}

async function refreshSession() {
  if (!state.parentFolder) return;
  const restored = await invoke('read_session', { parentFolder: state.parentFolder });
  state = { ...state, ...restored };
  showToast('TC List diperbarui.');
  recentKey = null;
  recentThumbs.clear();
  render();
}

async function startFlow() {
  if (!state.parentFolder) {
    showToast('Pilih parent folder dulu.', 'error');
    return;
  }

  await saveLastParentFolder(state.parentFolder);
  const nextState = await invoke('start_or_resume_flow', { parentFolder: state.parentFolder });
  state = { ...state, ...nextState };
  showToast(`${state.currentTcName} mulai recording.`);
  render();
}

async function captureScreenshot(options = {}) {
  if (!state.parentFolder || state.status !== 'recording') return;
  prepareCaptureNotification();

  const legacyHideWindow = typeof options === 'boolean' ? options : false;
  const hideWindow = typeof options === 'boolean' ? legacyHideWindow : Boolean(options.hideWindow);
  const fullscreenMode = typeof options === 'boolean' ? false : Boolean(options.fullscreenMode);
  const captureDelayMs = typeof options === 'boolean' ? 0 : Number(options.captureDelayMs || 0);
  const restoreWindow = typeof options === 'boolean' ? true : options.restoreWindow !== false;

  const capture = await invoke('capture_screenshot', {
    parentFolder: state.parentFolder,
    currentTcName: state.currentTcName,
    currentStep: state.currentStep,
    hideWindow,
    fullscreenMode,
    captureDelayMs,
    restoreWindow
  });

  state = {
    ...state,
    currentStep: capture.step,
    currentTcName: capture.tcName,
    currentTcFolder: capture.tcFolder,
    status: 'recording',
    lastCapture: capture
  };

  // Refresh session setelah capture supaya step_count di TC List ikut update.
  const restored = await invoke('read_session', {parentFolder:state.parentFolder, fast:true});
  state = { ...state, ...restored, lastCapture: capture };

  render();

  if (capture.clipboardCopied) {
    showToast(`Screenshot tersimpan & masuk clipboard: ${capture.fileName}`);
  } else if (capture.clipboardError) {
    showToast(`Screenshot tersimpan, tapi clipboard gagal. ${capture.fileName}`);
  } else {
    showToast(`Screenshot tersimpan: ${capture.fileName}`);
  }
  await notifyCapture(capture);
}

// The same pixel-space canvas is used by Capture + Mark, Selected Area and gallery edits.
const $ = selector => document.querySelector(selector);
// Recent evidence is read from the active TC, not from the last capture event.
let recentKey = null;
let recentGeneration = 0;
let recentThumbs = new Map();
let recentScope = '';
const RECENT_LIMIT = 5;

function recentMode(name) {
  if (/_area(?:_mark)?\.png$/i.test(name)) return 'Selected Area';
  if (/_mark\.png$/i.test(name)) return 'Capture + Mark';
  if (/_dual(?:_window)?\.png$/i.test(name)) return 'Dual Window';
  if (/_long\.png$/i.test(name)) return 'Long Screenshot';
  if (/_fullscreen\.png$/i.test(name)) return 'Fullscreen';
  return 'Screenshot';
}

async function refreshRecentEvidence(force = false) {
  const { parentFolder, currentTcName: tcName, currentStep } = state;
  const scope = JSON.stringify([parentFolder, tcName]);
  const capture = state.lastCapture;
  const key = JSON.stringify([scope, currentStep, capture?.tcName === tcName ? capture?.fileName : '']);
  if (!force && recentKey === key) return;
  recentKey = key;
  const gen = ++recentGeneration;
  if (scope !== recentScope || force) recentThumbs.clear();
  recentScope = scope;
  const list = $('#recentEvidenceList'), count = $('#recentEvidenceCount'), summary = $('#recentEvidenceSummary');
  const gallery = $('#galleryBtn');
  const message = (text) => {
    const p = document.createElement('p');
    p.className = 'recent-empty'; p.textContent = text; list.replaceChildren(p);
  };
  count.textContent = tcName || 'LATEST';
  summary.textContent = '';
  gallery.textContent = 'View evidence';
  list.setAttribute('aria-busy', 'false');
  if (!parentFolder || !tcName) {
    message('Pilih TC untuk melihat screenshot.');
    return;
  }
  const args = { parentFolder, tcName };
  list.setAttribute('aria-busy', 'true');
  message('Memuat evidence…');
  try {
    const items = await invoke('list_evidence', args);
    if (gen !== recentGeneration) return;
    // Capture sequence, independent of manual Gallery ordering. Unnumbered PNGs last.
    const sorted = [...items].sort((a,b) => (b.step ?? -1) - (a.step ?? -1) || b.name.localeCompare(a.name));
    const recent = sorted.slice(0, RECENT_LIMIT);
    count.textContent = `${tcName} · ${items.length} SS`;
    gallery.textContent = `View evidence (${items.length})`;
    if (!recent.length) { message('Belum ada screenshot pada TC ini.'); return; }
    summary.textContent = `Menampilkan ${recent.length} dari ${items.length} screenshot`;
    list.replaceChildren();
    const names = new Set(recent.map(item => item.name));
    for (const name of recentThumbs.keys()) if (!names.has(name)) recentThumbs.delete(name);
    const entries = [];
    for (const [index,item] of recent.entries()) {
      const row = document.createElement('div'); row.className = 'recent-row';
      const preview = document.createElement('button'); preview.type = 'button'; preview.className = 'recent-preview';
      preview.title = `Preview ${item.name}`; preview.setAttribute('aria-label',preview.title);
      const img = document.createElement('img'); img.alt = ''; img.decoding = 'async';
      const placeholder = document.createElement('span'); placeholder.className = 'recent-placeholder'; placeholder.textContent = 'PNG';
      preview.append(placeholder,img);
      const detail = document.createElement('button'); detail.type = 'button'; detail.className = 'recent-detail'; detail.title = item.name;
      const title = document.createElement('strong'); title.textContent = item.step != null ? `Step ${item.step}` : item.name;
      if (index === 0) { const latest = document.createElement('span'); latest.className = 'recent-latest'; latest.textContent = 'Latest'; title.append(latest); }
      const sub = document.createElement('span'); sub.className = 'recent-sub'; sub.textContent = `${recentMode(item.name)} · ${Math.max(1,Math.round(item.bytes/1024))} KB`;
      detail.append(title,sub);
      const open = () => {
        if (busy || folderPickerBusy || markActive || galleryOpen || gen !== recentGeneration) return;
        void openGallery(item.name).catch(editorError);
      };
      preview.onclick = detail.onclick = open;
      const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'secondary-btn recent-copy';
      copy.title = `Copy ${item.name}`; copy.setAttribute('aria-label',copy.title);
      copy.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
      copy.onclick = () => {
        if (gen !== recentGeneration) return;
        void runAction(() => invoke('copy_evidence',{...args,name:item.name}), 'Screenshot copied to clipboard.');
      };
      row.append(preview,detail,copy); list.append(row);
      entries.push({item,img,placeholder});
    }
    // Load only five small thumbnails, sequentially; discard stale results on TC changes.
    for (const {item,img,placeholder} of entries) {
      if (gen !== recentGeneration) return;
      try {
        let data = recentThumbs.get(item.name);
        if (!data) data = await invoke('load_evidence_image',{...args,name:item.name,thumbnail:true});
        if (gen !== recentGeneration) return;
        recentThumbs.set(item.name,data); img.src = data; placeholder.hidden = true;
      } catch (_) { if (gen === recentGeneration) placeholder.textContent = 'PNG'; }
    }
  } catch (error) {
    if (gen !== recentGeneration) return;
    message('Gagal memuat evidence. Klik Refresh TC untuk mencoba lagi.');
    console.warn('Recent evidence:',error);
    recentKey = null;
  } finally {
    if (gen === recentGeneration) list.setAttribute('aria-busy','false');
  }
}

let markActive=false, markSaving=false, markImage=null, markRects=[], markRedo=[], markStart=null, markPreview=null;
let areaMode=false, areaSelection=null, editorCrop=null, editorWasVisible=true, editorFullscreen=false, editingEvidence=null;
let galleryOpen=false, galleryBusy=false, galleryItems=[], gallerySelected=null, galleryGeneration=0;
let markTool='rectangle';
const markTools=[['rectangle','□ Rect','R'],['circle','○ Circle','O'],['arrow','↗ Arrow','A'],['text','T Text','T'],['highlight','Highlight','H'],['pixelate','Pixelate','B'],['number','① Number','N'],['redact','Redact','X']];
function editorError(error){const msg=String(error);showToast(msg,'error');void notifyUser('MyTBC',msg);if(galleryOpen) $('#galleryStatus').textContent=msg;}
function setMarkTool(tool){markTool=tool;for(const b of $('#toolButtons').children)b.classList.toggle('active',b.dataset.tool===tool);$('#textToolField').classList.toggle('hidden',tool!=='text');if(tool==='text')$('#markText').focus();}
function resetTools(){markRects=[];markRedo=[];markStart=null;markPreview=null;$('#markColor').value='#ef4444';$('#markWidth').value='3';$('#markText').value='';setMarkTool('rectangle');}
function point(event){const canvas=elements.markCanvas,b=canvas.getBoundingClientRect();return {x:Math.max(0,Math.min(canvas.width,(event.clientX-b.left)*canvas.width/b.width)),y:Math.max(0,Math.min(canvas.height,(event.clientY-b.top)*canvas.height/b.height))};}
function annotation(a,b){return {...rectangle(a,b),a,b,tool:markTool,color:$('#markColor').value,widthPx:Number($('#markWidth').value),text:$('#markText').value,number:1+markRects.filter(i=>i.tool==='number').length};}
function redrawMarks(){if(!markImage)return;const canvas=elements.markCanvas,ctx=canvas.getContext('2d');ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(markImage,0,0);if(areaMode){const r=areaSelection;ctx.fillStyle='rgba(0,0,0,.55)';ctx.fillRect(0,0,canvas.width,canvas.height);if(r?.width&&r?.height){ctx.drawImage(markImage,r.x,r.y,r.width,r.height,r.x,r.y,r.width,r.height);ctx.strokeStyle='#68a5ff';ctx.lineWidth=Math.max(2,canvas.width/900);ctx.strokeRect(r.x,r.y,r.width,r.height);}$('#areaDimensions').textContent=r?.width?`${r.width} × ${r.height} px · ${state.currentTcName}`:'Drag area yang ingin diambil';$('#areaMarkBtn').disabled=!validArea();elements.markSaveBtn.disabled=!validArea();$('#markCopyBtn').disabled=!validArea();}else{for(const r of [...markRects,...(markPreview?[markPreview]:[])])drawAnnotation(ctx,r);$('#markUndoBtn').disabled=!markRects.length;$('#markRedoBtn').disabled=!markRedo.length;}}
function validArea(){return areaSelection?.width>=4&&areaSelection?.height>=4;}
async function decodeImage(data){const img=new Image();img.src=data;await img.decode();return img;}
function configureEditorMode(){elements.markEditor.classList.toggle('area-mode',areaMode);$('#annotationTools').classList.toggle('hidden',areaMode);$('#areaControls').classList.toggle('hidden',!areaMode);$('#markUndoBtn').classList.toggle('hidden',areaMode);$('#markRedoBtn').classList.toggle('hidden',areaMode);$('#markCopyBtn').classList.toggle('hidden',!!editingEvidence);$('#editorTitle').textContent=areaMode?'Selected Area':editingEvidence?'Edit evidence':'Capture + Mark';$('#editorHint').textContent=areaMode?'Drag untuk memilih area; drag ulang untuk mengubah.':'Drag • Ctrl/⌘+Z Undo • Ctrl/⌘+Shift+Z Redo';elements.markSaveBtn.disabled=false;$('#markCopyBtn').disabled=false;}
function setImage(img){markImage=img;elements.markCanvas.width=img.naturalWidth||img.width;elements.markCanvas.height=img.naturalHeight||img.height;}
let captureOverlayActive = false;
async function beginMarkCapture(_hideWindow=false, selectArea=false) {
  if(markActive||markSaving||!state.parentFolder||state.status!=='recording') return;
  prepareCaptureNotification();
  captureOverlayActive = markActive = true;
  try {
    const token = await invoke('begin_mark_capture', {
      parentFolder: state.parentFolder, currentTcName: state.currentTcName,
      // The native command already checks actual dashboard visibility.
      hideWindow: true, areaMode: selectArea,
      theme: document.documentElement.dataset.theme
    });
    // Do not show or resize the dashboard. The second window presents itself
    // only after the captured image has decoded. Recover if it never opens.
    setTimeout(() => {
      if (captureOverlayActive) void invoke('abort_unpresented_capture', {token}).catch(console.warn);
    }, 25000);
  } catch (error) {
    captureOverlayActive = markActive = false;
    throw error;
  }
}

async function handleCaptureEditorFinished({payload}) {
  if (!captureOverlayActive) return;
  captureOverlayActive = false;
  markSaving = true;
  try {
    if (payload.error) { editorError(payload.error); return; }
    const result = payload.result;
    if (!result) return;
    if (result.fileName) {
      try {
        const restored = await invoke('read_session', {parentFolder:state.parentFolder, fast:true});
        state = {...state,...restored,lastCapture:result};
      } catch (error) {
        console.warn('Refresh after capture:',error);
        state.lastCapture = result;
      }
    }
    showToast(result.fileName ? `Screenshot tersimpan: ${result.fileName}${result.clipboardCopied?' • Clipboard OK':' • Clipboard gagal'}` : 'Screenshot copied');
    await notifyCapture(result);
  } catch (error) {
    editorError(error);
  } finally {
    markActive = markSaving = false;
    render();
  }
}
async function areaToMark(){if(!areaMode||!validArea()||markSaving)return;editorCrop={...areaSelection};const c=document.createElement('canvas');c.width=editorCrop.width;c.height=editorCrop.height;c.getContext('2d').drawImage(markImage,editorCrop.x,editorCrop.y,editorCrop.width,editorCrop.height,0,0,c.width,c.height);setImage(c);areaMode=false;resetTools();configureEditorMode();redrawMarks();if(editorFullscreen){await appWindow.setFullscreen(false);editorFullscreen=false;}}
async function closeEditor(){
  // Gallery edits stay in the Gallery. Fresh captures return to the app that
  // was active before the editor, even if the MyTBC dashboard was visible.
  const returnToPrevious = !editingEvidence;
  if(editorFullscreen){
    const started = Date.now();
    await appWindow.setFullscreen(false).catch(()=>{});
    editorFullscreen=false;
    if(isMac && returnToPrevious){
      // macOS exits a fullscreen Space asynchronously. Keep the editor
      // visible (not the dashboard) until that transition has settled.
      const deadline = started + 1200;
      while(Date.now() < deadline && await appWindow.isFullscreen().catch(()=>false)){
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      const settling = Math.max(0,500-(Date.now()-started));
      if(settling) await new Promise(resolve=>setTimeout(resolve,settling));
    }
  }
  try{
    await invoke('release_mark_editor_window',{returnToPrevious});
  }catch(error){
    console.warn('Close capture editor:',error);
    await appWindow.setAlwaysOnTop(false).catch(()=>{});
    if(returnToPrevious) await appWindow.hide().catch(()=>{});
  }
  // Do not expose the workspace during the fullscreen exit or window hide.
  markActive=false;markImage=null;markPreview=null;markStart=null;
  elements.markEditor.classList.add('hidden');
}
async function cancelMarkCapture(){if(!markActive||markSaving)return;markSaving=true;try{if(!editingEvidence)await invoke('cancel_mark_capture');await closeEditor();}catch(e){editorError(e);}finally{markSaving=false;editingEvidence=null;}}
async function saveMarkCapture(copyOnly=false){if(!markActive||markSaving||(areaMode&&!validArea()))return;markSaving=true;elements.markSaveBtn.disabled=true;try{markPreview=null;markStart=null;redrawMarks();let result;if(editingEvidence){await invoke('replace_evidence_image',{...editingEvidence,renderedPng:elements.markCanvas.toDataURL('image/png')});await closeEditor();editingEvidence=null;await refreshGallery();void refreshRecentEvidence(true);showToast('Evidence updated. Original backed up.');return;}result=await invoke('save_mark_capture',{rectangles:[],renderedPng:areaMode?null:elements.markCanvas.toDataURL('image/png'),crop:areaMode?areaSelection:editorCrop,copyOnly});await closeEditor();if(!copyOnly){const restored=await invoke('read_session',{parentFolder:state.parentFolder});state={...state,...restored,lastCapture:result};render();}const message=copyOnly?'Screenshot copied':`Screenshot tersimpan: ${result.fileName}${result.clipboardCopied?' • Clipboard OK':' • Clipboard gagal'}`;showToast(message);await notifyCapture(result);}catch(e){editorError(e);}finally{markSaving=false;elements.markSaveBtn.disabled=false;}}
function configureMarkEditor(){const canvas=elements.markCanvas;for(const [tool,label,key] of markTools){const b=document.createElement('button');b.type='button';b.dataset.tool=tool;b.textContent=`${label} (${key})`;b.onclick=()=>setMarkTool(tool);$('#toolButtons').append(b);}canvas.addEventListener('pointerdown',e=>{if(!markActive||markSaving||e.button!==0)return;markStart=point(e);canvas.setPointerCapture(e.pointerId);if(areaMode)areaSelection=null;});canvas.addEventListener('pointermove',e=>{if(!markStart)return;if(areaMode)areaSelection=rectangle(markStart,point(e));else markPreview=annotation(markStart,point(e));redrawMarks();});canvas.addEventListener('pointerup',e=>{if(!markStart)return;if(areaMode)areaSelection=rectangle(markStart,point(e));else{const r=annotation(markStart,point(e));if(r.tool==='number'||(r.tool==='text'&&r.text.trim())||r.width>=4||r.height>=4){markRects.push(r);markRedo=[];}}markStart=null;markPreview=null;redrawMarks();});canvas.addEventListener('pointercancel',()=>{markStart=null;markPreview=null;redrawMarks();});const undo=()=>{if(markRects.length)markRedo.push(markRects.pop());redrawMarks();};const redo=()=>{if(markRedo.length)markRects.push(markRedo.pop());redrawMarks();};$('#markUndoBtn').onclick=undo;$('#markRedoBtn').onclick=redo;$('#areaMarkBtn').onclick=()=>areaToMark().catch(editorError);$('#markCopyBtn').onclick=()=>saveMarkCapture(true);elements.markSaveBtn.onclick=()=>saveMarkCapture();elements.markCancelBtn.onclick=cancelMarkCapture;document.addEventListener('keydown',e=>{if(!markActive||markSaving||captureOverlayActive)return;const k=e.key.toLowerCase(),mod=isMac?e.metaKey:e.ctrlKey;if(e.key==='Escape'){e.preventDefault();cancelMarkCapture();return;}if(['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName))return;if(mod&&k==='z'&&!areaMode){e.preventDefault();e.shiftKey?redo():undo();}else if(e.key==='Enter'&&!e.repeat){e.preventDefault();saveMarkCapture();}else if(!mod&&!e.altKey&&areaMode){if(k==='m'){e.preventDefault();areaToMark().catch(editorError);}if(k==='c'){e.preventDefault();saveMarkCapture(true);}}else if(!mod&&!e.altKey){const t=markTools.find(t=>t[2].toLowerCase()===k);if(t){e.preventDefault();setMarkTool(t[0]);}}},true);}
function galleryArgs(name=gallerySelected){return {parentFolder:state.parentFolder,tcName:$('#galleryTc').value,name};}
function closeGallery(){galleryGeneration++;galleryOpen=false;$('#galleryOverlay').classList.add('hidden');$('#galleryImage').removeAttribute('src');}
async function openGallery(preferredName=null){if(!state.parentFolder||!state.tcList?.length||markActive)return;galleryOpen=true;$('#galleryOverlay').classList.remove('hidden');const select=$('#galleryTc');select.replaceChildren();for(const tc of state.tcList){const opt=document.createElement('option');opt.value=tc.tcName;opt.textContent=tc.tcName;select.append(opt);}if(state.tcList.some(t=>t.tcName===state.currentTcName))select.value=state.currentTcName;gallerySelected=preferredName;await refreshGallery();}
async function refreshGallery(){const gen=++galleryGeneration,args=galleryArgs();$('#galleryStatus').textContent='Loading evidence…';galleryItems=await invoke('list_evidence',args);if(gen!==galleryGeneration)return;const list=$('#galleryList');list.replaceChildren();if(!galleryItems.some(i=>i.name===gallerySelected))gallerySelected=galleryItems[0]?.name||null;const entries=[];for(const item of galleryItems){const b=document.createElement('button'),img=document.createElement('img'),span=document.createElement('span');b.className='gallery-thumb';b.dataset.name=item.name;img.alt='';span.textContent=item.name;b.append(img,span);b.onclick=()=>{if(!galleryBusy)selectEvidence(item.name).catch(editorError);};list.append(b);entries.push([img,item.name]);}$('#galleryStatus').textContent=`${galleryItems.length} screenshots`;await selectEvidence(gallerySelected);void(async()=>{for(const [img,name] of entries){if(gen!==galleryGeneration)return;try{const data=await invoke('load_evidence_image',{...args,name,thumbnail:true});if(gen===galleryGeneration)img.src=data;}catch(_){img.alt='Preview unavailable';}}})();}
let selectionGeneration=0;
async function selectEvidence(name){const gen=++selectionGeneration;gallerySelected=name;const item=galleryItems.find(i=>i.name===name);for(const b of $('#galleryList').children)b.classList.toggle('active',b.dataset.name===name);$('#galleryCaption').value=item?.caption||'';$('#galleryImage').removeAttribute('src');$('#galleryInfo').textContent=item?`${item.name} · ${Math.round(item.bytes/1024)} KB`:'No evidence';for(const id of ['galleryCaptionSave','galleryCopy','galleryEdit','galleryDelete','galleryUp','galleryDown'])$('#'+id).disabled=!item;$('#galleryCaptionSave').disabled=!item?.step;$('#galleryUp').disabled=!item||galleryItems[0]===item;$('#galleryDown').disabled=!item||galleryItems.at(-1)===item;if(item){const data=await invoke('load_evidence_image',{...galleryArgs(name),thumbnail:false});if(gen===selectionGeneration&&galleryOpen)$('#galleryImage').src=data;}}
async function galleryAction(fn){if(galleryBusy||markActive)return;galleryBusy=true;$('#galleryTc').disabled=true;try{await fn();}catch(e){editorError(e);}finally{galleryBusy=false;$('#galleryTc').disabled=false;}}
function configureGallery(){$('#galleryClose').onclick=()=>{if(!galleryBusy)closeGallery();};$('#galleryRefresh').onclick=()=>galleryAction(refreshGallery);$('#galleryTc').onchange=()=>galleryAction(async()=>{gallerySelected=null;await refreshGallery();});$('#galleryCaptionSave').onclick=()=>galleryAction(async()=>{await invoke('edit_evidence_caption',{...galleryArgs(),caption:$('#galleryCaption').value});await refreshGallery();});$('#galleryCopy').onclick=()=>galleryAction(async()=>{await invoke('copy_evidence',galleryArgs());$('#galleryStatus').textContent='Copied to clipboard';});$('#galleryEdit').onclick=()=>galleryAction(async()=>{const args=galleryArgs();const img=await decodeImage(await invoke('load_evidence_image',{...args,thumbnail:false}));editorWasVisible=true;editorFullscreen=false;editingEvidence=args;areaMode=false;editorCrop=null;resetTools();setImage(img);markActive=true;configureEditorMode();redrawMarks();elements.markEditor.classList.remove('hidden');});$('#galleryDelete').onclick=()=>galleryAction(async()=>{if(!confirm('Archive screenshot? File tetap disimpan dalam .mytbc-trash.'))return;await invoke('archive_evidence',galleryArgs());if(state.lastCapture?.fileName===gallerySelected&&state.lastCapture?.tcName===$('#galleryTc').value)state.lastCapture=null;await refreshSession();render();await refreshGallery();});for(const [id,d] of [['galleryUp',-1],['galleryDown',1]])$('#'+id).onclick=()=>galleryAction(async()=>{const names=galleryItems.map(i=>i.name),i=names.indexOf(gallerySelected),j=i+d;if(i<0||j<0||j>=names.length)return;[names[i],names[j]]=[names[j],names[i]];await invoke('reorder_evidence',{...galleryArgs(),names});await refreshGallery();});document.addEventListener('keydown',e=>{if(galleryOpen&&!markActive&&!galleryBusy&&e.key==='Escape')closeGallery();});}

async function captureFullscreenScreenshot(fromDashboard = false) {
  // Global shortcut and tray captures never reopen MyTBC over the target app.
  return captureScreenshot({
    hideWindow: true,
    fullscreenMode: true,
    captureDelayMs: getFullscreenCaptureDelayMs(),
    restoreWindow: fromDashboard
  });
}

async function captureDualWindowScreenshot(hideWindow = false) {
  if (!state.parentFolder || state.status !== 'recording') return;
  prepareCaptureNotification();

  const capture = await invoke('capture_dual_window_screenshot', {
    parentFolder: state.parentFolder,
    currentTcName: state.currentTcName,
    currentStep: state.currentStep,
    hideWindow
  });

  state = {
    ...state,
    currentStep: capture.step,
    currentTcName: capture.tcName,
    currentTcFolder: capture.tcFolder,
    status: 'recording',
    lastCapture: capture
  };

  const restored = await invoke('read_session', {parentFolder:state.parentFolder, fast:true});
  state = { ...state, ...restored, lastCapture: capture };
  render();

  if (capture.clipboardCopied) {
    showToast(`Dual-window screenshot tersimpan & masuk clipboard: ${capture.fileName}`);
  } else if (capture.clipboardError) {
    showToast(`Dual-window screenshot tersimpan, tapi clipboard gagal. ${capture.fileName}`);
  } else {
    showToast(`Dual-window screenshot tersimpan: ${capture.fileName}`);
  }
  await notifyCapture(capture);
}

async function captureLongScreenshot(hideWindow = false) {
  if (!state.parentFolder || state.status !== 'recording') return;
  prepareCaptureNotification();

  showToast('Smart Scroll berjalan. Letakkan cursor di area scroll; jangan pindah aplikasi, scroll, atau mengetik sampai selesai.');
  const capture = await invoke('capture_long_screenshot', {
    parentFolder: state.parentFolder,
    currentTcName: state.currentTcName,
    currentStep: state.currentStep,
    hideWindow
  });

  state = {
    ...state,
    currentStep: capture.step,
    currentTcName: capture.tcName,
    currentTcFolder: capture.tcFolder,
    status: 'recording',
    lastCapture: capture
  };

  const restored = await invoke('read_session', {parentFolder:state.parentFolder, fast:true});
  state = { ...state, ...restored, lastCapture: capture };
  render();

  if (capture.clipboardCopied) {
    showToast(`Long screenshot tersimpan & masuk clipboard: ${capture.fileName}`);
  } else {
    showToast(`Long screenshot tersimpan: ${capture.fileName}`);
  }
  await notifyCapture(capture);
}

async function nextTc() {
  if (!state.parentFolder || state.status !== 'recording') return;

  const nextState = await invoke('next_tc', {
    parentFolder: state.parentFolder,
    currentTcName: state.currentTcName
  });

  state = { ...state, ...nextState, lastCapture: null };
  showToast(`Pindah ke ${state.currentTcName}. TC sebelumnya Done.`);
  render();
}

async function markPending() {
  if (!state.parentFolder || state.status !== 'recording') return;

  const previousTc = state.currentTcName;
  const nextState = await invoke('mark_pending', {
    parentFolder: state.parentFolder,
    currentTcName: state.currentTcName
  });

  state = { ...state, ...nextState, lastCapture: null };
  showToast(`${previousTc} ditandai Pending. Lanjut ke ${state.currentTcName}.`);
  render();
}

async function resumeTc(tcName) {
  if (!state.parentFolder || !tcName) return;

  const nextState = await invoke('resume_tc', {
    parentFolder: state.parentFolder,
    targetTcName: tcName
  });

  state = { ...state, ...nextState, lastCapture: null };
  showToast(`Resume ${state.currentTcName}. Screenshot berikutnya lanjut dari step ${state.currentStep + 1}.`);
  render();
}

async function finishFlow() {
  if (!state.parentFolder) return;

  const nextState = await invoke('finish_flow', { parentFolder: state.parentFolder });
  state = { ...state, ...nextState };
  showToast('Flow selesai.');
  await notifyUser('Flow selesai', 'Semua screenshot tetap tersimpan di parent folder.');
  render();
}


async function checkForUpdate() {
  if (state.updateInfo?.checking) return;

  state = {
    ...state,
    updateInfo: {
      ...(state.updateInfo || {}),
      checking: true,
      message: 'Sedang mengecek GitHub Releases...'
    }
  };
  render();

  try {
    const response = await fetchLatestRelease();

    if (!response.ok) {
      throw new Error(getGitHubApiErrorMessage(response));
    }

    const release = response.data;
    if (!release || typeof release !== 'object') {
      throw new Error('Response GitHub Releases tidak valid. Klik Open Releases untuk cek manual.');
    }
    const latestVersion = normalizeVersion(release.tag_name || release.name || '');
    const currentVersion = normalizeVersion(state.appVersion);
    const hasUpdate = latestVersion && compareVersions(latestVersion, currentVersion) > 0;
    const downloadUrl = hasUpdate ? getPlatformAsset(release) : '';
    const releaseUrl = release.html_url || GITHUB_RELEASES_URL;

    state = {
      ...state,
      updateInfo: {
        checking: false,
        hasUpdate,
        latestVersion,
        downloadUrl,
        releaseUrl,
        message: hasUpdate
          ? `Versi terbaru tersedia: ${latestVersion}. Current version: ${currentVersion}. Klik Download Update untuk mengambil installer terbaru.`
          : `Versi aplikasi sudah terbaru. Current version: ${currentVersion}${latestVersion ? `, latest release: ${latestVersion}` : ''}.`
      }
    };

    showToast(hasUpdate ? `Update tersedia: ${latestVersion}` : 'Aplikasi sudah versi terbaru.');
  } catch (error) {
    const message = typeof error === 'string' ? error : error?.message || 'Gagal cek update.';
    const manualCheckMessage = `${message} Screenshot recorder tetap aman dipakai.`;
    state = {
      ...state,
      updateInfo: {
        ...(state.updateInfo || {}),
        checking: false,
        hasUpdate: false,
        downloadUrl: '',
        releaseUrl: GITHUB_RELEASES_URL,
        message: manualCheckMessage
      }
    };
    showToast('Check update otomatis gagal. Klik Open Releases untuk cek manual.');
  } finally {
    render();
  }
}

async function downloadUpdate() {
  const url = state.updateInfo?.downloadUrl || state.updateInfo?.releaseUrl || GITHUB_RELEASES_URL;
  await openExternal(url);
  showToast('Halaman/download update dibuka. Tutup aplikasi sebelum install versi baru.');
}

async function openLatestRelease() {
  await openExternal(state.updateInfo?.releaseUrl || GITHUB_RELEASES_URL);
}

// Native permission status, never requests access on launch/focus/refresh.
const permissionMenu = document.querySelector('#permissionMenu');
const permissionLabel = document.querySelector('#permissionLabel');
let permissionRefreshId = 0;
let permissionRequestBusy = false;

function setPermissionRow(id, value) {
  const row = document.querySelector(id);
  row.dataset.state = value === true ? 'granted' : value === false ? 'denied' : 'unknown';
  row.textContent = value === true ? 'Granted' : value === false ? 'Not granted' : 'Unknown';
}

function renderPermissions(permissions) {
  if (permissions?.applicable === false) {
    permissionMenu.classList.add('hidden');
    return;
  }
  const screen = permissions?.screenRecording;
  const access = permissions?.accessibility;
  setPermissionRow('#screenPermissionStatus', screen);
  setPermissionRow('#accessPermissionStatus', access);
  const status = screen === false ? 'blocked' : screen === true && access === true ? 'ready' : screen === true && access === false ? 'warning' : 'unknown';
  permissionMenu.dataset.state = status;
  permissionLabel.textContent = status === 'ready' ? 'Permissions OK' : status === 'blocked' ? 'Screen blocked' : status === 'warning' ? 'Scroll permission' : 'Permissions ?';
}

async function refreshPermissions() {
  if (!isMac) return null;
  const id = ++permissionRefreshId;
  try {
    const permissions = await invoke('get_capture_permissions');
    if (id === permissionRefreshId) renderPermissions(permissions);
    return permissions;
  } catch (_) {
    if (id === permissionRefreshId) renderPermissions(null);
    return null;
  }
}

function configurePermissions() {
  if (!isMac) return;
  permissionMenu.classList.remove('hidden');
  const permissionNote = permissionMenu.querySelector('.permission-note');
  if (permissionNote) permissionNote.textContent = 'Screen Recording diperlukan untuk semua capture. Accessibility untuk Smart Scroll. Setelah mengubah izin, Quit (⌘Q) lalu buka ulang MyTBC jika diperlukan.';
  const screenButton = document.querySelector('#screenPermissionBtn');
  const accessButton = document.querySelector('#accessPermissionBtn');
  const settingsAction = async (kind) => {
    if (permissionRequestBusy) return;
    permissionRequestBusy = true;
    screenButton.disabled = accessButton.disabled = true;
    try {
      if (kind === 'screen') await invoke('request_screen_capture_permission');
      else await invoke('open_capture_permission_settings', { kind });
    } catch (error) {
      showToast(String(error?.message || error), 'error');
    } finally {
      permissionRequestBusy = false;
      screenButton.disabled = accessButton.disabled = false;
      await refreshPermissions();
    }
  };
  screenButton.addEventListener('click', () => settingsAction('screen'));
  accessButton.addEventListener('click', () => settingsAction('accessibility'));
  document.querySelector('#refreshPermissionBtn').addEventListener('click', refreshPermissions);
  permissionMenu.addEventListener('toggle', () => { if (permissionMenu.open) refreshPermissions(); });
  window.addEventListener('focus', refreshPermissions);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshPermissions(); });
  document.addEventListener('click', (event) => { if (permissionMenu.open && !permissionMenu.contains(event.target)) permissionMenu.open = false; });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') permissionMenu.open = false; });
  refreshPermissions();
}

function updateFullscreenCaptureHint() {
  const delayMs = getFullscreenCaptureDelayMs();
  const delay = delayMs ? `${delayMs / 1000}s delay` : 'Instant';
  elements.captureFullscreenBtn.title = `Fullscreen · ${delay} · ${state.shortcuts.fullscreenCapture}`;
}

function configureFullscreenShortcut() {
  // Replace the old static delay hint and include the global shortcut in Help.
  const shortcut = document.createElement('kbd');
  shortcut.textContent = state.shortcuts.fullscreenCapture;
  const hint = elements.captureFullscreenBtn.querySelector('.tile-hint');
  if (hint) hint.replaceWith(shortcut);
  const list = document.querySelector('.shortcut-list');
  if (list) {
    const row = document.createElement('div');
    const label = document.createElement('span');
    const key = document.createElement('kbd');
    label.textContent = 'Fullscreen';
    key.textContent = state.shortcuts.fullscreenCapture;
    row.append(label, key);
    const nextTc = list.querySelector('#nextTcShortcut')?.parentElement;
    list.insertBefore(row, nextTc || null);
  }
  updateFullscreenCaptureHint();
}

function configureWorkspace() {
  configureFullscreenShortcut();
  const storageKey = 'mytbc-theme-v2';
  const applyTheme = (theme) => {
    const mode = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = mode;
    document.querySelector('#themeLabel').textContent = mode === 'dark' ? 'Light mode' : 'Dark mode';
    document.querySelector('#themeToggle').firstChild.textContent = mode === 'dark' ? '☀ ' : '☾ ';
    try { window.localStorage.setItem(storageKey, mode); } catch (_) {}
  };
  let initialTheme = 'light';
  try { initialTheme = window.localStorage.getItem(storageKey) || 'light'; } catch (_) {}
  applyTheme(initialTheme);
  const toggleTheme = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  document.querySelector('#themeToggle').addEventListener('click', toggleTheme);
  const help = document.querySelector('.help');
  document.addEventListener('click', (event) => {
    if (help.open && !help.contains(event.target)) help.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && help.open) help.open = false;
  });
}

function registerButtonHandlers() {
  elements.chooseFolderBtn.addEventListener('click', chooseFolder);
  elements.startBtn.addEventListener('click', () => runAction(startFlow));

  // Capture dari tombol akan hide window sebentar supaya UI aplikasi tidak ikut masuk screenshot.
  elements.captureBtn.addEventListener('click', () => runAction(() => captureScreenshot(true)));
  elements.captureMarkBtn.addEventListener('click', () => runAction(() => beginMarkCapture(true)));
  $('#captureAreaBtn').addEventListener('click', () => runAction(() => beginMarkCapture(true, true)));
  $('#galleryBtn').addEventListener('click', () => openGallery().catch(editorError));
  $('#hideToTrayBtn').addEventListener('click', () => appWindow.hide().catch(editorError));
  elements.captureDualWindowBtn.addEventListener('click', () => runAction(() => captureDualWindowScreenshot(true)));
  elements.captureLongBtn.addEventListener('click', () => runAction(() => captureLongScreenshot(true)));
  elements.captureFullscreenBtn.addEventListener('click', () => runAction(() => captureFullscreenScreenshot(true)));

  elements.nextTcBtn.addEventListener('click', () => runAction(nextTc));
  elements.markPendingBtn.addEventListener('click', () => runAction(markPending));
  elements.finishBtn.addEventListener('click', () => runAction(finishFlow));
  elements.refreshTcListBtn.addEventListener('click', () => runAction(refreshSession));
  elements.openParentBtn.addEventListener('click', () => runAction(() => invoke('open_path', { path: state.parentFolder })));
  elements.openTcBtn.addEventListener('click', () => runAction(() => invoke('open_path', { path: state.currentTcFolder })));
  elements.checkUpdateBtn.addEventListener('click', checkForUpdate);
  elements.downloadUpdateBtn.addEventListener('click', () => runAction(downloadUpdate));
  elements.openReleaseBtn.addEventListener('click', () => runAction(openLatestRelease));

  elements.tcList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tc-name]');
    if (!button || button.disabled) return;
    runAction(() => resumeTc(button.dataset.tcName));
  });
}

async function registerShortcutListeners() {
  await listen('capture-editor-finished', handleCaptureEditorFinished);
  await listen('shortcut-capture', () => { if (!markActive) runAction(() => captureScreenshot(false)); });
  await listen('shortcut-capture-mark', () => runAction(() => beginMarkCapture(false)));
  await listen('shortcut-capture-area', () => runAction(() => beginMarkCapture(false,true)));
  await listen('shortcut-capture-fullscreen', () => runAction(() => captureFullscreenScreenshot(false)));
  await listen('tray-fullscreen', () => runAction(() => captureFullscreenScreenshot(false)));
  await listen('tray-gallery', () => { if (!busy && !markActive) openGallery().catch(editorError); });
  await listen('tray-close', async () => { if (busy || markSaving || galleryBusy || captureOverlayActive) return; if (markActive) await cancelMarkCapture(); if (galleryOpen) closeGallery(); await appWindow.hide(); });
  await listen('shortcut-capture-dual-window', () => runAction(() => captureDualWindowScreenshot(false)));
  await listen('shortcut-capture-long', () => runAction(() => captureLongScreenshot(false)));
  await listen('shortcut-next-tc', () => { if (!markActive) runAction(nextTc); });
  await listen('shortcut-mark-pending', () => { if (!markActive) runAction(markPending); });
  await listen('shortcut-finish', () => { if (!markActive) runAction(finishFlow); });

  try {
    const shortcutStatus = await invoke('get_shortcut_status');
    state.shortcutStatus = shortcutStatus;
    render();
  } catch (_) {
    // Shortcut manual lewat tombol tetap bisa dipakai walaupun status gagal dibaca.
  }
}

async function initApp() {
  configureWorkspace();
  configureCaptureNotification(() => busy || markActive || markSaving || galleryBusy, updateFullscreenCaptureHint);
  configurePermissions();
  registerButtonHandlers();
  configureMarkEditor();
  configureGallery();
  await registerShortcutListeners();

  try {
    state.appVersion = await getVersion();
  } catch (_) {
    state.appVersion = '-';
  }

  await restoreLastParentFolder();
  appReady = true;
  render();
}

initApp();
