import { invoke } from '@tauri-apps/api/tauri';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog } from '@tauri-apps/api/dialog';
import { getVersion } from '@tauri-apps/api/app';
import { open as openExternal } from '@tauri-apps/api/shell';
import { fetch as tauriFetch, ResponseType } from '@tauri-apps/api/http';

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
  lastCaptureText: document.querySelector('#lastCaptureText'),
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
const FULLSCREEN_CAPTURE_DELAY_MS = 5000;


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
let folderPickerBusy = false;
let toastTimer;

function showToast(message, type = 'info') {
  window.clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle('error', type === 'error');
  elements.toast.classList.remove('hidden');
  toastTimer = window.setTimeout(() => elements.toast.classList.add('hidden'), 3600);
}

// Feedback ringan saat window sedang diminimize: browser notification dipakai sebagai fallback OS notification.
async function notifyUser(title, body) {
  try {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'default') await Notification.requestPermission();
    if (Notification.permission === 'granted') new Notification(title, { body });
  } catch (_) {
    // Notification bukan fitur utama. Kalau gagal, toast aplikasi tetap cukup.
  }
}

function allButtons() {
  return [
    elements.chooseFolderBtn,
    elements.startBtn,
    elements.captureBtn,
    elements.captureMarkBtn,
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
    ...elements.tcList.querySelectorAll('button')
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

  if (state.lastCapture?.filePath) {
    const clipboardText = state.lastCapture.clipboardCopied
      ? ' • Clipboard OK'
      : state.lastCapture.clipboardError
        ? ' • Clipboard gagal'
        : '';
    elements.lastCaptureText.textContent = `${state.lastCapture.tcName} - Step ${state.lastCapture.step}: ${state.lastCapture.fileName}${clipboardText}`;
    elements.lastCapturePanel.classList.remove('hidden');
  } else {
    elements.lastCaptureText.textContent = 'Belum ada screenshot dalam sesi ini.';
  }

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

  if (!busy) {
    const hasParent = Boolean(state.parentFolder);
    const isRecording = state.status === 'recording';
    elements.startBtn.disabled = flowUi.startDisabled;
    elements.captureBtn.disabled = !isRecording;
    elements.captureMarkBtn.disabled = !isRecording;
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
  if (busy) return null;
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
  await checkBeforeCapture();

  const legacyHideWindow = typeof options === 'boolean' ? options : false;
  const hideWindow = typeof options === 'boolean' ? legacyHideWindow : Boolean(options.hideWindow);
  const fullscreenMode = typeof options === 'boolean' ? false : Boolean(options.fullscreenMode);
  const captureDelayMs = typeof options === 'boolean' ? 0 : Number(options.captureDelayMs || 0);

  const capture = await invoke('capture_screenshot', {
    parentFolder: state.parentFolder,
    currentTcName: state.currentTcName,
    currentStep: state.currentStep,
    hideWindow,
    fullscreenMode,
    captureDelayMs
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
  const restored = await invoke('read_session', { parentFolder: state.parentFolder });
  state = { ...state, ...restored, lastCapture: capture };

  render();

  if (capture.clipboardCopied) {
    showToast(`Screenshot tersimpan & masuk clipboard: ${capture.fileName}`);
    await notifyUser('Screenshot tersimpan', `${capture.tcName} - Step ${capture.step} sudah masuk clipboard.`);
  } else if (capture.clipboardError) {
    showToast(`Screenshot tersimpan, tapi clipboard gagal. ${capture.fileName}`);
    await notifyUser('Screenshot tersimpan', `Clipboard gagal: ${capture.clipboardError}`);
  } else {
    showToast(`Screenshot tersimpan: ${capture.fileName}`);
    await notifyUser('Screenshot tersimpan', `${capture.tcName} - Step ${capture.step}`);
  }
}

// Dedicated annotation route. The original capture paths remain untouched.
let markActive = false;
let markImage = null;
let markRects = [];
let markRedo = [];
let markStart = null;
let markPreview = null;
let markSaving = false;

function markPoint(event) {
  const box = elements.markCanvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(elements.markCanvas.width, (event.clientX - box.left) * elements.markCanvas.width / box.width)),
    y: Math.max(0, Math.min(elements.markCanvas.height, (event.clientY - box.top) * elements.markCanvas.height / box.height))
  };
}
function markRectangle(a, b) {
  return { x: Math.round(Math.min(a.x,b.x)), y: Math.round(Math.min(a.y,b.y)), width: Math.round(Math.abs(a.x-b.x)), height: Math.round(Math.abs(a.y-b.y)) };
}
function redrawMarks() {
  if (!markImage) return;
  const canvas = elements.markCanvas;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(markImage, 0, 0);
  ctx.strokeStyle = '#ef4444';
  ctx.lineWidth = 3;
  for (const rect of [...markRects, ...(markPreview ? [markPreview] : [])]) {
    ctx.strokeRect(rect.x + 1.5, rect.y + 1.5, Math.max(0,rect.width - 3), Math.max(0,rect.height - 3));
  }
}
async function beginMarkCapture(hideWindow = false) {
  if (markActive || markSaving || !state.parentFolder || state.status !== 'recording') return;
  await checkBeforeCapture();
  // Existing global shortcut fires while target window is focused, so do not hide app on shortcut.
  const dataUrl = await invoke('begin_mark_capture', { parentFolder: state.parentFolder, currentTcName: state.currentTcName, hideWindow });
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  markImage = img;
  markRects = []; markRedo = []; markPreview = null; markStart = null;
  elements.markCanvas.width = img.naturalWidth;
  elements.markCanvas.height = img.naturalHeight;
  markActive = true;
  redrawMarks();
  elements.markEditor.classList.remove('hidden');
  try {
    await invoke('present_mark_editor_window');
  } catch (_) {
    // Fallback: editor tetap dibuka walau window tidak bisa dipaksa fokus.
  }
  elements.markSaveBtn.focus();
}
async function cancelMarkCapture() {
  if (!markActive || markSaving) return;
  markActive = false;
  elements.markEditor.classList.add('hidden');
  markImage = null;
  await invoke('cancel_mark_capture');
  try { await invoke('release_mark_editor_window'); } catch (_) {}
}
async function saveMarkCapture() {
  if (!markActive || markSaving) return;
  markSaving = true;
  elements.markSaveBtn.disabled = true;
  try {
    const capture = await invoke('save_mark_capture', { rectangles: markRects });
    markActive = false;
    elements.markEditor.classList.add('hidden');
    markImage = null;
    try { await invoke('release_mark_editor_window'); } catch (_) {}
    const restored = await invoke('read_session', { parentFolder: state.parentFolder });
    state = { ...state, ...restored, lastCapture: capture };
    render();
    showToast(capture.clipboardCopied ? `Screenshot mark tersimpan & masuk clipboard: ${capture.fileName}` : `Screenshot mark tersimpan: ${capture.fileName}`);
  } catch (error) { showToast(String(error), 'error'); }
  finally { markSaving = false; elements.markSaveBtn.disabled = false; }
}
function configureMarkEditor() {
  const canvas = elements.markCanvas;
  canvas.addEventListener('pointerdown', (event) => {
    if (!markActive || markSaving || event.button !== 0) return;
    markStart = markPoint(event);
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!markStart) return;
    markPreview = markRectangle(markStart, markPoint(event));
    redrawMarks();
  });
  canvas.addEventListener('pointerup', (event) => {
    if (!markStart) return;
    const rect = markRectangle(markStart, markPoint(event));
    markStart = null; markPreview = null;
    if (rect.width >= 4 && rect.height >= 4) { markRects.push(rect); markRedo = []; }
    redrawMarks();
  });
  canvas.addEventListener('pointercancel', () => { markStart = null; markPreview = null; redrawMarks(); });
  document.addEventListener('keydown', (event) => {
    if (!markActive) return;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const k = event.key.toLowerCase();
    if (mod && k === 'z') {
      event.preventDefault();
      if (event.shiftKey) { if (markRedo.length) markRects.push(markRedo.pop()); }
      else if (markRects.length) markRedo.push(markRects.pop());
      redrawMarks();
    } else if (event.key === 'Enter' && !event.repeat) {
      event.preventDefault(); saveMarkCapture();
    } else if (event.key === 'Escape') { event.preventDefault(); cancelMarkCapture(); }
  }, true);
  elements.markSaveBtn.addEventListener('click', saveMarkCapture);
  elements.markCancelBtn.addEventListener('click', cancelMarkCapture);
}

async function captureFullscreenScreenshot() {
  if (!state.parentFolder || state.status !== 'recording') return;
  await checkBeforeCapture();

  // [FULLSCREEN_DELAY_CAPTURE_FIX]
  // Fullscreen macOS berada di Space terpisah dan window F11 kadang tidak kembali fokus otomatis.
  // Mode ini memberi jeda agar user bisa pindah ke window fullscreen sebelum capture dilakukan.
  showToast(`Mode fullscreen aktif. Pindah ke window target, capture dalam ${FULLSCREEN_CAPTURE_DELAY_MS / 1000} detik.`);
  await notifyUser('Capture fullscreen siap', `Pindah ke window fullscreen. Screenshot diambil dalam ${FULLSCREEN_CAPTURE_DELAY_MS / 1000} detik.`);
  await new Promise((resolve) => window.setTimeout(resolve, 650));

  return captureScreenshot({
    hideWindow: true,
    fullscreenMode: true,
    captureDelayMs: FULLSCREEN_CAPTURE_DELAY_MS
  });
}

async function captureDualWindowScreenshot(hideWindow = false) {
  if (!state.parentFolder || state.status !== 'recording') return;
  await checkBeforeCapture();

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

  const restored = await invoke('read_session', { parentFolder: state.parentFolder });
  state = { ...state, ...restored, lastCapture: capture };
  render();

  if (capture.clipboardCopied) {
    showToast(`Dual-window screenshot tersimpan & masuk clipboard: ${capture.fileName}`);
  } else if (capture.clipboardError) {
    showToast(`Dual-window screenshot tersimpan, tapi clipboard gagal. ${capture.fileName}`);
  } else {
    showToast(`Dual-window screenshot tersimpan: ${capture.fileName}`);
  }
  await notifyUser('Dual-window screenshot tersimpan', `${capture.tcName} - Step ${capture.step}`);
}

async function captureLongScreenshot(hideWindow = false) {
  if (!state.parentFolder || state.status !== 'recording') return;
  await checkBeforeCapture(true);

  showToast('Long screenshot berjalan. Jangan scroll, gerakkan mouse, atau mengetik sampai selesai.');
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

  const restored = await invoke('read_session', { parentFolder: state.parentFolder });
  state = { ...state, ...restored, lastCapture: capture };
  render();

  if (capture.clipboardCopied) {
    showToast(`Long screenshot tersimpan & masuk clipboard: ${capture.fileName}`);
  } else {
    showToast(`Long screenshot tersimpan: ${capture.fileName}`);
  }
  await notifyUser('Long screenshot tersimpan', `${capture.tcName} - Step ${capture.step}`);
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

async function checkBeforeCapture(needsAccessibility = false) {
  if (!isMac) return;
  const permissions = await refreshPermissions();
  if (permissions?.screenRecording === false) {
    throw new Error('Permission macOS: Screen Recording belum diizinkan. Buka Permissions di header, aktifkan izin, lalu Quit dan buka ulang MyTBC.');
  }
  if (needsAccessibility && permissions?.accessibility === false) {
    throw new Error('Permission macOS: Long Screenshot membutuhkan Accessibility. Buka Permissions di header MyTBC.');
  }
}

function configurePermissions() {
  if (!isMac) return;
  permissionMenu.classList.remove('hidden');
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

function configureWorkspace() {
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
  elements.captureDualWindowBtn.addEventListener('click', () => runAction(() => captureDualWindowScreenshot(true)));
  elements.captureLongBtn.addEventListener('click', () => runAction(() => captureLongScreenshot(true)));
  elements.captureFullscreenBtn.addEventListener('click', () => runAction(() => captureFullscreenScreenshot()));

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
  await listen('shortcut-capture', () => { if (!markActive) runAction(() => captureScreenshot(false)); });
  await listen('shortcut-capture-mark', () => { if (!markActive) runAction(beginMarkCapture); });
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
  configurePermissions();
  registerButtonHandlers();
  configureMarkEditor();
  registerShortcutListeners();

  try {
    state.appVersion = await getVersion();
  } catch (_) {
    state.appVersion = '-';
  }

  await restoreLastParentFolder();
  render();
}

initApp();
