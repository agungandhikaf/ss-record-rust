import { invoke } from '@tauri-apps/api/tauri';
import { listen } from '@tauri-apps/api/event';

let current = null;
let generation = 0;
let exit = null;
const EXIT_MS = 180;
const $ = id => document.getElementById(id);

async function chime() {
  try {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    const context = new Audio();
    await context.resume();
    const tone = context.createOscillator(), gain = context.createGain();
    tone.type = 'sine'; tone.frequency.value = 660;
    gain.gain.setValueAtTime(.045, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, context.currentTime + .12);
    tone.connect(gain); gain.connect(context.destination);
    tone.start(); tone.stop(context.currentTime + .14);
    tone.onended = () => void context.close();
  } catch (_) { /* optional; some webviews block autoplay */ }
}

function resetPresentation(message) {
  const toast = $('notification');
  toast.classList.add('no-motion');
  toast.classList.remove('is-visible', 'is-leaving');
  const autoTop = navigator.platform.toLowerCase().includes('mac');
  const top = message.position === 'auto' ? autoTop : message.position.startsWith('top');
  document.documentElement.dataset.edge = top ? 'top' : 'bottom';
  document.documentElement.dataset.theme = message.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.error = String(message.error);
  $('toast-title').textContent = message.title;
  $('toast-body').textContent = message.body;
  $('toast-body').title = message.body;
  $('status-mark').setAttribute('d', message.error ? 'M12 5v8m0 4v.5' : 'm5 12 4 4L19 6');
  $('preview').hidden = !message.filePath;
  $('open-folder').hidden = !message.folderPath;
  // Keep a dismiss affordance when the notification has no evidence actions.
  $('dismiss').hidden = !!message.filePath || !!message.folderPath;
  // Force the transparent starting state before showing the native window.
  void toast.offsetWidth;
  toast.classList.remove('no-motion');
}

async function update() {
  const request = ++generation;
  const pending = await invoke('get_capture_toast');
  if (request !== generation || !pending || current?.token === pending.token) return;
  current = pending;
  exit = null;
  const { message, token } = pending;
  resetPresentation(message);
  const shown = await invoke('present_capture_toast', { token });
  // A superseded presentation may complete after a newer capture has started.
  // Rust independently rejects stale tokens and immediately hides during capture.
  if (!shown || current?.token !== token || exit?.token === token) return;
  $('notification').classList.add('is-visible');
  if (message.sound && !message.error) void chime();
}

async function dismiss(token, path = null) {
  if (!current || current.token !== token) return;
  if (exit?.token === token) {
    if (path) exit.path = path;
    return exit.promise;
  }
  const job = { token, path, promise: null };
  exit = job;
  const toast = $('notification');
  toast.classList.add('is-leaving');
  toast.classList.remove('is-visible');
  job.promise = (async () => {
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await new Promise(resolve => setTimeout(resolve, EXIT_MS));
    }
    // The token guard means an older fade-out cannot hide a new toast,
    // nor open a stale evidence action once capture has invalidated it.
    const dismissed = await invoke('dismiss_capture_toast', { token });
    if (dismissed && job.path) await invoke('open_path', { path: job.path });
  })();
  return job.promise;
}

const safe = promise => promise.catch(error => console.warn('Capture toast:', error));
$('dismiss').onclick = () => safe(dismiss(current?.token));
$('preview').onclick = () => safe(dismiss(current?.token, current?.message.filePath));
$('open-folder').onclick = () => safe(dismiss(current?.token, current?.message.folderPath));
document.addEventListener('keydown', e => { if (e.key === 'Escape') safe(dismiss(current?.token)); });

// Register both listeners before fetching: this also recovers an update queued
// while the hidden page loaded. Native expiry has a guarded hard-hide fallback.
Promise.all([
  listen('capture-toast-update', () => safe(update())),
  listen('capture-toast-expire', event => safe(dismiss(event.payload)))
]).then(() => safe(update())).catch(console.warn);
