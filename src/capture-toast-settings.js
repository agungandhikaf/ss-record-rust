import { invoke } from '@tauri-apps/api/tauri';
import './capture-toast-settings.css';

const KEY = 'mytbc-capture-notification-v1';
const defaults = { enabled: true, position: 'auto', duration: 3, sound: false, fullscreenDelay: 0 };
let settings = { ...defaults };
try {
  const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
  if (typeof saved.enabled === 'boolean') settings.enabled = saved.enabled;
  if (['auto','top-right','top-left','bottom-right','bottom-left'].includes(saved.position)) settings.position = saved.position;
  if ([2,3,5].includes(saved.duration)) settings.duration = saved.duration;
  if ([0,1,3,5].includes(saved.fullscreenDelay)) settings.fullscreenDelay = saved.fullscreenDelay;
  if (typeof saved.sound === 'boolean') settings.sound = saved.sound;
} catch (_) {}

export function getFullscreenCaptureDelayMs() {
  return settings.fullscreenDelay * 1000;
}

export async function dismissCaptureNotification() {
  // Separate IPC round trip + compositor settle time before the capture command.
  // A failure to hide must not be swallowed, since it could contaminate evidence.
  const hidden = await invoke('dismiss_capture_toast', { token: null });
  if (hidden) await new Promise(resolve => setTimeout(resolve, 180));
}

export async function showCaptureNotification({ title, body, filePath = null, folderPath = null, error = false }) {
  if (!settings.enabled) return;
  try {
    await invoke('queue_capture_toast', { message: {
      title, body, filePath, folderPath, error,
      theme: document.documentElement.dataset.theme || 'light',
      position: settings.position, duration: settings.duration, sound: settings.sound
    } });
  } catch (err) {
    // Saving evidence has already succeeded; don't report notification failure as capture failure.
    console.warn('Capture notification:', err);
  }
}

export async function notifyCapture(capture) {
  const copyOnly = !capture.filePath;
  const status = copyOnly ? 'Copied to clipboard'
    : capture.clipboardCopied ? 'Copied to clipboard'
    : capture.clipboardError ? 'Clipboard unavailable'
    : 'Saved to folder';
  await showCaptureNotification({
    title: copyOnly ? 'Screenshot copied' : 'Screenshot saved',
    body: status,
    filePath: capture.filePath || null,
    folderPath: copyOnly ? null : capture.tcFolder
  });
}

export function configureCaptureNotification(isBusy = () => false, onSettingsChanged = () => {}) {
  const menu = document.createElement('details');
  menu.className = 'capture-notification-settings';
  menu.innerHTML = `
    <summary title="Settings" aria-label="Capture settings">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2"/><circle cx="12" cy="12" r="7"/></svg>
    </summary>
    <div class="help-popover capture-notification-popover">
      <h2>Fullscreen capture</h2>
      <label class="notification-setting"><span>Capture delay</span><select data-key="fullscreenDelay"><option value="0">Instant</option><option value="1">1 second</option><option value="3">3 seconds</option><option value="5">5 seconds</option></select></label>
      <h2 class="capture-settings-heading">Capture notification</h2>
      <label class="notification-setting"><span>Show notification after capture</span><input type="checkbox" data-key="enabled"></label>
      <label class="notification-setting"><span>Position</span><select data-key="position"><option value="auto">Auto (OS default)</option><option value="top-right">Top right</option><option value="top-left">Top left</option><option value="bottom-right">Bottom right</option><option value="bottom-left">Bottom left</option></select></label>
      <label class="notification-setting"><span>Duration</span><select data-key="duration"><option value="2">2 seconds</option><option value="3">3 seconds</option><option value="5">5 seconds</option></select></label>
      <label class="notification-setting"><span>Play capture sound</span><input type="checkbox" data-key="sound"></label>
      <div class="notification-setting notification-guard"><span>Hide during capture</span><strong>Always on</strong></div>
      <button type="button" class="secondary-btn compact" id="testCaptureToast">Test notification</button>
    </div>`;
  document.querySelector('#hideToTrayBtn').before(menu);
  const controls = [...menu.querySelectorAll('[data-key]')];
  const test = menu.querySelector('#testCaptureToast');
  const render = () => {
    for (const control of controls) {
      const key = control.dataset.key;
      if (control.type === 'checkbox') control.checked = settings[key];
      else control.value = String(settings[key]);
      control.disabled = key !== 'enabled' && key !== 'fullscreenDelay' && !settings.enabled;
    }
    test.disabled = !settings.enabled;
  };
  for (const control of controls) control.addEventListener('change', () => {
    const key = control.dataset.key;
    settings[key] = control.type === 'checkbox' ? control.checked : ['duration', 'fullscreenDelay'].includes(key) ? Number(control.value) : control.value;
    try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (_) {}
    if (key === 'enabled' && !settings.enabled) void dismissCaptureNotification().catch(console.warn);
    render();
    onSettingsChanged();
  });
  test.onclick = () => {
    if (isBusy()) return;
    // No simulated clipboard/save claims: this is only an explicit test.
    void showCaptureNotification({ title: 'MyTBC notification', body: 'Test notification · no screenshot taken' });
  };
  document.addEventListener('click', event => { if (menu.open && !menu.contains(event.target)) menu.open = false; });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') menu.open = false; });
  render();
}
