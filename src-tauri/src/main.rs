#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use arboard::{Clipboard, ImageData};
use base64::Engine;
use image::ImageOutputFormat;
use image::Rgba;
use std::io::Cursor;
use chrono::Local;
use image::{DynamicImage, GenericImageView, RgbaImage};
use screenshots::Screen;
use serde::{Deserialize, Serialize};
use std::{
  borrow::Cow,
  fs,
  path::{Path, PathBuf},
  sync::Mutex,
  thread,
  time::Duration,
};
use tauri::{GlobalShortcutManager, Manager, CustomMenuItem, SystemTray, SystemTrayMenu, SystemTrayMenuItem, SystemTrayEvent};
use uuid::Uuid;
mod capture_toast;
mod mark_focus;
mod capture_editor;
mod smart_scroll_input;
use smart_scroll_input::ScrollMode;

// Native, non-prompting permission preflight. Resolve the screen API dynamically
// so older macOS versions without the symbol retain the existing capture path.
#[cfg(target_os = "macos")]
mod mac_permissions {
  use std::ffi::{c_char, c_int, c_void};

  extern "C" {
    fn dlopen(path: *const c_char, mode: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
    fn dlclose(handle: *mut c_void) -> c_int;
  }

  #[link(name = "ApplicationServices", kind = "framework")]
  extern "C" {
    fn AXIsProcessTrusted() -> u8;
  }

  pub fn screen_access(request: bool) -> Option<bool> {
    let symbol: &[u8] = if request { b"CGRequestScreenCaptureAccess\0" } else { b"CGPreflightScreenCaptureAccess\0" };
    // SAFETY: CoreGraphics exports these exact C bool(void) functions on supported
    // macOS versions. The handle stays open for the duration of the call.
    unsafe {
      let handle = dlopen(b"/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics\0".as_ptr().cast(), 1);
      if handle.is_null() { return None; }
      let address = dlsym(handle, symbol.as_ptr().cast());
      let result = if address.is_null() { None } else {
        let check: unsafe extern "C" fn() -> bool = std::mem::transmute(address);
        Some(check())
      };
      let _ = dlclose(handle);
      result
    }
  }

  pub fn accessibility() -> bool {
    // AXIsProcessTrusted reports trust without requesting or changing it.
    unsafe { AXIsProcessTrusted() != 0 }
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CapturePermissions {
  applicable: bool,
  screen_recording: Option<bool>,
  accessibility: Option<bool>,
}

#[tauri::command]
fn get_capture_permissions() -> CapturePermissions {
  #[cfg(target_os = "macos")]
  { CapturePermissions { applicable: true, screen_recording: mac_permissions::screen_access(false), accessibility: Some(mac_permissions::accessibility()) } }
  #[cfg(not(target_os = "macos"))]
  { CapturePermissions { applicable: false, screen_recording: None, accessibility: None } }
}

#[tauri::command]
fn open_capture_permission_settings(kind: String) -> Result<(), String> {
  #[cfg(target_os = "macos")]
  {
    use std::process::Command;
    let pane = match kind.as_str() {
      "screen" => "Privacy_ScreenCapture",
      "accessibility" => "Privacy_Accessibility",
      _ => return Err("Jenis permission tidak dikenal.".into()),
    };
    let url = format!("x-apple.systempreferences:com.apple.preference.security?{pane}");
    let result = Command::new("/usr/bin/open").arg(url).status().map_err(|e| e.to_string())?;
    if !result.success() { return Err("Buka System Settings > Privacy & Security secara manual.".into()); }
    Ok(())
  }
  #[cfg(not(target_os = "macos"))]
  { let _ = kind; Err("Pengaturan ini hanya tersedia di macOS.".into()) }
}

#[tauri::command]
fn request_screen_capture_permission() -> Result<(), String> {
  #[cfg(target_os = "macos")]
  {
    // Only called from the explicit user action, never at startup or on a shortcut.
    if mac_permissions::screen_access(false) != Some(true) {
      let _ = mac_permissions::screen_access(true);
    }
    open_capture_permission_settings("screen".into())
  }
  #[cfg(not(target_os = "macos"))]
  { Err("Pengaturan ini hanya tersedia di macOS.".into()) }
}

fn ensure_capture_permission(needs_accessibility: bool) -> Result<(), String> {
  #[cfg(target_os = "macos")]
  {
    if mac_permissions::screen_access(false) == Some(false) {
      return Err("Permission macOS: Screen Recording belum diizinkan. Buka Permissions di header MyTBC, aktifkan izin, lalu Quit dan buka ulang MyTBC.".into());
    }
    if needs_accessibility && !mac_permissions::accessibility() {
      return Err("Permission macOS: Long Screenshot memerlukan Accessibility. Buka Permissions di header MyTBC.".into());
    }
  }
  #[cfg(not(target_os = "macos"))]
  let _ = needs_accessibility;
  Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShortcutStatus {
  accelerator: String,
  registered: bool,
  error: Option<String>,
}

struct ShortcutRegistry(Mutex<Vec<ShortcutStatus>>);

struct MarkDraft {
  parent_folder: String,
  tc_name: String,
  image: DynamicImage,
  native_preview_png: Option<Vec<u8>>,
  token: String,
  area_mode: bool,
  theme: String,
  presented: bool,
}
struct MarkDraftStore(Mutex<Option<MarkDraft>>);
#[derive(Default)]
struct MarkReturnTarget(Mutex<Option<mark_focus::Target>>);

fn present_window_for_mark_editor(window: &tauri::Window) {
  let _ = window.show();
  let _ = window.unminimize();
  let _ = window.set_always_on_top(true);
  let _ = window.set_focus();
}

fn release_window_after_mark_editor(window: &tauri::Window) {
  let _ = window.set_always_on_top(false);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MarkRectangle { x: u32, y: u32, width: u32, height: u32 }


#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppConfig {
  last_parent_folder: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TcItem {
  tc_name: String,
  folder: String,
  status: String,
  step_count: u32,
  updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionState {
  parent_folder: String,
  #[serde(default)]
  current_tc_name: String,
  #[serde(default)]
  current_tc_folder: String,
  #[serde(default)]
  current_step: u32,
  #[serde(default = "default_session_status")]
  status: String,
  #[serde(default)]
  tc_list: Vec<TcItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureResult {
  tc_name: String,
  tc_folder: String,
  step: u32,
  file_name: String,
  file_path: String,
  timestamp: String,
  #[serde(default)]
  clipboard_copied: bool,
  #[serde(default)]
  clipboard_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TcMetadata {
  tc_name: String,
  #[serde(default = "default_tc_status")]
  status: String,
  created_at: String,
  updated_at: String,
  #[serde(default)]
  screenshots: Vec<CaptureResult>,
}

#[derive(Clone, Copy, Debug)]
struct CropRect {
  x: u32,
  y: u32,
  width: u32,
  height: u32,
}

const LONG_CAPTURE_MAX_FRAMES: usize = 64;
const LONG_CAPTURE_MAX_HEIGHT: u32 = 60_000;
const LONG_CAPTURE_MAX_PIXELS: u64 = 100_000_000;
const LONG_CAPTURE_SETTLE_FIRST_MS: u64 = 220;
const LONG_CAPTURE_SETTLE_POLL_MS: u64 = 140;
const LONG_CAPTURE_SETTLE_MAX_POLLS: usize = 5;
const LONG_CAPTURE_STABLE_DIFFERENCE: f64 = 0.65;
const LONG_CAPTURE_MAX_TOP_PROBES: usize = 16;
const LONG_CAPTURE_BOTTOM_EDGE_IGNORE: u32 = 24;
const DUAL_WINDOW_TOP_EDGE_IGNORE: u32 = 36;
const DUAL_WINDOW_BOTTOM_EDGE_IGNORE: u32 = 48;

fn default_session_status() -> String {
  "idle".to_string()
}

fn default_tc_status() -> String {
  "empty".to_string()
}

fn now_iso() -> String {
  Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

fn tc_name(number: u32) -> String {
  format!("TC{:03}", number)
}

fn session_path(parent: &Path) -> PathBuf {
  parent.join("session.json")
}

fn metadata_path(parent: &Path, tc_name: &str) -> PathBuf {
  parent.join(tc_name).join("metadata.json")
}

fn value_string(value: &serde_json::Value, keys: &[&str]) -> Option<String> {
  for key in keys {
    if let Some(text) = value.get(*key).and_then(|item| item.as_str()) {
      if !text.trim().is_empty() {
        return Some(text.to_string());
      }
    }
  }
  None
}

fn value_u32(value: &serde_json::Value, keys: &[&str]) -> Option<u32> {
  for key in keys {
    if let Some(number) = value.get(*key).and_then(|item| item.as_u64()) {
      return Some(number as u32);
    }
  }
  None
}

fn read_session_file(parent: &Path) -> Option<SessionState> {
  let path = session_path(parent);
  let content = fs::read_to_string(path).ok()?;
  let value = serde_json::from_str::<serde_json::Value>(&content).ok()?;

  // [SESSION_COMPAT_FIX]
  // Beberapa versi awal Electron/Tauri sempat memakai key session yang berbeda,
  // misalnya currentTC/currentTc. Setelah app di-update, session lama tetap harus bisa dibaca.
  let mut state = serde_json::from_value::<SessionState>(value.clone()).unwrap_or(SessionState {
    parent_folder: value_string(&value, &["parentFolder", "parent_folder"])
      .unwrap_or_else(|| parent.to_string_lossy().to_string()),
    current_tc_name: String::new(),
    current_tc_folder: String::new(),
    current_step: 0,
    status: "idle".to_string(),
    tc_list: Vec::new(),
  });

  if state.parent_folder.trim().is_empty() {
    state.parent_folder = value_string(&value, &["parentFolder", "parent_folder"])
      .unwrap_or_else(|| parent.to_string_lossy().to_string());
  }

  if state.current_tc_name.trim().is_empty() {
    state.current_tc_name = value_string(
      &value,
      &["currentTcName", "currentTCName", "currentTC", "currentTc", "current_tc_name"],
    )
    .unwrap_or_default();
  }

  if state.current_tc_folder.trim().is_empty() {
    state.current_tc_folder = value_string(
      &value,
      &["currentTcFolder", "currentTCFolder", "current_tc_folder"],
    )
    .unwrap_or_default();
  }

  if state.current_tc_folder.trim().is_empty() && !state.current_tc_name.trim().is_empty() {
    state.current_tc_folder = parent.join(&state.current_tc_name).to_string_lossy().to_string();
  }

  if state.current_step == 0 {
    state.current_step = value_u32(&value, &["currentStep", "current_step"]).unwrap_or(0);
  }

  if state.status.trim().is_empty() {
    state.status = if state.current_tc_name.trim().is_empty() {
      "idle".to_string()
    } else {
      "recording".to_string()
    };
  }

  Some(state)
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|e| format!("Gagal membuat folder: {e}"))?;
  }

  let content = serde_json::to_string_pretty(value).map_err(|e| format!("Gagal serialize JSON: {e}"))?;
  fs::write(path, content).map_err(|e| format!("Gagal menulis file JSON: {e}"))
}

fn save_session(state: &SessionState) -> Result<(), String> {
  write_json(&session_path(Path::new(&state.parent_folder)), state)
}

fn count_png_files(folder: &Path) -> u32 {
  fs::read_dir(folder)
    .map(|entries| {
      entries
        .flatten()
        .filter(|entry| {
          entry
            .path()
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("png"))
            .unwrap_or(false)
        })
        .count() as u32
    })
    .unwrap_or(0)
}

// Caption entries are additive: existing descriptions are never rewritten or deleted.
fn sync_captions(folder: &Path) -> Result<(), String> {
  let path = folder.join("captions.txt");
  let existing = fs::read_to_string(&path).unwrap_or_default();
  let mut content = existing.clone();
  let present = caption_blocks(&existing).into_iter().filter_map(|(n,_)|n).collect::<std::collections::BTreeSet<_>>();
  let mut steps = fs::read_dir(folder).map_err(|e|e.to_string())?.flatten()
    .filter(|e|e.path().extension().and_then(|s|s.to_str()).map(|s|s.eq_ignore_ascii_case("png")).unwrap_or(false))
    .filter_map(|e|parse_screenshot_step_from_name(&e.file_name().to_string_lossy())).collect::<std::collections::BTreeSet<_>>();
  if steps.is_empty() { steps.extend(1..=count_png_files(folder)); }
  for n in steps.difference(&present) {
    if !content.is_empty() { content.push_str("\n\n"); }
    content.push_str(&format!("{n}."));
  }
  if !path.exists() || content != existing {
    fs::write(path, content).map_err(|e| format!("Gagal memperbarui captions.txt: {e}"))?;
  }
  Ok(())
}

fn parse_screenshot_step_from_name(name: &str) -> Option<u32> {
  // [SCREENSHOT_SEQUENCE_DELETE_FIX]
  // Nomor screenshot harus mengikuti prefix file terbesar, bukan jumlah file.
  // Contoh: kalau 004 pernah dihapus dan file tersisa 001,002,003,005, capture berikutnya harus 006,
  // bukan 005 yang membuat prefix ganda. Format utama: 006_YYYYMMDD_HHMMSS_mmm_abcd.png.
  let stem = name.rsplit_once('.').map(|(left, _)| left).unwrap_or(name);
  let prefix = stem.split('_').next()?.trim();

  if prefix.is_empty() || !prefix.chars().all(|ch| ch.is_ascii_digit()) {
    return None;
  }

  prefix.parse::<u32>().ok().filter(|step| *step > 0)
}

fn screenshot_sequence_base(folder: &Path) -> u32 {
  // [SCREENSHOT_SEQUENCE_DELETE_FIX]
  // Jangan memakai count_png_files() sebagai dasar nomor berikutnya, karena user bisa menghapus screenshot
  // di tengah/akhir folder. Count bisa mundur dan membuat nomor lama muncul lagi.
  let max_numbered_step = fs::read_dir(folder)
    .map(|entries| {
      entries
        .flatten()
        .filter(|entry| {
          entry
            .path()
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("png"))
            .unwrap_or(false)
        })
        .filter_map(|entry| {
          let file_name = entry.file_name();
          parse_screenshot_step_from_name(&file_name.to_string_lossy())
        })
        .max()
        .unwrap_or(0)
    })
    .unwrap_or(0);

  let archived_max = fs::read_dir(folder.join(".mytbc-trash")).ok().into_iter().flatten().flatten()
    .filter_map(|entry|fs::read_dir(entry.path()).ok()).flatten().flatten()
    .filter_map(|entry|parse_screenshot_step_from_name(&entry.file_name().to_string_lossy())).max().unwrap_or(0);
  let max_numbered_step = max_numbered_step.max(archived_max);
  if max_numbered_step > 0 {
    max_numbered_step
  } else {
    // Fallback untuk file PNG lama/manual yang tidak punya prefix 001_, 002_, dst.
    count_png_files(folder)
  }
}

fn parse_tc_number(name: &str) -> Option<u32> {
  let suffix = name.strip_prefix("TC")?;
  suffix.parse::<u32>().ok()
}

fn find_max_tc_number(parent: &Path) -> u32 {
  fs::read_dir(parent)
    .map(|entries| {
      entries
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| {
          let file_name = entry.file_name();
          let name = file_name.to_string_lossy();
          parse_tc_number(&name)
        })
        .max()
        .unwrap_or(0)
    })
    .unwrap_or(0)
}

fn load_or_init_metadata(parent: &Path, tc_name: &str) -> TcMetadata {
  let path = metadata_path(parent, tc_name);
  if let Ok(content) = fs::read_to_string(path) {
    if let Ok(mut metadata) = serde_json::from_str::<TcMetadata>(&content) {
      if metadata.status.trim().is_empty() {
        metadata.status = default_tc_status();
      }
      return metadata;
    }
  }

  TcMetadata {
    tc_name: tc_name.to_string(),
    status: default_tc_status(),
    created_at: now_iso(),
    updated_at: now_iso(),
    screenshots: Vec::new(),
  }
}

fn save_tc_metadata_status(parent: &Path, tc_name: &str, status: &str) -> Result<(), String> {
  let mut metadata = load_or_init_metadata(parent, tc_name);
  metadata.status = status.to_string();
  metadata.updated_at = now_iso();
  write_json(&metadata_path(parent, tc_name), &metadata)
}

fn sort_tc_list(tc_list: &mut [TcItem]) {
  tc_list.sort_by_key(|item| parse_tc_number(&item.tc_name).unwrap_or(u32::MAX));
}

fn upsert_tc_item(state: &mut SessionState, tc_name: &str, status: &str) {
  let parent = Path::new(&state.parent_folder);
  let folder = parent.join(tc_name);
  let folder_string = folder.to_string_lossy().to_string();
  let step_count = count_png_files(&folder);
  let updated_at = now_iso();

  if let Some(item) = state.tc_list.iter_mut().find(|item| item.tc_name == tc_name) {
    item.folder = folder_string;
    item.status = status.to_string();
    item.step_count = step_count;
    item.updated_at = updated_at;
  } else {
    state.tc_list.push(TcItem {
      tc_name: tc_name.to_string(),
      folder: folder_string,
      status: status.to_string(),
      step_count,
      updated_at,
    });
  }

  sort_tc_list(&mut state.tc_list);
}

fn sync_tc_list_with_folders(state: &mut SessionState) {
  let parent = Path::new(&state.parent_folder);

  if let Ok(entries) = fs::read_dir(parent) {
    for entry in entries.flatten() {
      if !entry.path().is_dir() {
        continue;
      }

      let name = entry.file_name().to_string_lossy().to_string();
      if parse_tc_number(&name).is_none() {
        continue;
      }

      if !state.tc_list.iter().any(|item| item.tc_name == name) {
        let step_count = count_png_files(&entry.path());
        let status = if state.status == "recording" && state.current_tc_name == name {
          "in_progress"
        } else if step_count > 0 {
          "done"
        } else {
          "empty"
        };

        state.tc_list.push(TcItem {
          tc_name: name.clone(),
          folder: entry.path().to_string_lossy().to_string(),
          status: status.to_string(),
          step_count,
          updated_at: now_iso(),
        });
      }
    }
  }

  for item in state.tc_list.iter_mut() {
    let folder = parent.join(&item.tc_name);
    item.folder = folder.to_string_lossy().to_string();
    item.step_count = count_png_files(&folder);
    if item.status.trim().is_empty() {
      item.status = if item.step_count > 0 { "done" } else { "empty" }.to_string();
    }
  }

  if !state.current_tc_name.is_empty() && state.status == "recording" {
    let current_tc = state.current_tc_name.clone();
    upsert_tc_item(state, &current_tc, "in_progress");
  }

  sort_tc_list(&mut state.tc_list);
}

fn create_or_switch_tc_state(
  parent_folder: &str,
  mut state: SessionState,
  tc_number: u32,
  new_status: &str,
) -> Result<SessionState, String> {
  let parent = Path::new(parent_folder);
  let tc = tc_name(tc_number);
  let tc_folder = parent.join(&tc);

  fs::create_dir_all(&tc_folder).map_err(|e| format!("Gagal membuat folder {tc}: {e}"))?;
  sync_captions(&tc_folder)?;

  state.parent_folder = parent_folder.to_string();
  state.current_tc_name = tc.clone();
  state.current_tc_folder = tc_folder.to_string_lossy().to_string();
  state.current_step = screenshot_sequence_base(&tc_folder);
  state.status = "recording".to_string();
  upsert_tc_item(&mut state, &tc, new_status);
  save_tc_metadata_status(parent, &tc, new_status)?;
  save_session(&state)?;

  Ok(state)
}

fn normalize_session(mut state: SessionState) -> SessionState {
  if !state.current_tc_folder.is_empty() {
    state.current_step = screenshot_sequence_base(Path::new(&state.current_tc_folder));
  }
  sync_tc_list_with_folders(&mut state);
  state
}

#[cfg(target_os = "windows")]
fn active_window_bounds() -> Option<(i32, i32, i32, i32)> {
  use windows_sys::Win32::Foundation::RECT;
  use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowRect, IsIconic};

  unsafe {
    let hwnd = GetForegroundWindow();
    if hwnd.is_null() || IsIconic(hwnd) != 0 {
      return None;
    }

    let mut rect = RECT {
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
    };

    // Build fix Windows:
    // Gunakan GetWindowRect saja agar kompatibel dengan windows-sys di GitHub Actions.
    // Ini tetap mengambil batas window aktif, sehingga taskbar Windows tidak ikut terscreenshot.
    if GetWindowRect(hwnd, &mut rect) == 0 {
      return None;
    }

    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if width <= 120 || height <= 120 {
      return None;
    }

    Some((rect.left, rect.top, rect.right, rect.bottom))
  }
}

#[cfg(not(target_os = "windows"))]
fn active_window_bounds() -> Option<(i32, i32, i32, i32)> {
  None
}

#[cfg(target_os = "windows")]
fn desktop_work_area_bounds() -> Option<(i32, i32, i32, i32)> {
  use windows_sys::Win32::Foundation::RECT;
  use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETWORKAREA};

  unsafe {
    let mut rect = RECT {
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
    };

    if SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut rect as *mut RECT as *mut _, 0) == 0 {
      return None;
    }

    if rect.right <= rect.left || rect.bottom <= rect.top {
      return None;
    }

    Some((rect.left, rect.top, rect.right, rect.bottom))
  }
}

#[cfg(not(target_os = "windows"))]
fn desktop_work_area_bounds() -> Option<(i32, i32, i32, i32)> {
  None
}

fn browser_crop_insets() -> (u32, u32) {
  // Mode Browser Area:
  // - Windows: crop dari area address/search bar pada window aktif. Taskbar tidak ikut karena yang dicrop adalah window aktif.
  // - macOS/Linux fallback: crop dari screenshot monitor utama. Angka ini bisa disesuaikan kalau browser theme berbeda.
  if cfg!(target_os = "windows") {
    (48, 0)
  } else if cfg!(target_os = "macos") {
    // [MAC_BROWSER_TAB_CROP_FIX]
    // Crop lebih tinggi agar tab strip Chrome tidak ikut. Targetnya hasil mulai dari area address/search bar.
    (72, 72)
  } else {
    (52, 0)
  }
}

fn calculate_dual_window_crop(image_width: u32, image_height: u32) -> Option<CropRect> {
  if let Some((left, top, right, bottom)) = desktop_work_area_bounds() {
    let x = left.max(0) as u32;
    let y = top.max(0) as u32 + DUAL_WINDOW_TOP_EDGE_IGNORE;
    let right = right.max(0) as u32;
    let bottom = bottom.max(0) as u32;
    let width = right.saturating_sub(x);
    let height = bottom.saturating_sub(y);

    return clamp_crop_rect(
      CropRect {
        x,
        y,
        width,
        height,
      },
      image_width,
      image_height,
    );
  }

  let y = DUAL_WINDOW_TOP_EDGE_IGNORE.min(image_height.saturating_sub(1));
  let height = image_height
    .saturating_sub(y)
    .saturating_sub(DUAL_WINDOW_BOTTOM_EDGE_IGNORE);
  clamp_crop_rect(
    CropRect {
      x: 0,
      y,
      width: image_width,
      height,
    },
    image_width,
    image_height,
  )
}

fn clamp_crop_rect(rect: CropRect, image_width: u32, image_height: u32) -> Option<CropRect> {
  if image_width == 0 || image_height == 0 {
    return None;
  }

  let x = rect.x.min(image_width.saturating_sub(1));
  let y = rect.y.min(image_height.saturating_sub(1));
  let max_width = image_width.saturating_sub(x);
  let max_height = image_height.saturating_sub(y);
  let width = rect.width.min(max_width);
  let height = rect.height.min(max_height);

  if width < 80 || height < 80 {
    return None;
  }

  Some(CropRect { x, y, width, height })
}

fn is_suspicious_browser_crop(rect: &CropRect, image_width: u32, image_height: u32) -> bool {
  // [CROP_GUARD_FIX]
  // Report user menunjukkan hasil screenshot hanya berupa strip kecil bagian bawah layar.
  // Itu terjadi saat Windows mengembalikan foreground window yang bukan browser utama
  // (misalnya taskbar/language bar/child window) atau koordinat aktif belum stabil setelah app di-hide.
  // Daripada menyimpan crop kecil yang tidak berguna, fallback ke full screenshot.
  if image_width < 120 || image_height < 120 {
    return true;
  }

  let min_width = (image_width as f32 * 0.35) as u32;
  let min_height = (image_height as f32 * 0.45) as u32;
  if rect.width < min_width || rect.height < min_height {
    return true;
  }

  // Kalau crop dimulai terlalu bawah, hampir pasti yang kebaca adalah window kecil/overlay,
  // bukan area browser yang mau direkam.
  let lower_half_start = (image_height as f32 * 0.45) as u32;
  if rect.y > lower_half_start && rect.height < (image_height as f32 * 0.70) as u32 {
    return true;
  }

  false
}

fn is_fullscreen_like_window(left: i32, top: i32, right: i32, bottom: i32, image_width: u32, image_height: u32) -> bool {
  if image_width < 120 || image_height < 120 || right <= left || bottom <= top {
    return false;
  }

  let visible_left = left.max(0) as u32;
  let visible_top = top.max(0) as u32;
  let visible_right = (right.max(0) as u32).min(image_width);
  let visible_bottom = (bottom.max(0) as u32).min(image_height);

  if visible_right <= visible_left || visible_bottom <= visible_top {
    return false;
  }

  let visible_width = visible_right.saturating_sub(visible_left);
  let visible_height = visible_bottom.saturating_sub(visible_top);
  let near_left_edge = left <= 12 && visible_left <= 12;
  let near_top_edge = top <= 12 && visible_top <= 12;
  let covers_width = visible_width >= image_width.saturating_sub(16);
  let covers_height = visible_height >= image_height.saturating_sub(16);

  near_left_edge && near_top_edge && covers_width && covers_height
}

fn copy_image_to_clipboard(image: &image::DynamicImage) -> Result<(), String> {
  let rgba = image.to_rgba8();
  let width = rgba.width() as usize;
  let height = rgba.height() as usize;
  let bytes = rgba.into_raw();

  // [CLIPBOARD_CAPTURE_FIX]
  // Setiap screenshot tetap disimpan sebagai file PNG, lalu image final yang sama juga disalin ke clipboard.
  // Clipboard failure tidak boleh menggagalkan capture karena evidence file tetap lebih penting.
  let mut clipboard = Clipboard::new().map_err(|e| format!("Gagal membuka clipboard: {e}"))?;
  clipboard
    .set_image(ImageData {
      width,
      height,
      bytes: Cow::Owned(bytes),
    })
    .map_err(|e| format!("Gagal menyalin screenshot ke clipboard: {e}"))
}

fn prepare_captured_image(image: DynamicImage, fullscreen_mode: bool) -> DynamicImage {
  let (image_width, image_height) = image.dimensions();

  // [FULLSCREEN_DELAY_CAPTURE_FIX]
  // Untuk mode fullscreen/F11, simpan layar apa adanya. Jika crop Browser Area tetap dipakai,
  // hasil fullscreen bisa terlihat seperti gagal karena area atas konten ikut terpotong.
  if fullscreen_mode {
    image
  } else if let Some(crop) = calculate_browser_crop(image_width, image_height) {
    image.crop_imm(crop.x, crop.y, crop.width, crop.height)
  } else {
    image
  }
}

fn prepare_dual_window_image(image: DynamicImage) -> DynamicImage {
  let (image_width, image_height) = image.dimensions();
  if let Some(crop) = calculate_dual_window_crop(image_width, image_height) {
    image.crop_imm(crop.x, crop.y, crop.width, crop.height)
  } else {
    image
  }
}

fn save_final_image(final_image: DynamicImage, file_path: &Path) -> Result<(bool, Option<String>), String> {
  final_image
    .save(file_path)
    .map_err(|e| format!("Gagal menyimpan screenshot: {e}"))?;

  let clipboard_status = match copy_image_to_clipboard(&final_image) {
    Ok(()) => (true, None),
    Err(error) => (false, Some(error)),
  };

  Ok(clipboard_status)
}

fn save_captured_image(
  image: DynamicImage,
  file_path: &Path,
  fullscreen_mode: bool,
) -> Result<(bool, Option<String>), String> {
  save_final_image(prepare_captured_image(image, fullscreen_mode), file_path)
}

// Long Capture has its own browser viewport crop. A fixed 72-pixel
// reservation used by ordinary macOS screenshots can remove real content
// when the Dock is hidden. Read the primary display work area instead.
#[cfg(target_os = "macos")]
fn long_mac_bottom_inset(image_height: u32) -> Option<u32> {
  use cocoa::base::id;
  use cocoa::foundation::NSRect;
  use objc::{class, msg_send, sel, sel_impl};
  unsafe {
    let screens: id = msg_send![class!(NSScreen), screens];
    if screens.is_null() { return None; }
    let count: usize = msg_send![screens, count];
    if count == 0 { return None; }
    let screen: id = msg_send![screens, objectAtIndex: 0usize];
    let frame: NSRect = msg_send![screen, frame];
    let visible: NSRect = msg_send![screen, visibleFrame];
    if !frame.size.height.is_finite() || frame.size.height <= 0.0 ||
       !visible.origin.y.is_finite() || !frame.origin.y.is_finite() { return None; }
    let scale = image_height as f64 / frame.size.height;
    let bottom = ((visible.origin.y - frame.origin.y).max(0.0) * scale).round();
    if !bottom.is_finite() || bottom > image_height as f64 / 3.0 { return None; }
    Some(bottom as u32)
  }
}

fn prepare_long_browser_area(image: DynamicImage) -> DynamicImage {
  #[cfg(target_os = "macos")]
  {
    let (width, height) = image.dimensions();
    let top = browser_crop_insets().0.min(height.saturating_sub(1));
    let bottom = long_mac_bottom_inset(height).unwrap_or(0);
    let content_height = height.saturating_sub(top).saturating_sub(bottom);
    // Preserve all horizontal pixels; avoid suspiciously small viewport.
    if content_height >= 80 { image.crop_imm(0, top, width, content_height) } else { image }
  }
  #[cfg(not(target_os = "macos"))]
  {
    prepare_captured_image(image, false)
  }
}

// Exclude the thin fixed bottom edge for matching between frames, but do
// not throw it away permanently: append it once from the verified final view.
fn trim_long_matching_edge(image: DynamicImage) -> DynamicImage {
  let (width, height) = image.dimensions();
  if height > 200 + LONG_CAPTURE_BOTTOM_EDGE_IGNORE {
    image.crop_imm(0, 0, width, height - LONG_CAPTURE_BOTTOM_EDGE_IGNORE)
  } else { image }
}

fn prepare_long_viewport(image: DynamicImage) -> DynamicImage {
  trim_long_matching_edge(prepare_long_browser_area(image))
}

fn capture_display_image(screen: &Screen, file_path: &Path) -> Result<DynamicImage, String> {
  capture_display_image_with_preview(screen, file_path, false).map(|(image, _)| image)
}

// Selected Area uses the full screenshot without a browser crop. Keep the
// original, validated native PNG for its editor preview instead of encoding
// all Retina pixels a second time. Other capture modes keep their old path.
#[cfg(target_os = "macos")]
fn capture_display_image_with_preview(screen: &Screen, file_path: &Path, retain_png: bool) -> Result<(DynamicImage, Option<Vec<u8>>), String> {
  use std::process::Command;

  ensure_capture_permission(false)?;
  let temp_name = file_path
    .file_name()
    .and_then(|name| name.to_str())
    .map(|name| format!(".{name}.native-capture.tmp.png"))
    .unwrap_or_else(|| ".native-capture.tmp.png".to_string());
  let temp_path = file_path.with_file_name(temp_name);

  // [FULLSCREEN_CAPTURE_FIX]
  // macOS fullscreen apps live in a separate Space and the screenshots crate can fail/return a stale desktop
  // in some setups. The native screencapture command is more reliable for fullscreen windows, so try it first
  // and fall back to the Rust crate if the command is unavailable or blocked by Screen Recording permission.
  let mut command = Command::new("screencapture");
  command.arg("-x");
  if retain_png { command.args(["-t", "png"]); }
  let native_result = command.arg(&temp_path).output();

  if let Ok(output) = native_result {
    if output.status.success() && temp_path.exists() {
      let captured = if retain_png {
        fs::read(&temp_path).ok().and_then(|bytes| {
          let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).ok()?;
          Some((image, Some(bytes)))
        })
      } else {
        image::open(&temp_path).ok().map(|image| (image, None))
      };
      let _ = fs::remove_file(&temp_path);
      if let Some(captured) = captured { return Ok(captured); }
    } else {
      let _ = fs::remove_file(&temp_path);
    }
  }

  // Do not invoke the fallback if permission was revoked during native capture.
  ensure_capture_permission(false)?;
  let image = screen.capture().map_err(|e| format!("Gagal mengambil screenshot: {e}"))?;
  Ok((DynamicImage::ImageRgba8(image), None))
}

#[cfg(not(target_os = "macos"))]
fn capture_display_image_with_preview(screen: &Screen, _file_path: &Path, _retain_png: bool) -> Result<(DynamicImage, Option<Vec<u8>>), String> {
  let image = screen.capture().map_err(|e| format!("Gagal mengambil screenshot: {e}"))?;
  Ok((DynamicImage::ImageRgba8(image), None))
}

fn calculate_browser_crop(image_width: u32, image_height: u32) -> Option<CropRect> {
  let (top_crop, bottom_crop) = browser_crop_insets();

  if let Some((left, top, right, bottom)) = active_window_bounds() {
    // [FULLSCREEN_CAPTURE_FIX]
    // Kalau browser/app sedang F11/fullscreen, address bar biasanya tidak tampil.
    // Jangan pakai crop browser-area karena top crop 48/72px membuat hasil seperti gagal/terpotong.
    if is_fullscreen_like_window(left, top, right, bottom, image_width, image_height) {
      return clamp_crop_rect(
        CropRect {
          x: 0,
          y: 0,
          width: image_width,
          height: image_height,
        },
        image_width,
        image_height,
      );
    }

    let x = left.max(0) as u32;
    let y = top.max(0) as u32 + top_crop;
    let right = right.max(0) as u32;
    let bottom = bottom.max(0) as u32;
    let width = right.saturating_sub(x);
    let height = bottom.saturating_sub(y);

    if let Some(crop) = clamp_crop_rect(CropRect { x, y, width, height }, image_width, image_height) {
      // [CROP_GUARD_FIX]
      // Jika hasil crop terlalu kecil/aneh, jangan dipakai. Fallback ke full screenshot dilakukan
      // oleh save_captured_image() saat calculate_browser_crop() mengembalikan None.
      if is_suspicious_browser_crop(&crop, image_width, image_height) {
        return None;
      }
      return Some(crop);
    }

    return None;
  }

  // Fallback untuk macOS/Linux: crop monitor utama dengan offset tetap.
  let y = top_crop.min(image_height.saturating_sub(1));
  let height = image_height.saturating_sub(y).saturating_sub(bottom_crop);
  clamp_crop_rect(
    CropRect {
      x: 0,
      y,
      width: image_width,
      height,
    },
    image_width,
    image_height,
  )
}

#[cfg(target_os = "windows")]
fn release_capture_shortcut_keys() -> Result<(), String> {
  use std::mem::{size_of, zeroed};
  use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_KEYBOARD, KEYEVENTF_KEYUP, VK_CONTROL, VK_SHIFT,
  };

  unsafe {
    let mut inputs: [INPUT; 3] = zeroed();
    for (input, virtual_key) in inputs
      .iter_mut()
      .zip([VK_SHIFT, VK_CONTROL, 0x41_u16])
    {
      input.r#type = INPUT_KEYBOARD;
      input.Anonymous.ki.wVk = virtual_key;
      input.Anonymous.ki.dwFlags = KEYEVENTF_KEYUP;
    }

    let sent = SendInput(3, inputs.as_ptr(), size_of::<INPUT>() as i32);
    if sent != 3 {
      return Err("Gagal melepas tombol shortcut sebelum long screenshot.".to_string());
    }
  }

  Ok(())
}

#[cfg(not(target_os = "windows"))]
fn release_capture_shortcut_keys() -> Result<(), String> {
  // macOS membutuhkan sedikit waktu agar Command+Shift+A fisik dilepas user.
  thread::sleep(Duration::from_millis(350));
  Ok(())
}

fn sampled_image_difference(first: &DynamicImage, second: &DynamicImage) -> Option<f64> {
  if first.dimensions() != second.dimensions() {
    return None;
  }

  // Sample directly; avoid copying two full Retina frames for every poll.
  let width = first.width();
  let height = first.height();
  let x_step = (width / 96).max(1) as usize;
  let y_step = (height / 96).max(1) as usize;
  let mut difference = 0_u64;
  let mut samples = 0_u64;

  for y in (0..height).step_by(y_step) {
    for x in (0..width).step_by(x_step) {
      let left = first.get_pixel(x, y).0;
      let right = second.get_pixel(x, y).0;
      difference += left[0].abs_diff(right[0]) as u64;
      difference += left[1].abs_diff(right[1]) as u64;
      difference += left[2].abs_diff(right[2]) as u64;
      samples += 3;
    }
  }

  Some(difference as f64 / samples.max(1) as f64)
}

fn rgba_view(image: &DynamicImage) -> Cow<'_, RgbaImage> {
  match image.as_rgba8() {
    Some(rgba) => Cow::Borrowed(rgba),
    None => Cow::Owned(image.to_rgba8()),
  }
}

fn moving_band_ranges(previous: &RgbaImage, current: &RgbaImage) -> Vec<(u32, u32)> {
  let width = previous.width();
  let height = previous.height();
  let band_count = 24_u32.min(width.max(1));
  let band_width = (width / band_count).max(1);
  let y_start = height / 10;
  let y_end = height.saturating_sub(height / 10).max(y_start + 1);
  let y_step = ((y_end - y_start) / 40).max(1) as usize;
  let mut active_bands = Vec::new();

  for band in 0..band_count {
    let x_start = band * band_width;
    let x_end = if band + 1 == band_count {
      width
    } else {
      ((band + 1) * band_width).min(width)
    };
    let x_step = ((x_end.saturating_sub(x_start)) / 3).max(1) as usize;
    let mut difference = 0_u64;
    let mut samples = 0_u64;

    for y in (y_start..y_end).step_by(y_step) {
      for x in (x_start..x_end).step_by(x_step) {
        let left = previous.get_pixel(x.min(width - 1), y).0;
        let right = current.get_pixel(x.min(width - 1), y).0;
        difference += left[0].abs_diff(right[0]) as u64;
        difference += left[1].abs_diff(right[1]) as u64;
        difference += left[2].abs_diff(right[2]) as u64;
        samples += 3;
      }
    }

    let score = difference as f64 / samples.max(1) as f64;
    if score >= 4.0 {
      active_bands.push((x_start, x_end));
    }
  }

  active_bands
}

fn moving_sample_columns(previous: &RgbaImage, current: &RgbaImage) -> Vec<u32> {
  let width = previous.width();
  // This mask is only for overlap scoring. Never use it to crop evidence;
  // static sidebars, blank margins, headers and other columns belong in it.
  let active_bands = moving_band_ranges(previous, current);
  let mut columns = Vec::new();
  for (x_start, x_end) in active_bands {
    let span = x_end.saturating_sub(x_start).max(1);
    for part in 1..=3 {
      columns.push((x_start + span * part / 4).min(width - 1));
    }
  }

  // Halaman yang sangat polos bisa menghasilkan sedikit band aktif. Dalam kondisi itu,
  // gunakan area tengah konten, bukan sisi kiri/kanan yang biasanya berisi sidebar statis.
  if columns.len() < 8 {
    let x_start = width / 4;
    let x_end = width.saturating_sub(width / 4).max(x_start + 1);
    let x_step = ((x_end - x_start) / 48).max(1) as usize;
    columns = (x_start..x_end).step_by(x_step).collect();
  }

  columns
}

// Static header detection is based on the moving content columns, rather
// than the browser/sidebar pixels. A small blank region may also be ignored;
// the match must still contain enough rows and be unambiguous.
fn sticky_header_rows(previous: &RgbaImage, current: &RgbaImage, columns: &[u32]) -> u32 {
  let limit = (previous.height() / 3).min(480);
  let mut header = 0;
  let mut changed_rows = 0;
  for y in 0..limit {
    let difference: u64 = columns.iter().map(|&x| {
      let a = previous.get_pixel(x, y).0;
      let b = current.get_pixel(x, y).0;
      a[0].abs_diff(b[0]) as u64 + a[1].abs_diff(b[1]) as u64 + a[2].abs_diff(b[2]) as u64
    }).sum();
    let score = difference as f64 / (columns.len().max(1) * 3) as f64;
    if score > 2.0 {
      changed_rows += 1;
      if changed_rows >= 3 { break; }
    } else {
      if changed_rows > 0 { break; }
      header = y + 1;
    }
  }
  header
}

fn overlap_score(
  previous: &RgbaImage, current: &RgbaImage, columns: &[u32],
  header: u32, shift: u32,
) -> f64 {
  let overlap = current.height() - shift;
  let rows = overlap.saturating_sub(header);
  let step = (rows / 48).max(1) as usize;
  let mut difference = 0_u64;
  let mut samples = 0_u64;
  for y in (header..overlap).step_by(step) {
    for &x in columns {
      let a = previous.get_pixel(x, y + shift).0;
      let b = current.get_pixel(x, y).0;
      difference += a[0].abs_diff(b[0]) as u64 + a[1].abs_diff(b[1]) as u64 + a[2].abs_diff(b[2]) as u64;
      samples += 3;
    }
  }
  difference as f64 / samples.max(1) as f64 + 240.0 / samples.max(1) as f64
}

fn find_append_start(previous: &DynamicImage, current: &DynamicImage) -> Result<u32, String> {
  if previous.dimensions() != current.dimensions() {
    return Err("Ukuran viewport berubah saat long screenshot berjalan.".into());
  }
  let prev = rgba_view(previous);
  let next = rgba_view(current);
  let height = prev.height();
  if height < 80 || prev.width() == 0 { return Err("Viewport terlalu pendek untuk digabungkan.".into()); }
  let columns = moving_sample_columns(&prev, &next);
  let header = sticky_header_rows(&prev, &next, &columns);
  let min_match = (height / 12).clamp(12, 64);
  let max_shift = height.saturating_sub(header + min_match);
  if max_shift < 1 { return Err("Overlap tidak cukup setelah sticky header.".into()); }

  // Search every displacement, not only multiples of four. Searching a
  // single shift with a detected header is cheaper than the former nested
  // loops over all header/overlap combinations.
  let mut scores = Vec::with_capacity(max_shift as usize);
  for shift in 1..=max_shift {
    scores.push((overlap_score(&prev, &next, &columns, header, shift), shift));
  }
  scores.sort_by(|a, b| a.0.total_cmp(&b.0));
  let (score, shift) = scores[0];
  if score > 6.0 {
    return Err("Overlap tidak cukup cocok; halaman mungkin masih bergerak atau berubah.".into());
  }
  // Repeated/blank rows can produce deceptively similar matches. Never save
  // a guess when more than one displacement fits nearly as well.
  if let Some(&(alternative, _)) = scores.iter().find(|(_, candidate)| *candidate != shift) {
    if alternative - score <= (score * 0.20 + 0.15) {
      return Err("Overlap ambigu (konten serupa atau terlalu polos).".into());
    }
  }
  Ok(height - shift)
}

fn stitch_long_capture(frames: &[(DynamicImage, u32)]) -> Result<DynamicImage, String> {
  let (first, _) = frames
    .first()
    .ok_or_else(|| "Tidak ada frame long screenshot.".to_string())?;
  let width = first.width();
  let mut total_height = first.height();

  for (frame, append_start) in frames.iter().skip(1) {
    if frame.width() != width || *append_start >= frame.height() {
      return Err("Frame long screenshot tidak konsisten.".to_string());
    }
    total_height = total_height.saturating_add(frame.height() - append_start);
    if total_height > LONG_CAPTURE_MAX_HEIGHT {
      return Err(format!(
        "Halaman terlalu panjang. Batas hasil long screenshot adalah {LONG_CAPTURE_MAX_HEIGHT}px."
      ));
    }
  }

  if u64::from(width) * u64::from(total_height) > LONG_CAPTURE_MAX_PIXELS {
    return Err("Hasil long screenshot terlalu besar untuk disimpan dengan aman. Gunakan beberapa capture.".into());
  }
  let mut output = RgbaImage::new(width, total_height);
  let first_rgba = first.to_rgba8();
  image::imageops::replace(&mut output, &first_rgba, 0, 0);
  let mut output_y = first.height();

  for (frame, append_start) in frames.iter().skip(1) {
    let rgba = frame.to_rgba8();
    let portion = image::imageops::crop_imm(
      &rgba,
      0,
      *append_start,
      rgba.width(),
      rgba.height() - append_start,
    )
    .to_image();
    image::imageops::replace(&mut output, &portion, 0, output_y as i64);
    output_y += portion.height();
  }

  Ok(DynamicImage::ImageRgba8(output))
}

fn app_config_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
  let dir = app
    .path_resolver()
    .app_config_dir()
    .ok_or_else(|| "Gagal membaca folder config aplikasi.".to_string())?;

  fs::create_dir_all(&dir).map_err(|e| format!("Gagal membuat folder config aplikasi: {e}"))?;
  Ok(dir.join("app-config.json"))
}

#[tauri::command]
fn save_last_parent_folder(app: tauri::AppHandle, parent_folder: String) -> Result<(), String> {
  if parent_folder.trim().is_empty() {
    return Ok(());
  }

  // [LAST_PARENT_FOLDER_FIX]
  // Simpan parent folder terakhir di app config agar setelah aplikasi di-update,
  // user tidak perlu Browse ulang hanya untuk membaca session.json yang sudah ada.
  let config = AppConfig { last_parent_folder: parent_folder };
  write_json(&app_config_file(&app)?, &config)
}

#[tauri::command]
fn load_last_parent_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
  let path = app_config_file(&app)?;
  if !path.exists() {
    return Ok(None);
  }

  let content = fs::read_to_string(path).map_err(|e| format!("Gagal membaca config aplikasi: {e}"))?;
  let config = serde_json::from_str::<AppConfig>(&content)
    .map_err(|e| format!("Gagal membaca format config aplikasi: {e}"))?;

  if config.last_parent_folder.trim().is_empty() {
    return Ok(None);
  }

  if Path::new(&config.last_parent_folder).exists() {
    Ok(Some(config.last_parent_folder))
  } else {
    Ok(None)
  }
}

#[tauri::command]
fn read_session(parent_folder: String, fast: Option<bool>) -> Result<SessionState, String> {
  let parent = Path::new(&parent_folder);

  if let Some(state) = read_session_file(parent) {
    // Capture commands already persist the current step and TC item. Avoid
    // resyncing captions and enumerating every TC folder on each capture.
    if fast.unwrap_or(false) { return Ok(state); }
    for item in &state.tc_list { if Path::new(&item.folder).is_dir() { sync_captions(Path::new(&item.folder))?; } }
    return Ok(normalize_session(state));
  }

  Ok(SessionState {
    parent_folder,
    current_tc_name: String::new(),
    current_tc_folder: String::new(),
    current_step: 0,
    status: "idle".to_string(),
    tc_list: Vec::new(),
  })
}

#[tauri::command]
fn start_or_resume_flow(parent_folder: String) -> Result<SessionState, String> {
  let parent = Path::new(&parent_folder);
  fs::create_dir_all(parent).map_err(|e| format!("Gagal membuat parent folder: {e}"))?;

  if let Some(state) = read_session_file(parent) {
    let state = normalize_session(state);
    if state.status == "recording" && !state.current_tc_name.is_empty() {
      save_session(&state)?;
      return Ok(state);
    }

    // Kalau session sudah finished, mulai TC baru tanpa overwrite folder lama.
    let next_number = find_max_tc_number(parent) + 1;
    return create_or_switch_tc_state(&parent_folder, state, next_number.max(1), "in_progress");
  }

  let state = SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: String::new(),
    current_tc_folder: String::new(),
    current_step: 0,
    status: "idle".to_string(),
    tc_list: Vec::new(),
  };

  create_or_switch_tc_state(&parent_folder, state, 1, "in_progress")
}

#[tauri::command]
fn next_tc(parent_folder: String, current_tc_name: String) -> Result<SessionState, String> {
  let parent = Path::new(&parent_folder);
  fs::create_dir_all(parent).map_err(|e| format!("Gagal membuat parent folder: {e}"))?;

  let mut state = read_session_file(parent).unwrap_or(SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: current_tc_name.clone(),
    current_tc_folder: parent.join(&current_tc_name).to_string_lossy().to_string(),
    current_step: 0,
    status: "recording".to_string(),
    tc_list: Vec::new(),
  });

  state = normalize_session(state);

  if !current_tc_name.trim().is_empty() {
    upsert_tc_item(&mut state, &current_tc_name, "done");
    save_tc_metadata_status(parent, &current_tc_name, "done")?;
  }

  let current_number = parse_tc_number(&current_tc_name).unwrap_or(0);
  let next_number = find_max_tc_number(parent).max(current_number) + 1;
  create_or_switch_tc_state(&parent_folder, state, next_number, "in_progress")
}

#[tauri::command]
fn mark_pending(parent_folder: String, current_tc_name: String) -> Result<SessionState, String> {
  let parent = Path::new(&parent_folder);
  fs::create_dir_all(parent).map_err(|e| format!("Gagal membuat parent folder: {e}"))?;

  if current_tc_name.trim().is_empty() {
    return Err("Belum ada TC aktif untuk ditandai Pending.".to_string());
  }

  let mut state = read_session_file(parent).unwrap_or(SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: current_tc_name.clone(),
    current_tc_folder: parent.join(&current_tc_name).to_string_lossy().to_string(),
    current_step: 0,
    status: "recording".to_string(),
    tc_list: Vec::new(),
  });

  state = normalize_session(state);
  upsert_tc_item(&mut state, &current_tc_name, "pending");
  save_tc_metadata_status(parent, &current_tc_name, "pending")?;

  let current_number = parse_tc_number(&current_tc_name).unwrap_or(0);
  let next_number = find_max_tc_number(parent).max(current_number) + 1;
  create_or_switch_tc_state(&parent_folder, state, next_number, "in_progress")
}

#[tauri::command]
fn resume_tc(parent_folder: String, target_tc_name: String) -> Result<SessionState, String> {
  let parent = Path::new(&parent_folder);
  let target_folder = parent.join(&target_tc_name);

  if parse_tc_number(&target_tc_name).is_none() || !target_folder.exists() {
    return Err(format!("{target_tc_name} tidak ditemukan di parent folder."));
  }

  let mut state = read_session_file(parent).unwrap_or(SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: String::new(),
    current_tc_folder: String::new(),
    current_step: 0,
    status: "idle".to_string(),
    tc_list: Vec::new(),
  });

  state = normalize_session(state);

  // Saat user resume TC lama, TC aktif sebelumnya ditandai Pending agar tidak hilang dari alur kerja.
  if state.status == "recording" && !state.current_tc_name.is_empty() && state.current_tc_name != target_tc_name {
    let previous_tc = state.current_tc_name.clone();
    upsert_tc_item(&mut state, &previous_tc, "pending");
    save_tc_metadata_status(parent, &previous_tc, "pending")?;
  }

  state.current_tc_name = target_tc_name.clone();
  state.current_tc_folder = target_folder.to_string_lossy().to_string();
  sync_captions(&target_folder)?;
  state.current_step = count_png_files(&target_folder);
  state.status = "recording".to_string();
  upsert_tc_item(&mut state, &target_tc_name, "in_progress");
  save_tc_metadata_status(parent, &target_tc_name, "in_progress")?;
  save_session(&state)?;

  Ok(state)
}

fn do_capture(
  parent_folder: String,
  current_tc_name: String,
  current_step: u32,
  fullscreen_mode: bool,
) -> Result<CaptureResult, String> {
  if parent_folder.trim().is_empty() {
    return Err("Parent folder belum dipilih.".to_string());
  }

  if current_tc_name.trim().is_empty() {
    return Err("Flow belum dimulai. Klik Start / Resume Flow dulu.".to_string());
  }

  let parent = Path::new(&parent_folder);
  let tc_folder = parent.join(&current_tc_name);
  fs::create_dir_all(&tc_folder).map_err(|e| format!("Gagal membuat folder TC: {e}"))?;

  let _ = current_step;
  let step = screenshot_sequence_base(&tc_folder) + 1;
  let timestamp_for_file = Local::now().format("%Y%m%d_%H%M%S_%3f").to_string();
  let unique_id = Uuid::new_v4().simple().to_string()[0..4].to_string();
  let file_name = format!("{:03}_{}_{}.png", step, timestamp_for_file, unique_id);
  let file_path = tc_folder.join(&file_name);

  let screens = Screen::all().map_err(|e| format!("Gagal membaca layar: {e}"))?;
  let screen = screens.first().ok_or_else(|| "Tidak ada layar yang bisa dibaca.".to_string())?;

  // Browser Area Mode:
  // Ambil layar utama lalu crop agar hasil dimulai dari area address/search bar.
  // Di Windows, crop memakai batas window aktif sehingga taskbar tidak ikut.
  // Di macOS, capture native diprioritaskan agar window fullscreen di Space aktif tetap bisa diambil.
  let image = capture_display_image(screen, &file_path)?;
  let (clipboard_copied, clipboard_error) = save_captured_image(image, &file_path, fullscreen_mode)?;

  let capture = CaptureResult {
    tc_name: current_tc_name.clone(),
    tc_folder: tc_folder.to_string_lossy().to_string(),
    step,
    file_name,
    file_path: file_path.to_string_lossy().to_string(),
    timestamp: now_iso(),
    clipboard_copied,
    clipboard_error,
  };

  let mut metadata = load_or_init_metadata(parent, &current_tc_name);
  metadata.status = "in_progress".to_string();
  metadata.updated_at = now_iso();
  metadata.screenshots.push(capture.clone());
  write_json(&metadata_path(parent, &current_tc_name), &metadata)?;

  let mut session = read_session_file(parent).unwrap_or(SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: current_tc_name.clone(),
    current_tc_folder: tc_folder.to_string_lossy().to_string(),
    current_step: step,
    status: "recording".to_string(),
    tc_list: Vec::new(),
  });

  session.current_tc_name = current_tc_name;
  session.current_tc_folder = tc_folder.to_string_lossy().to_string();
  session.current_step = step;
  session.status = "recording".to_string();
  let session_tc = session.current_tc_name.clone();
  upsert_tc_item(&mut session, &session_tc, "in_progress");
  save_session(&session)?;
  sync_captions(&tc_folder)?;

  Ok(capture)
}

fn do_dual_window_capture(
  parent_folder: String,
  current_tc_name: String,
  current_step: u32,
) -> Result<CaptureResult, String> {
  if parent_folder.trim().is_empty() {
    return Err("Parent folder belum dipilih.".to_string());
  }

  if current_tc_name.trim().is_empty() {
    return Err("Flow belum dimulai. Klik Start / Resume Flow dulu.".to_string());
  }

  let parent = Path::new(&parent_folder);
  let tc_folder = parent.join(&current_tc_name);
  fs::create_dir_all(&tc_folder).map_err(|e| format!("Gagal membuat folder TC: {e}"))?;

  let _ = current_step;
  let step = screenshot_sequence_base(&tc_folder) + 1;
  let timestamp_for_file = Local::now().format("%Y%m%d_%H%M%S_%3f").to_string();
  let unique_id = Uuid::new_v4().simple().to_string()[0..4].to_string();
  let file_name = format!("{:03}_{}_{}_dual.png", step, timestamp_for_file, unique_id);
  let file_path = tc_folder.join(&file_name);

  let screens = Screen::all().map_err(|e| format!("Gagal membaca layar: {e}"))?;
  let screen = screens.first().ok_or_else(|| "Tidak ada layar yang bisa dibaca.".to_string())?;

  let image = capture_display_image(screen, &file_path)?;
  let (clipboard_copied, clipboard_error) =
    save_final_image(prepare_dual_window_image(image), &file_path)?;

  let capture = CaptureResult {
    tc_name: current_tc_name.clone(),
    tc_folder: tc_folder.to_string_lossy().to_string(),
    step,
    file_name,
    file_path: file_path.to_string_lossy().to_string(),
    timestamp: now_iso(),
    clipboard_copied,
    clipboard_error,
  };

  let mut metadata = load_or_init_metadata(parent, &current_tc_name);
  metadata.status = "in_progress".to_string();
  metadata.updated_at = now_iso();
  metadata.screenshots.push(capture.clone());
  write_json(&metadata_path(parent, &current_tc_name), &metadata)?;

  let mut session = read_session_file(parent).unwrap_or(SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: current_tc_name.clone(),
    current_tc_folder: tc_folder.to_string_lossy().to_string(),
    current_step: step,
    status: "recording".to_string(),
    tc_list: Vec::new(),
  });

  session.current_tc_name = current_tc_name;
  session.current_tc_folder = tc_folder.to_string_lossy().to_string();
  session.current_step = step;
  session.status = "recording".to_string();
  let session_tc = session.current_tc_name.clone();
  upsert_tc_item(&mut session, &session_tc, "in_progress");
  save_session(&session)?;
  sync_captions(&tc_folder)?;

  Ok(capture)
}

fn check_long_capture_target(target: mark_focus::Target) -> Result<(), String> {
  if mark_focus::foreground_target() != Some(target) {
    return Err("Window aktif berubah selama long screenshot. Jalankan ulang dari halaman target, jangan pindah aplikasi.".into());
  }
  Ok(())
}

fn same_long_frame(a: &DynamicImage, b: &DynamicImage) -> Result<bool, String> {
  let score = sampled_image_difference(a, b).ok_or("Ukuran viewport berubah saat long screenshot.")?;
  if score > LONG_CAPTURE_STABLE_DIFFERENCE { return Ok(false); }
  // A small moving container may be almost invisible in the whole-screen
  // average. Check horizontal bands before declaring the frame unchanged.
  let (width, height) = a.dimensions();
  let band_width = (width / 12).max(1);
  let y_step = (height / 80).max(1) as usize;
  for x0 in (0..width).step_by(band_width as usize) {
    let x1 = (x0 + band_width).min(width);
    let x_step = ((x1 - x0) / 16).max(1) as usize;
    let mut delta = 0_u64;
    let mut count = 0_u64;
    for y in (0..height).step_by(y_step) {
      for x in (x0..x1).step_by(x_step) {
        let p = a.get_pixel(x, y).0;
        let q = b.get_pixel(x, y).0;
        delta += p[0].abs_diff(q[0]) as u64 + p[1].abs_diff(q[1]) as u64 + p[2].abs_diff(q[2]) as u64;
        count += 3;
      }
    }
    if delta as f64 / count.max(1) as f64 > 2.0 { return Ok(false); }
  }
  Ok(true)
}

// Wait for actual stable frames, not a fixed 650ms after every input.
// A bounded poll loop also prevents a continuously changing page from hanging.
fn settled_long_frame(screen: &Screen, file_path: &Path, target: mark_focus::Target) -> Result<DynamicImage, String> {
  thread::sleep(Duration::from_millis(LONG_CAPTURE_SETTLE_FIRST_MS));
  check_long_capture_target(target)?;
  let mut last = prepare_long_viewport(capture_display_image(screen, file_path)?);
  for _ in 0..LONG_CAPTURE_SETTLE_MAX_POLLS {
    thread::sleep(Duration::from_millis(LONG_CAPTURE_SETTLE_POLL_MS));
    check_long_capture_target(target)?;
    let current = prepare_long_viewport(capture_display_image(screen, file_path)?);
    if same_long_frame(&last, &current)? { return Ok(DynamicImage::ImageRgba8(current.into_rgba8())); }
    last = current;
  }
  Err("Halaman masih berubah setelah scroll. Tunggu loading/animasi selesai, lalu ulangi long screenshot.".into())
}

fn long_scroll_frame(screen: &Screen, file_path: &Path, target: mark_focus::Target,
  mode: ScrollMode, amount: i32,
) -> Result<DynamicImage, String> {
  check_long_capture_target(target)?;
  smart_scroll_input::step(mode, amount)?;
  settled_long_frame(screen, file_path, target)
}

// Keyboard Home assists normal pages. Wheel-up probes then find the top of
// the scroll container under the pointer without assuming the key worked.
fn long_capture_top(screen: &Screen, file_path: &Path, target: mark_focus::Target, mode: ScrollMode) -> Result<DynamicImage, String> {
  check_long_capture_target(target)?;
  smart_scroll_input::document_start()?;
  let mut first = settled_long_frame(screen, file_path, target)?;
  let amount = smart_scroll_input::clamp_amount(mode, smart_scroll_input::initial_amount(mode, first.height()) * 2);
  for _ in 0..LONG_CAPTURE_MAX_TOP_PROBES {
    let current = long_scroll_frame(screen, file_path, target, mode, -amount)?;
    if same_long_frame(&first, &current)? { return Ok(current); }
    first = current;
  }
  Err("Belum bisa memastikan bagian atas halaman. Scroll ke paling atas area target, lalu jalankan lagi.".into())
}

// The final bottom edge is sourced from the real last screenshot, not
// extrapolated or discarded. Validate the same viewport before appending it.
fn verified_long_tail(full: DynamicImage, last: &DynamicImage) -> Result<Option<DynamicImage>, String> {
  let expected_trim = if full.height() > 200 + LONG_CAPTURE_BOTTOM_EDGE_IGNORE {
    LONG_CAPTURE_BOTTOM_EDGE_IGNORE
  } else { 0 };
  if full.width() != last.width() || full.height().saturating_sub(expected_trim) != last.height() {
    return Err("Ukuran viewport berubah saat menyimpan bagian akhir long screenshot.".into());
  }
  let matching = full.crop_imm(0, 0, full.width(), last.height());
  if !same_long_frame(last, &matching)? {
    return Err("Konten akhir berubah sebelum disimpan. Silakan ulangi long screenshot.".into());
  }
  if expected_trim == 0 { return Ok(None); }
  Ok(Some(full.crop_imm(0, last.height(), full.width(), expected_trim)))
}

// Two no-movement downward probes are not enough to distinguish bottom from
// lost scroll focus. Move up, verify overlap, then return to the last frame.
fn verify_long_capture_bottom(screen: &Screen, file_path: &Path, target: mark_focus::Target,
  mode: ScrollMode, amount: i32, last: &DynamicImage,
) -> Result<Option<DynamicImage>, String> {
  let probe = (amount / 2).max(1);
  let up = long_scroll_frame(screen, file_path, target, mode, -probe)?;
  if same_long_frame(last, &up)? || find_append_start(&up, last).is_err() {
    return Err("Scroll berhenti tetapi posisi akhir belum bisa diverifikasi. Pastikan cursor tetap di area yang dapat di-scroll.".into());
  }
  let returned = long_scroll_frame(screen, file_path, target, mode, probe)?;
  if !same_long_frame(last, &returned)? {
    return Err("Halaman berubah ketika memverifikasi bagian bawah; evidence tidak disimpan.".into());
  }
  check_long_capture_target(target)?;
  let full = prepare_long_browser_area(capture_display_image(screen, file_path)?);
  verified_long_tail(full, last)
}

fn capture_smart_long_frames(screen: &Screen, file_path: &Path, target: mark_focus::Target) -> Result<Vec<(DynamicImage,u32)>, String> {
  let mut mode = ScrollMode::Wheel;
  let mut previous = long_capture_top(screen, file_path, target, mode)?;
  let mut frames = vec![(previous.clone(), 0)];
  let mut total_height = previous.height();
  let mut amount = smart_scroll_input::initial_amount(mode, previous.height());

  while frames.len() < LONG_CAPTURE_MAX_FRAMES {
    let mut retries = 0;
    loop {
      let mut current = long_scroll_frame(screen, file_path, target, mode, amount)?;
      if same_long_frame(&previous, &current)? {
        // Lazy-loading and a focus delay can make the first wheel event appear
        // idle. Try again with more settle time before declaring no movement.
        thread::sleep(Duration::from_millis(300));
        current = settled_long_frame(screen, file_path, target)?;
        if same_long_frame(&previous, &current)? {
          current = long_scroll_frame(screen, file_path, target, mode, amount)?;
        }
        if same_long_frame(&previous, &current)? {
          if frames.len() == 1 && mode == ScrollMode::Wheel {
            // Some apps only respond to the focused control's arrow keys.
            // Restart from top before collecting any evidence.
            mode = ScrollMode::Keyboard;
            previous = long_capture_top(screen, file_path, target, mode)?;
            frames[0] = (previous.clone(), 0);
            total_height = previous.height();
            amount = smart_scroll_input::initial_amount(mode, previous.height());
            retries = 0;
            continue;
          }
          if frames.len() == 1 {
            return Err("Scroll tidak menggerakkan halaman. Letakkan cursor di atas area scroll, klik area kosong bila perlu, dan jalankan shortcut dari halaman tersebut.".into());
          }
          if let Some(tail) = verify_long_capture_bottom(screen, file_path, target, mode, amount, &previous)? {
            frames.push((tail, 0));
          }
          return Ok(frames);
        }
      }

      // Keep the complete browser viewport for all stored strips. The
      // overlap matcher itself selects informative/moving columns.
      match find_append_start(&previous, &current) {
        Ok(append_start) => {
          let shift = current.height() - append_start;
          let next_height = total_height.saturating_add(shift);
          if next_height > LONG_CAPTURE_MAX_HEIGHT ||
            u64::from(current.width()) * u64::from(next_height) > LONG_CAPTURE_MAX_PIXELS {
            return Err("Halaman terlalu panjang untuk ukuran gambar yang aman. Gunakan beberapa capture.".into());
          }
          // Keep only the newly exposed strip, not all full-resolution
          // viewports. The previous full frame alone is needed for matching.
          let strip = current.crop_imm(0, append_start, current.width(), shift);
          frames.push((strip, 0));
          total_height = next_height;
          amount = smart_scroll_input::adjusted_amount(mode, amount, shift, current.height());
          previous = current;
          break;
        }
        Err(error) => {
          // A smaller retry is safe only if we can return to the exact last
          // accepted viewport. Never guess a seam across skipped content.
          if retries >= 2 || amount <= 1 {
            return Err(format!("Smart Scroll gagal menyambung frame dengan aman: {error}"));
          }
          let restored = long_scroll_frame(screen, file_path, target, mode, -amount)?;
          if !same_long_frame(&previous, &restored)? {
            return Err(format!("Smart Scroll tidak dapat kembali ke frame sebelumnya untuk retry: {error}"));
          }
          amount = (amount / 2).max(1);
          retries += 1;
        }
      }
    }
  }
  Err(format!("Batas {LONG_CAPTURE_MAX_FRAMES} frame tercapai sebelum bagian bawah. Tidak ada evidence parsial yang disimpan."))
}

fn do_long_capture(
  parent_folder: String,
  current_tc_name: String,
  current_step: u32,
) -> Result<CaptureResult, String> {
  if parent_folder.trim().is_empty() {
    return Err("Parent folder belum dipilih.".to_string());
  }

  if current_tc_name.trim().is_empty() {
    return Err("Flow belum dimulai. Klik Start / Resume Flow dulu.".to_string());
  }

  let parent = Path::new(&parent_folder);
  let tc_folder = parent.join(&current_tc_name);
  fs::create_dir_all(&tc_folder).map_err(|e| format!("Gagal membuat folder TC: {e}"))?;

  let _ = current_step;
  let step = screenshot_sequence_base(&tc_folder) + 1;
  let timestamp_for_file = Local::now().format("%Y%m%d_%H%M%S_%3f").to_string();
  let unique_id = Uuid::new_v4().simple().to_string()[0..4].to_string();
  let file_name = format!("{:03}_{}_{}_long.png", step, timestamp_for_file, unique_id);
  let file_path = tc_folder.join(&file_name);

  let screens = Screen::all().map_err(|e| format!("Gagal membaca layar: {e}"))?;
  let screen = screens.iter().find(|screen| screen.display_info.is_primary).or_else(|| screens.first()).ok_or_else(|| "Tidak ada layar yang bisa dibaca.".to_string())?;

  // Pin the active app for every input and screenshot. If it changes,
  // stop instead of joining frames from different apps.
  release_capture_shortcut_keys()?;
  let target = mark_focus::foreground_target().ok_or("Buka halaman target terlebih dahulu, lalu gunakan shortcut Long Screenshot.")?;
  let frames = capture_smart_long_frames(screen, &file_path, target)?;
  let final_image = stitch_long_capture(&frames)?;
  let (clipboard_copied, clipboard_error) = save_final_image(final_image, &file_path)?;

  let capture = CaptureResult {
    tc_name: current_tc_name.clone(),
    tc_folder: tc_folder.to_string_lossy().to_string(),
    step,
    file_name,
    file_path: file_path.to_string_lossy().to_string(),
    timestamp: now_iso(),
    clipboard_copied,
    clipboard_error,
  };

  let mut metadata = load_or_init_metadata(parent, &current_tc_name);
  metadata.status = "in_progress".to_string();
  metadata.updated_at = now_iso();
  metadata.screenshots.push(capture.clone());
  write_json(&metadata_path(parent, &current_tc_name), &metadata)?;

  let mut session = read_session_file(parent).unwrap_or(SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: current_tc_name.clone(),
    current_tc_folder: tc_folder.to_string_lossy().to_string(),
    current_step: step,
    status: "recording".to_string(),
    tc_list: Vec::new(),
  });

  session.current_tc_name = current_tc_name;
  session.current_tc_folder = tc_folder.to_string_lossy().to_string();
  session.current_step = step;
  session.status = "recording".to_string();
  let session_tc = session.current_tc_name.clone();
  upsert_tc_item(&mut session, &session_tc, "in_progress");
  save_session(&session)?;
  sync_captions(&tc_folder)?;

  Ok(capture)
}

#[tauri::command]
fn begin_mark_capture(window: tauri::Window, store: tauri::State<MarkDraftStore>, focus: tauri::State<MarkReturnTarget>, parent_folder: String, current_tc_name: String, hide_window: bool, area_mode: Option<bool>, theme: Option<String>) -> Result<String, String> {
  if window.label() != "main" { return Err("Capture harus dimulai dari dashboard.".into()); }
  if store.0.lock().map_err(|_| "Editor sedang dipakai.")?.is_some() { return Err("Capture editor masih aktif.".into()); }
  if parent_folder.trim().is_empty() || current_tc_name.trim().is_empty() { return Err("Mulai flow terlebih dahulu.".into()); }
  let session = read_session_file(Path::new(&parent_folder)).ok_or("Session tidak ditemukan.")?;
  if session.status != "recording" || session.current_tc_name != current_tc_name { return Err("TC aktif sudah berubah; ulangi capture.".into()); }
  let overlay = window.app_handle().get_window("capture-editor").ok_or("Capture editor tidak tersedia.")?;
  ensure_capture_permission(false)?;
  // Prepare the hidden fullscreen geometry before the capture, not on show.
  // This also re-checks display size/position after a monitor change.
  capture_editor::prepare(&overlay)?;
  let capture_toast_guard = capture_toast::before_capture(&window)?;
  let mut previous_app = mark_focus::foreground_target();
  let hidden = if hide_window {
    capture_toast::hide_dashboard_for_capture(&window)?
  } else { false };
  if hidden { thread::sleep(Duration::from_millis(180)); }
  if hide_window && previous_app.is_none() { previous_app = mark_focus::foreground_target(); }
  capture_toast_guard.wait_until_hidden();
  let token = Uuid::new_v4().to_string();
  let result = (|| -> Result<(), String> {
    let screens = Screen::all().map_err(|e| e.to_string())?;
    let screen = screens.iter().find(|screen| screen.display_info.is_primary).or_else(|| screens.first()).ok_or("Layar tidak ditemukan.")?;
    let area_mode = area_mode.unwrap_or(false);
    let (image, native_preview_png) = capture_display_image_with_preview(
      screen, &std::env::temp_dir().join(format!("mytbc-mark-{}.png", Uuid::new_v4())), area_mode,
    )?;
    let image = prepare_captured_image(image, area_mode);
    *focus.0.lock().map_err(|_| "Editor sedang dipakai.")? = previous_app;
    *store.0.lock().map_err(|_| "Editor sedang dipakai.")? = Some(MarkDraft {
      parent_folder, tc_name: current_tc_name, image, native_preview_png, token: token.clone(), area_mode,
      theme: if theme.as_deref() == Some("dark") { "dark".into() } else { "light".into() },
      presented: false,
    });
    overlay.emit("capture-editor-update", ()).map_err(|e| e.to_string())?;
    Ok(())
  })();
  if let Err(error) = result {
    if let Ok(mut draft) = store.0.lock() { *draft = None; }
    if let Ok(mut previous) = focus.0.lock() { *previous = None; }
    if hidden { let _ = window.show(); }
    if let Some(target) = previous_app { mark_focus::restore(target); }
    return Err(error);
  }
  Ok(token)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureEditorDraft {
  token: String,
  data_url: String,
  area_mode: bool,
  tc_name: String,
  theme: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureEditorFinished {
  token: String,
  result: Option<CaptureResult>,
  error: Option<String>,
}

#[tauri::command]
fn get_capture_editor_draft(window: tauri::Window, store: tauri::State<MarkDraftStore>) -> Result<Option<CaptureEditorDraft>, String> {
  if window.label() != "capture-editor" { return Err("Window editor tidak valid.".into()); }
  let guard = store.0.lock().map_err(|_| "Editor tidak tersedia.")?;
  match guard.as_ref() {
    Some(draft) => Ok(Some(CaptureEditorDraft {
      token: draft.token.clone(), data_url: match draft.native_preview_png.as_ref() {
        Some(png) => format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)),
        None if draft.area_mode => encode_area_preview(&draft.image)?,
        None => encode_png(&draft.image)?,
      },
      area_mode: draft.area_mode, tc_name: draft.tc_name.clone(), theme: draft.theme.clone(),
    })),
    None => Ok(None),
  }
}

#[tauri::command]
fn present_capture_editor(window: tauri::Window, store: tauri::State<MarkDraftStore>, token: String) -> Result<bool, String> {
  if window.label() != "capture-editor" { return Err("Window editor tidak valid.".into()); }
  let mut guard = store.0.lock().map_err(|_| "Editor tidak tersedia.")?;
  let draft = match guard.as_mut() {
    Some(draft) if draft.token == token => draft,
    _ => return Ok(false),
  };
  if !draft.presented {
    capture_editor::present(&window)?;
    draft.presented = true;
  }
  Ok(true)
}

fn close_capture_overlay(window: &tauri::Window, focus: &MarkReturnTarget, token: String, result: Option<CaptureResult>, error: Option<String>) {
  let target = focus.0.lock().ok().and_then(|mut previous| previous.take());
  if let Some(target) = target { mark_focus::restore(target); }
  let _ = window.hide();
  if let Some(main) = window.app_handle().get_window("main") {
    let _ = main.emit("capture-editor-finished", CaptureEditorFinished { token, result, error });
  }
}

#[tauri::command]
fn finish_capture_editor(window: tauri::Window, store: tauri::State<MarkDraftStore>, focus: tauri::State<MarkReturnTarget>, token: String, action: String, rendered_png: Option<String>, crop: Option<MarkRectangle>, initialization_error: Option<String>) -> Result<bool, String> {
  if window.label() != "capture-editor" { return Err("Window editor tidak valid.".into()); }
  {
    let guard = store.0.lock().map_err(|_| "Editor tidak tersedia.")?;
    if !guard.as_ref().map_or(false, |draft| draft.token == token) { return Ok(false); }
  }
  let result = match action.as_str() {
    "save" | "copy" => Some(save_mark_capture(store, Vec::new(), rendered_png, crop, Some(action == "copy"))?),
    "cancel" => { cancel_mark_capture(store)?; None }
    _ => return Err("Aksi editor tidak valid.".into()),
  };
  close_capture_overlay(&window, &focus, token, result, initialization_error);
  Ok(true)
}

// Recovery if the hidden webview could not initialize or decode its image.
// A presented editor is never timed out while the user is working.
#[tauri::command]
fn abort_unpresented_capture(window: tauri::Window, store: tauri::State<MarkDraftStore>, focus: tauri::State<MarkReturnTarget>, token: String) -> Result<(), String> {
  if window.label() != "main" { return Err("Window tidak valid.".into()); }
  let overlay = window.app_handle().get_window("capture-editor").ok_or("Capture editor tidak tersedia.")?;
  {
    let mut guard = store.0.lock().map_err(|_| "Editor tidak tersedia.")?;
    if !guard.as_ref().map_or(false, |draft| draft.token == token && !draft.presented) { return Ok(()); }
    *guard = None;
  }
  close_capture_overlay(&overlay, &focus, token, None, Some("Capture editor gagal dibuka. Silakan ulangi capture.".into()));
  Ok(())
}

#[tauri::command]
fn cancel_mark_capture(store: tauri::State<MarkDraftStore>) -> Result<(), String> {
  *store.0.lock().map_err(|_| "Editor tidak tersedia.")? = None;
  Ok(())
}

#[tauri::command]
fn save_mark_capture(store: tauri::State<MarkDraftStore>, rectangles: Vec<MarkRectangle>, rendered_png: Option<String>, crop: Option<MarkRectangle>, copy_only: Option<bool>) -> Result<CaptureResult, String> {
  let mut guard = store.0.lock().map_err(|_| "Editor tidak tersedia.")?;
  let draft = guard.as_ref().ok_or("Tidak ada screenshot untuk disimpan.")?;
  let parent = Path::new(&draft.parent_folder);
  let session = read_session_file(parent).ok_or("Session tidak ditemukan.")?;
  if session.status != "recording" || session.current_tc_name != draft.tc_name { return Err("TC aktif berubah; screenshot tidak disimpan.".into()); }
  let tc_folder = parent.join(&draft.tc_name);
  fs::create_dir_all(&tc_folder).map_err(|e| e.to_string())?;
  let step = screenshot_sequence_base(&tc_folder) + 1;
  let suffix = if crop.is_some() { "area" } else { "mark" };
  let file_name = format!("{:03}_{}_{}_{}.png", step, Local::now().format("%Y%m%d_%H%M%S_%3f"), &Uuid::new_v4().simple().to_string()[..4], suffix);
  let file_path = tc_folder.join(&file_name);
  let source = if let Some(ref r) = crop {
    if r.width == 0 || r.height == 0 || r.x.saturating_add(r.width) > draft.image.width() || r.y.saturating_add(r.height) > draft.image.height() { return Err("Area tidak valid.".into()); }
    draft.image.crop_imm(r.x, r.y, r.width, r.height)
  } else { draft.image.clone() };
  let mut image = if let Some(encoded) = rendered_png {
    decode_editor_png(&encoded, source.dimensions())?.to_rgba8()
  } else { source.to_rgba8() };
  let (iw, ih) = image.dimensions();
  for rect in rectangles.iter().take(500) {
    if rect.width < 2 || rect.height < 2 || rect.x >= iw || rect.y >= ih { continue; }
    let x2 = rect.x.saturating_add(rect.width).min(iw - 1);
    let y2 = rect.y.saturating_add(rect.height).min(ih - 1);
    for t in 0..3u32 {
      for x in rect.x..=x2 {
        if rect.y + t < ih { image.put_pixel(x, rect.y + t, Rgba([239, 68, 68, 255])); }
        if y2 >= t { image.put_pixel(x, y2 - t, Rgba([239, 68, 68, 255])); }
      }
      for y in rect.y..=y2 {
        if rect.x + t < iw { image.put_pixel(rect.x + t, y, Rgba([239, 68, 68, 255])); }
        if x2 >= t { image.put_pixel(x2 - t, y, Rgba([239, 68, 68, 255])); }
      }
    }
  }
  if copy_only.unwrap_or(false) {
    copy_image_to_clipboard(&DynamicImage::ImageRgba8(image))?;
    let result = CaptureResult { tc_name: draft.tc_name.clone(), tc_folder: tc_folder.to_string_lossy().to_string(), step: session.current_step, file_name: String::new(), file_path: String::new(), timestamp: now_iso(), clipboard_copied: true, clipboard_error: None };
    *guard = None;
    return Ok(result);
  }
  let (clipboard_copied, clipboard_error) = save_final_image(DynamicImage::ImageRgba8(image), &file_path)?;
  let capture = CaptureResult { tc_name: draft.tc_name.clone(), tc_folder: tc_folder.to_string_lossy().to_string(), step, file_name, file_path: file_path.to_string_lossy().to_string(), timestamp: now_iso(), clipboard_copied, clipboard_error };
  let mut metadata = load_or_init_metadata(parent, &draft.tc_name);
  metadata.status = "in_progress".into();
  metadata.updated_at = now_iso();
  metadata.screenshots.push(capture.clone());
  write_json(&metadata_path(parent, &draft.tc_name), &metadata)?;
  let mut session = session;
  session.current_step = step;
  let tc = session.current_tc_name.clone();
  upsert_tc_item(&mut session, &tc, "in_progress");
  save_session(&session)?;
  sync_captions(&tc_folder)?;
  *guard = None;
  Ok(capture)
}

#[tauri::command]
fn capture_screenshot(
  window: tauri::Window,
  parent_folder: String,
  current_tc_name: String,
  current_step: u32,
  hide_window: bool,
  fullscreen_mode: Option<bool>,
  capture_delay_ms: Option<u64>,
  restore_window: Option<bool>,
) -> Result<CaptureResult, String> {
  ensure_capture_permission(false)?;
  let capture_toast_guard = capture_toast::before_capture(&window)?;
  let fullscreen_mode = fullscreen_mode.unwrap_or(false);

  // Honor only the selected capture delay, including captures from the tray
  // or a global shortcut while the dashboard is already hidden.
  let hidden = if hide_window {
    capture_toast::hide_dashboard_for_capture(&window)?
  } else { false };
  let requested_delay = capture_delay_ms.unwrap_or(0).min(10_000);
  // Keep the short compositor settle guard only when we hid the dashboard.
  let delay_ms = requested_delay.max(if hidden { 180 } else { 0 });
  if delay_ms > 0 { thread::sleep(Duration::from_millis(delay_ms)); }
  capture_toast_guard.wait_until_hidden();

  let result = do_capture(parent_folder, current_tc_name, current_step, fullscreen_mode);

  if hidden && restore_window.unwrap_or(true) {
    let _ = window.show();
    let _ = window.set_focus();
  }

  result
}

#[tauri::command]
fn capture_dual_window_screenshot(
  window: tauri::Window,
  parent_folder: String,
  current_tc_name: String,
  current_step: u32,
  hide_window: bool,
) -> Result<CaptureResult, String> {
  ensure_capture_permission(false)?;
  let capture_toast_guard = capture_toast::before_capture(&window)?;
  if hide_window && capture_toast::hide_dashboard_for_capture(&window)? {
    thread::sleep(Duration::from_millis(180));
  }
  capture_toast_guard.wait_until_hidden();

  let result = do_dual_window_capture(parent_folder, current_tc_name, current_step);

  if hide_window {
    let _ = window.show();
    let _ = window.set_focus();
  }

  result
}

#[tauri::command]
fn capture_long_screenshot(
  window: tauri::Window,
  parent_folder: String,
  current_tc_name: String,
  current_step: u32,
  hide_window: bool,
) -> Result<CaptureResult, String> {
  ensure_capture_permission(true)?;
  let capture_toast_guard = capture_toast::before_capture(&window)?;
  let hidden = capture_toast::hide_dashboard_for_capture(&window)?;
  if hidden {
    // The button gives the user time to place the pointer on the target.
    // A shortcut from the target only waits for compositor settling.
    thread::sleep(Duration::from_millis(if hide_window { 1_200 } else { 180 }));
  }
  capture_toast_guard.wait_until_hidden();

  let result = do_long_capture(parent_folder, current_tc_name, current_step);

  if hide_window && hidden {
    let _ = window.show();
    let _ = window.set_focus();
  }

  result
}

#[tauri::command]
fn finish_flow(parent_folder: String) -> Result<SessionState, String> {
  let parent = Path::new(&parent_folder);
  let mut state = read_session_file(parent).unwrap_or(SessionState {
    parent_folder: parent_folder.clone(),
    current_tc_name: String::new(),
    current_tc_folder: String::new(),
    current_step: 0,
    status: "idle".to_string(),
    tc_list: Vec::new(),
  });

  state = normalize_session(state);
  if !state.current_tc_name.is_empty() {
    let current_tc = state.current_tc_name.clone();
    upsert_tc_item(&mut state, &current_tc, "done");
    save_tc_metadata_status(parent, &current_tc, "done")?;
  }

  state.status = "finished".to_string();
  save_session(&state)?;
  Ok(state)
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
  if path.trim().is_empty() {
    return Err("Path masih kosong.".to_string());
  }

  open::that(path).map_err(|e| format!("Gagal membuka folder: {e}"))
}

#[tauri::command]
fn present_mark_editor_window(window: tauri::Window) -> Result<(), String> {
  present_window_for_mark_editor(&window);
  Ok(())
}

#[tauri::command]
fn release_mark_editor_window(window: tauri::Window, focus: tauri::State<MarkReturnTarget>, return_to_previous: Option<bool>) -> Result<(), String> {
  release_window_after_mark_editor(&window);
  let target = focus.0.lock().ok().and_then(|mut previous| previous.take());
  if return_to_previous.unwrap_or(false) {
    // Try the recorded app/window while MyTBC still has foreground rights,
    // then hide the editor/dashboard. If the app closed or activation is
    // denied, hiding still lets the OS choose the next active app.
    if let Some(target) = target { mark_focus::restore(target); }
    window.hide().map_err(|e| e.to_string())?;
  }
  Ok(())
}

// Evidence browser: only direct PNG children of an existing TC are accepted.
fn evidence_folder(parent: &str, tc: &str) -> Result<PathBuf, String> {
  if parse_tc_number(tc).is_none() || !tc.starts_with("TC") || !tc[2..].chars().all(|c| c.is_ascii_digit()) { return Err("TC tidak valid.".into()); }
  let root = fs::canonicalize(parent).map_err(|e| e.to_string())?;
  let folder = fs::canonicalize(root.join(tc)).map_err(|e| e.to_string())?;
  if folder.parent() != Some(root.as_path()) || !folder.is_dir() { return Err("Folder TC tidak valid.".into()); }
  Ok(folder)
}
fn evidence_file(folder: &Path, name: &str) -> Result<PathBuf, String> {
  let path = Path::new(name);
  if path.file_name().and_then(|n| n.to_str()) != Some(name) || !name.to_ascii_lowercase().ends_with(".png") { return Err("Nama evidence tidak valid.".into()); }
  let file = folder.join(name);
  if !file.is_file() || fs::symlink_metadata(&file).map_err(|e| e.to_string())?.file_type().is_symlink() { return Err("Evidence tidak tersedia.".into()); }
  Ok(file)
}
// On Windows (or native capture fallback), use a single fast lossless PNG
// filter for the area preview. The saved evidence still uses the original
// full-resolution draft, and all other PNG paths are unchanged.
fn encode_area_preview(image: &DynamicImage) -> Result<String, String> {
  use image::codecs::png::{CompressionType, FilterType, PngEncoder};
  use image::ImageEncoder;
  let mut data = Vec::new();
  PngEncoder::new_with_quality(&mut data, CompressionType::Fast, FilterType::Sub)
    .write_image(image.as_bytes(), image.width(), image.height(), image.color())
    .map_err(|e| e.to_string())?;
  Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(data)))
}
fn encode_png(image: &DynamicImage) -> Result<String, String> {
  let mut data = Vec::new();
  image.write_to(&mut Cursor::new(&mut data), ImageOutputFormat::Png).map_err(|e| e.to_string())?;
  Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(data)))
}
fn decode_editor_png(encoded: &str, expected: (u32,u32)) -> Result<DynamicImage,String> {
  let encoded = encoded.strip_prefix("data:image/png;base64,").ok_or("Format PNG tidak valid.")?;
  if encoded.len() > 180_000_000 { return Err("Gambar terlalu besar.".into()); }
  let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).map_err(|e| e.to_string())?;
  let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).map_err(|e| e.to_string())?;
  if image.dimensions() != expected { return Err("Ukuran gambar berubah.".into()); }
  Ok(image)
}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct EvidenceItem { name: String, step: Option<u32>, bytes: u64, caption: String }
fn caption_blocks(text: &str) -> Vec<(Option<u32>,String)> {
  let mut blocks: Vec<(Option<u32>,String)> = Vec::new();
  for line in text.lines() {
    let number = line.trim_start().split_once('.').and_then(|(n,_)| if !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) { n.parse::<u32>().ok() } else { None });
    if number.is_some() || blocks.is_empty() { blocks.push((number,line.to_string())); }
    else if let Some((_, block)) = blocks.last_mut() { block.push('\n'); block.push_str(line); }
  }
  blocks
}
fn read_evidence_order(folder: &Path) -> Vec<String> {
  fs::read_to_string(folder.join(".mytbc-gallery-order.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}
#[tauri::command]
fn list_evidence(parent_folder:String, tc_name:String) -> Result<Vec<EvidenceItem>,String> {
  let folder = evidence_folder(&parent_folder,&tc_name)?;
  let captions = caption_blocks(&fs::read_to_string(folder.join("captions.txt")).unwrap_or_default());
  let order = read_evidence_order(&folder);
  let mut items = Vec::new();
  for entry in fs::read_dir(&folder).map_err(|e|e.to_string())?.flatten() {
    let name = entry.file_name().to_string_lossy().to_string();
    if evidence_file(&folder,&name).is_err() || name.starts_with('.') { continue; }
    let step = parse_screenshot_step_from_name(&name);
    let caption = step.and_then(|n| captions.iter().find(|(id,_)| *id == Some(n))).map(|(_,v)|v.split_once('.').map(|(_,t)|t.trim().to_string()).unwrap_or_default()).unwrap_or_default();
    items.push(EvidenceItem { name, step, bytes: entry.metadata().map(|m|m.len()).unwrap_or(0), caption });
  }
  items.sort_by_key(|i| (order.iter().position(|n| n==&i.name).unwrap_or(usize::MAX), i.step.unwrap_or(u32::MAX), i.name.clone()));
  Ok(items)
}
#[tauri::command]
fn load_evidence_image(parent_folder:String, tc_name:String, name:String, thumbnail:bool) -> Result<String,String> {
  let folder=evidence_folder(&parent_folder,&tc_name)?;
  let image=image::open(evidence_file(&folder,&name)?).map_err(|e|e.to_string())?;
  encode_png(&if thumbnail { image.thumbnail(220,130) } else { image })
}
#[tauri::command]
fn copy_evidence(parent_folder:String, tc_name:String, name:String) -> Result<(),String> {
  let folder=evidence_folder(&parent_folder,&tc_name)?;
  copy_image_to_clipboard(&image::open(evidence_file(&folder,&name)?).map_err(|e|e.to_string())?)
}
#[tauri::command]
fn edit_evidence_caption(parent_folder:String, tc_name:String, name:String, caption:String) -> Result<(),String> {
  let folder=evidence_folder(&parent_folder,&tc_name)?;
  evidence_file(&folder,&name)?;
  let step=parse_screenshot_step_from_name(&name).ok_or("Filename tanpa nomor; edit captions.txt secara manual.")?;
  let path=folder.join("captions.txt");
  let old=fs::read_to_string(&path).unwrap_or_default();
  let mut starts = Vec::new();
  let mut offset = 0;
  for line in old.split_inclusive('\n') {
    if let Some((prefix,_))=line.trim_start().split_once('.') {
      if !prefix.is_empty() && prefix.chars().all(|c|c.is_ascii_digit()) {
        if let Ok(n)=prefix.parse::<u32>() { starts.push((n,offset)); }
      }
    }
    offset+=line.len();
  }
  if starts.iter().filter(|(n,_)|*n==step).count()>1 {return Err("Nomor caption ganda; rapikan captions.txt dahulu.".into());}
  let value=format!("{}. {}",step,caption.replace('\r',"").replace('\n'," ").trim());
  let mut updated=old.clone();
  if let Some(i)=starts.iter().position(|(n,_)|*n==step){
    let start=starts[i].1;
    let end=starts.get(i+1).map(|(_,o)|*o).unwrap_or(old.len());
    let block=&old[start..end];
    let trailing=&block[block.trim_end_matches(|c:char|c=='\n'||c=='\r').len()..];
    updated.replace_range(start..end,&format!("{value}{trailing}"));
  } else { if !updated.is_empty(){updated.push_str("\n\n");}updated.push_str(&value); }
  if path.exists(){ fs::copy(&path,folder.join(format!(".captions-{}.bak",Uuid::new_v4()))).map_err(|e|e.to_string())?; }
  let tmp=folder.join(format!(".captions-{}.tmp",Uuid::new_v4()));
  fs::write(&tmp,updated).map_err(|e|e.to_string())?;
  fs::rename(&tmp,path).map_err(|e|e.to_string())
}
#[tauri::command]
fn reorder_evidence(parent_folder:String, tc_name:String, names:Vec<String>) -> Result<(),String> {
  let folder=evidence_folder(&parent_folder,&tc_name)?;
  let mut actual=list_evidence(parent_folder,tc_name)?.into_iter().map(|i|i.name).collect::<Vec<_>>();
  let mut provided=names.clone(); actual.sort();provided.sort();
  if actual!=provided{return Err("Daftar evidence berubah; refresh gallery.".into());}
  write_json(&folder.join(".mytbc-gallery-order.json"),&names)
}
#[tauri::command]
fn archive_evidence(parent_folder:String, tc_name:String, name:String) -> Result<(),String> {
  let folder=evidence_folder(&parent_folder,&tc_name)?;
  let file=evidence_file(&folder,&name)?;
  let trash=folder.join(".mytbc-trash").join(Uuid::new_v4().to_string());
  fs::create_dir_all(&trash).map_err(|e|e.to_string())?;
  let parent=Path::new(&parent_folder);
  let meta_path=metadata_path(parent,&tc_name);
  let old_meta=fs::read(&meta_path).ok();
  if let Some(ref bytes)=old_meta{fs::write(trash.join("metadata.json"),bytes).map_err(|e|e.to_string())?;}
  let mut metadata=load_or_init_metadata(parent,&tc_name);
  fs::rename(&file,trash.join(&name)).map_err(|e|e.to_string())?;
  metadata.screenshots.retain(|i| i.file_name!=name);
  if let Err(error)=write_json(&meta_path,&metadata){let _=fs::rename(trash.join(&name),&file);if let Some(bytes)=old_meta{let _=fs::write(&meta_path,bytes);}return Err(error);}
  // Keep historical caption numbers and filenames stable. Session counts refresh from disk.
  Ok(())
}
#[tauri::command]
fn replace_evidence_image(parent_folder:String,tc_name:String,name:String,rendered_png:String)->Result<(),String>{
  let folder=evidence_folder(&parent_folder,&tc_name)?;
  let file=evidence_file(&folder,&name)?;
  let original=image::open(&file).map_err(|e|e.to_string())?;
  let result=decode_editor_png(&rendered_png,original.dimensions())?;
  let backup=folder.join(".mytbc-originals");fs::create_dir_all(&backup).map_err(|e|e.to_string())?;
  fs::copy(&file,backup.join(format!("{}-{}",Uuid::new_v4(),name))).map_err(|e|e.to_string())?;
  let tmp=folder.join(format!(".edit-{}.tmp",Uuid::new_v4()));
  result.save_with_format(&tmp,image::ImageFormat::Png).map_err(|e|e.to_string())?;
  fs::rename(&tmp,&file).map_err(|e|e.to_string())?;
  Ok(())
}

#[tauri::command]
fn update_tray_status(app:tauri::AppHandle, recording:bool, tc_name:String, count:u32)->Result<(),String>{
  let title=if recording{format!("Recording {tc_name} · {count} screenshots")}else{"MyTBC · Standby".into()};
  app.tray_handle().get_item("status").set_title(title).map_err(|e|e.to_string())
}

#[tauri::command]
fn get_shortcut_status(state: tauri::State<ShortcutRegistry>) -> Result<Vec<ShortcutStatus>, String> {
  state
    .0
    .lock()
    .map(|items| items.clone())
    .map_err(|_| "Gagal membaca status shortcut.".to_string())
}

fn main() {
  let mut tray_menu = SystemTrayMenu::new().add_item(CustomMenuItem::new("status", "MyTBC · Idle").disabled()).add_item(CustomMenuItem::new("open", "Open MyTBC"));
  for (id,title) in [("shortcut-capture","Screenshot"),("shortcut-capture-mark","Capture + Mark"),("shortcut-capture-area","Selected Area"),("shortcut-capture-dual-window","Dual Window"),("shortcut-capture-long","Long Screenshot"),("tray-fullscreen","Fullscreen"),("shortcut-next-tc","Next TC"),("shortcut-mark-pending","Pending"),("shortcut-finish","Finish Flow"),("tray-gallery","Evidence Gallery")] {
    tray_menu=tray_menu.add_item(CustomMenuItem::new(id,title));
  }
  tray_menu=tray_menu.add_native_item(SystemTrayMenuItem::Separator).add_item(CustomMenuItem::new("quit","Quit MyTBC"));
  tauri::Builder::default()
    .system_tray(SystemTray::new().with_menu(tray_menu))
    .on_system_tray_event(|app,event| {
      if let SystemTrayEvent::MenuItemClick{id,..}=event {
        if id=="quit" { app.exit(0); }
        else if id=="open" || id=="tray-gallery" {
          if app.state::<MarkDraftStore>().0.lock().map_or(true, |draft| draft.is_some()) { return; }
          if let Some(window)=app.get_window("main") { let _=window.show();let _=window.unminimize();let _=window.set_focus(); }
          if id=="tray-gallery" { let _=app.emit_all(&id,()); }
        } else { let _=app.emit_all(&id,()); }
      }
    })
    .on_window_event(|event| {
      if let tauri::WindowEvent::CloseRequested{api,..}=event.event(){
        api.prevent_close();
        if event.window().label() == "capture-toast" {
          let _ = capture_toast::clear(&event.window().app_handle(), None);
        } else if event.window().label() == "capture-editor" {
          let _ = event.window().emit("capture-editor-cancel", ());
        } else {
          let _=event.window().emit("tray-close",());
        }
      }
    })
    .manage(ShortcutRegistry(Mutex::new(Vec::new())))
    .manage(MarkDraftStore(Mutex::new(None)))
    .manage(MarkReturnTarget::default())
    .manage(capture_toast::ToastState::default())
    .setup(|app| {
      #[cfg(target_os="macos")]
      app.set_activation_policy(tauri::ActivationPolicy::Accessory);
      // Pre-size the hidden webview at startup, so even the first screenshot
      // uses the final viewport. Retry on capture if a monitor is unavailable.
      if let Some(overlay) = app.get_window("capture-editor") {
        if let Err(error) = capture_editor::prepare(&overlay) {
          eprintln!("Prepare capture editor: {error}");
        }
      }
      let shortcuts = [
        ("CommandOrControl+Shift+S", "shortcut-capture"),
        ("CommandOrControl+Shift+M", "shortcut-capture-mark"),
        ("CommandOrControl+Shift+E", "shortcut-capture-area"),
        ("CommandOrControl+Shift+A", "shortcut-capture-long"),
        ("CommandOrControl+Shift+1", "shortcut-capture-fullscreen"),
        ("CommandOrControl+Shift+D", "shortcut-capture-dual-window"),
        ("CommandOrControl+Shift+N", "shortcut-next-tc"),
        ("CommandOrControl+Shift+P", "shortcut-mark-pending"),
        ("CommandOrControl+Shift+F", "shortcut-finish"),
      ];

      for (accelerator, event_name) in shortcuts {
        let app_handle = app.handle();
        let event_name = event_name.to_string();
        let accelerator_for_status = accelerator.to_string();

        let register_result = app.global_shortcut_manager().register(accelerator, move || {
          let _ = app_handle.emit_all(&event_name, ());
        });

        let status = ShortcutStatus {
          accelerator: accelerator_for_status,
          registered: register_result.is_ok(),
          error: register_result.err().map(|e| e.to_string()),
        };

        if let Ok(mut items) = app.state::<ShortcutRegistry>().0.lock() {
          items.push(status);
        }
      }

      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      save_last_parent_folder,
      load_last_parent_folder,
      read_session,
      start_or_resume_flow,
      next_tc,
      mark_pending,
      resume_tc,
      capture_screenshot,
      begin_mark_capture,
      get_capture_editor_draft,
      present_capture_editor,
      finish_capture_editor,
      abort_unpresented_capture,
      save_mark_capture,
      cancel_mark_capture,
      present_mark_editor_window,
      release_mark_editor_window,
      capture_dual_window_screenshot,
      capture_long_screenshot,
      finish_flow,
      open_path,
      update_tray_status, list_evidence, load_evidence_image, copy_evidence, edit_evidence_caption, reorder_evidence, archive_evidence, replace_evidence_image,
      capture_toast::queue_capture_toast,
      capture_toast::get_capture_toast,
      capture_toast::present_capture_toast,
      capture_toast::dismiss_capture_toast,
      get_shortcut_status,
      get_capture_permissions,
      request_screen_capture_permission,
      open_capture_permission_settings
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
  use super::*;
  use image::Rgba;

  fn page_image(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
      let seed = x.wrapping_mul(73_856_093) ^ y.wrapping_mul(19_349_663);
      Rgba([
        (seed & 0xff) as u8,
        ((seed >> 8) & 0xff) as u8,
        ((seed >> 16) & 0xff) as u8,
        255,
      ])
    })
  }

  #[test]
  fn detects_overlap_and_stitches_regular_page() {
    let page = page_image(120, 520);
    let first = DynamicImage::ImageRgba8(image::imageops::crop_imm(&page, 0, 0, 120, 200).to_image());
    let second =
      DynamicImage::ImageRgba8(image::imageops::crop_imm(&page, 0, 160, 120, 200).to_image());
    let third =
      DynamicImage::ImageRgba8(image::imageops::crop_imm(&page, 0, 320, 120, 200).to_image());

    let second_start = find_append_start(&first, &second).expect("overlap frame kedua");
    let third_start = find_append_start(&second, &third).expect("overlap frame ketiga");
    assert_eq!(second_start, 40);
    assert_eq!(third_start, 40);

    let stitched = stitch_long_capture(&[
      (first, 0),
      (second, second_start),
      (third, third_start),
    ])
    .expect("stitch berhasil")
    .to_rgba8();
    assert_eq!(stitched.dimensions(), page.dimensions());
    assert_eq!(stitched, page);
  }

  #[test]
  fn smart_scroll_matches_odd_pixel_displacements() {
    let page = page_image(120, 520);
    let first = DynamicImage::ImageRgba8(image::imageops::crop_imm(&page, 0, 0, 120, 200).to_image());
    for shift in [157_u32, 158, 159, 160, 161, 163, 164] {
      let second = DynamicImage::ImageRgba8(image::imageops::crop_imm(&page, 0, shift, 120, 200).to_image());
      assert_eq!(find_append_start(&first, &second).expect("smart overlap"), 200 - shift);
    }
  }

  #[test]
  fn smart_scroll_rejects_ambiguous_repeating_rows() {
    let tile = page_image(120, 20);
    let first = DynamicImage::ImageRgba8(RgbaImage::from_fn(120, 200, |x, y| *tile.get_pixel(x, y % 20)));
    let second = DynamicImage::ImageRgba8(RgbaImage::from_fn(120, 200, |x, y| *tile.get_pixel(x, (y + 9) % 20)));
    assert!(find_append_start(&first, &second).is_err());
    let blank = DynamicImage::ImageRgba8(RgbaImage::from_pixel(120, 200, Rgba([255,255,255,255])));
    assert!(find_append_start(&blank, &blank).is_err());
  }

  #[test]
  fn ignores_repeated_sticky_header_when_matching() {
    let width = 120;
    let viewport_height = 200;
    let header_height = 36;
    let page = page_image(width, 400);
    let header = image::imageops::crop_imm(&page, 0, 0, width, header_height).to_image();

    let first = DynamicImage::ImageRgba8(
      image::imageops::crop_imm(&page, 0, 0, width, viewport_height).to_image(),
    );
    let mut second = RgbaImage::new(width, viewport_height);
    image::imageops::replace(&mut second, &header, 0, 0);
    let second_content = image::imageops::crop_imm(
      &page,
      0,
      176,
      width,
      viewport_height - header_height,
    )
    .to_image();
    image::imageops::replace(&mut second, &second_content, 0, header_height as i64);
    let second = DynamicImage::ImageRgba8(second);

    let append_start = find_append_start(&first, &second).expect("overlap dengan sticky header");
    assert_eq!(append_start, 60);
  }

  #[test]
  fn ignores_static_sidebar_when_matching_scrolled_content() {
    let width = 240;
    let viewport_height = 200;
    let sidebar_width = 72;
    let page = page_image(width, 400);
    let first =
      image::imageops::crop_imm(&page, 0, 0, width, viewport_height).to_image();
    let mut second =
      image::imageops::crop_imm(&page, 0, 160, width, viewport_height).to_image();
    let static_sidebar =
      image::imageops::crop_imm(&first, 0, 0, sidebar_width, viewport_height).to_image();
    image::imageops::replace(&mut second, &static_sidebar, 0, 0);

    let append_start = find_append_start(
      &DynamicImage::ImageRgba8(first),
      &DynamicImage::ImageRgba8(second),
    )
    .expect("overlap dengan sidebar statis");
    assert_eq!(append_start, 40);
  }

  #[test]
  fn stitched_output_keeps_both_static_sidebars_and_full_width() {
    let width = 240;
    let height = 200;
    let sidebar_width = 60;
    let page = page_image(width, 360);
    let first = image::imageops::crop_imm(&page, 0, 0, width, height).to_image();
    let mut second = image::imageops::crop_imm(&page, 0, 160, width, height).to_image();
    // Simulate a dashboard whose left and right areas stay fixed.
    for x in [0, width - sidebar_width] {
      let sidebar = image::imageops::crop_imm(&first, x, 0, sidebar_width, height).to_image();
      image::imageops::replace(&mut second, &sidebar, x as i64, 0);
    }
    let first = DynamicImage::ImageRgba8(first);
    let second = DynamicImage::ImageRgba8(second);
    let append_start = find_append_start(&first, &second).expect("overlap sidebar");
    assert_eq!(append_start, 40);
    let strip = second.crop_imm(0, append_start, width, height - append_start);
    let stitched = stitch_long_capture(&[(first.clone(), 0), (strip.clone(), 0)]).expect("stitch full width");
    assert_eq!(stitched.dimensions(), (width, 360));
    assert_eq!(stitched.crop_imm(0, 0, width, height).to_rgba8(), first.to_rgba8());
    assert_eq!(stitched.crop_imm(0, height, width, height - append_start).to_rgba8(), strip.to_rgba8());
  }

  #[test]
  fn final_edge_is_retained_once_with_original_pixels() {
    let full = DynamicImage::ImageRgba8(page_image(120, 330));
    let matching = trim_long_matching_edge(full.clone());
    assert_eq!(matching.dimensions(), (120, 330 - LONG_CAPTURE_BOTTOM_EDGE_IGNORE));
    let tail = verified_long_tail(full.clone(), &matching).expect("valid tail").expect("bottom edge");
    assert_eq!(tail.dimensions(), (120, LONG_CAPTURE_BOTTOM_EDGE_IGNORE));
    let final_image = stitch_long_capture(&[(matching, 0), (tail, 0)]).expect("complete bottom");
    assert_eq!(final_image.to_rgba8(), full.to_rgba8());
  }

  #[test]
  fn tail_rejects_changed_or_mismatched_viewport() {
    let full = DynamicImage::ImageRgba8(page_image(120, 330));
    let wrong = DynamicImage::ImageRgba8(page_image(100, 330 - LONG_CAPTURE_BOTTOM_EDGE_IGNORE));
    assert!(verified_long_tail(full.clone(), &wrong).is_err());
    let changed = DynamicImage::ImageRgba8(RgbaImage::from_pixel(120, 330 - LONG_CAPTURE_BOTTOM_EDGE_IGNORE, Rgba([0,0,0,255])));
    assert!(verified_long_tail(full, &changed).is_err());
  }

  #[test]
  fn sampled_difference_detects_identical_frames() {
    let image = DynamicImage::ImageRgba8(page_image(100, 100));
    assert_eq!(sampled_image_difference(&image, &image), Some(0.0));
  }
}
