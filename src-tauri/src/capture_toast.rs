use serde::{Deserialize, Serialize};
use std::{sync::Mutex, thread, time::{Duration, Instant}};
use tauri::{AppHandle, Manager, Window};
#[cfg(not(target_os = "macos"))]
use tauri::PhysicalPosition;

const LABEL: &str = "capture-toast";
const UPDATE: &str = "capture-toast-update";
const EXPIRE: &str = "capture-toast-expire";
const EXIT_GRACE_MS: u64 = 320;
const HIDE_SETTLE_MS: u64 = 180;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastMessage {
    title: String,
    body: String,
    file_path: Option<String>,
    folder_path: Option<String>,
    theme: String,
    position: String,
    duration: u64,
    sound: bool,
    error: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingToast {
    token: u64,
    message: ToastMessage,
}

#[derive(Default)]
struct Inner {
    sequence: u64,
    pending: Option<PendingToast>,
    presented: bool,
    capturing: bool,
    last_hidden_at: Option<Instant>,
}

#[derive(Default)]
pub struct ToastState(Mutex<Inner>);

fn lock(store: &ToastState) -> Result<std::sync::MutexGuard<'_, Inner>, String> {
    store.0.lock().map_err(|_| "Capture notification unavailable".into())
}

// Invalidate pending UI events before hiding. Even an old webview event cannot
// re-show a notification during a capture because its token is no longer valid.
pub fn clear(app: &AppHandle, token: Option<u64>) -> Result<bool, String> {
    let store = app.state::<ToastState>();
    let mut state = lock(&store)?;
    if let Some(token) = token {
        if state.pending.as_ref().map(|p| p.token) != Some(token) {
            return Ok(false);
        }
    }
    let window = app.get_window(LABEL);
    let visible = match &window {
        Some(window) => toast_is_visible(window)?,
        None => false,
    };
    let had_toast = visible || state.pending.is_some();
    let was_presented = state.presented;
    state.pending = None;
    state.presented = false;
    if had_toast {
        if let Some(window) = window {
            hide_without_focus(&window)?;
            if toast_is_visible(&window)? {
                return Err("Could not hide capture notification; screenshot cancelled.".into());
            }
            // Pending notifications which have never been shown need no
            // compositor delay. Track a real hide even if it occurred just
            // before the next screenshot (normal expiry/manual dismiss).
            if visible || was_presented {
                state.last_hidden_at = Some(Instant::now());
            }
        }
    }
    Ok(had_toast)
}

// Capture preparation is handled once in Rust, rather than via multiple
// frontend IPC calls. Keep the original 180ms safety interval after a real
// hide, but allow other preparation (dashboard hide, deliberate delays) to
// consume that interval in parallel.
pub struct CaptureGuard {
    app: AppHandle,
    settle_until: Option<Instant>,
}
impl CaptureGuard {
    pub fn wait_until_hidden(&self) {
        if let Some(deadline) = self.settle_until {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if !remaining.is_zero() {
                thread::sleep(remaining);
            }
        }
    }
}
impl Drop for CaptureGuard {
    fn drop(&mut self) {
        let store = self.app.state::<ToastState>();
        if let Ok(mut state) = store.0.lock() {
            state.capturing = false;
        };
    }
}

pub fn before_capture(window: &Window) -> Result<CaptureGuard, String> {
    let app = window.app_handle();
    {
        let store = app.state::<ToastState>();
        let mut state = lock(&store)?;
        if state.capturing { return Err("Capture already in progress".into()); }
        state.capturing = true;
    }
    let mut guard = CaptureGuard { app, settle_until: None };
    clear(&guard.app, None)?;
    guard.settle_until = {
        let store = guard.app.state::<ToastState>();
        let state = lock(&store)?;
        state.last_hidden_at.map(|t| t + Duration::from_millis(HIDE_SETTLE_MS))
    };
    Ok(guard)
}

// Direct native hide/visibility verification avoids a fixed 650ms dashboard
// delay for ordinary captures. The caller still allows compositor settling.
// Do not capture if the dashboard could not be hidden.
pub fn hide_dashboard_for_capture(window: &Window) -> Result<bool, String> {
    if !toast_is_visible(window)? { return Ok(false); }
    hide_without_focus(window)?;
    if toast_is_visible(window)? {
        return Err("Dashboard belum tersembunyi; screenshot dibatalkan.".into());
    }
    Ok(true)
}

#[tauri::command]
pub fn dismiss_capture_toast(app: AppHandle, token: Option<u64>) -> Result<bool, String> {
    clear(&app, token)
}

#[tauri::command]
pub fn queue_capture_toast(app: AppHandle, message: ToastMessage) -> Result<(), String> {
    let window = app.get_window(LABEL).ok_or("Capture notification unavailable")?;
    clear(&app, None)?;
    let store = app.state::<ToastState>();
    let mut state = lock(&store)?;
    if state.capturing { return Ok(()); }
    state.sequence = state.sequence.wrapping_add(1);
    let token = state.sequence;
    state.pending = Some(PendingToast { token, message });
    drop(state);
    window.emit(UPDATE, ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_capture_toast(app: AppHandle) -> Result<Option<PendingToast>, String> {
    let store = app.state::<ToastState>();
    let state = lock(&store)?;
    Ok(state.pending.clone())
}

// AppKit uses logical points and a bottom-left screen coordinate system.
// Keep the native frame just inside the current visible work area. The 4pt
// horizontal / 6pt vertical transparent CSS padding adds a little breathing room.
#[cfg(any(target_os = "macos", test))]
fn mac_toast_top_left(
    area: (f64, f64, f64, f64),
    window_size: (f64, f64),
    requested: &str,
) -> (f64, f64) {
    let (left, bottom, width, height) = area;
    let (win_width, win_height) = window_size;
    let right = left + width;
    let top = bottom + height;
    // Measured at the visible pill (including CSS transparent padding):
    // 16pt left/right, 8pt below menu bar, 16pt above bottom work-area edge.
    let margin_x = 12.0;
    let margin_top = 2.0;
    let margin_bottom = 10.0;
    let position = match requested {
        "top-left" | "top-right" | "bottom-left" | "bottom-right" => requested,
        _ => "top-right",
    };
    let x = if position.ends_with("left") {
        left + margin_x
    } else {
        right - win_width - margin_x
    };
    let y = if position.starts_with("top") {
        top - margin_top
    } else {
        bottom + win_height + margin_bottom
    };
    (x.max(left), y.min(top))
}

#[cfg(target_os = "macos")]
fn position_window(window: &Window, requested: &str) -> Result<(), String> {
    use cocoa::base::id;
    use cocoa::foundation::{NSPoint, NSRect};
    use objc::{class, msg_send, sel, sel_impl};

    // Re-read the primary display on every presentation. NSScreen.mainScreen
    // is the focused-window screen, which can change with the foreground app.
    // The first NSScreen is the primary display, matching the previous behavior.
    let ns_window = window.ns_window().map_err(|e| e.to_string())? as id;
    unsafe {
        let screens: id = msg_send![class!(NSScreen), screens];
        if screens.is_null() {
            return Err("Display unavailable".into());
        }
        let count: usize = msg_send![screens, count];
        if count == 0 {
            return Err("Display unavailable".into());
        }
        let screen: id = msg_send![screens, objectAtIndex: 0usize];
        if screen.is_null() {
            return Err("Display unavailable".into());
        }
        // Unlike a hard-coded reservation, visibleFrame follows menu bar,
        // Dock position, Dock auto-hide, and the current safe display area.
        let visible: NSRect = msg_send![screen, visibleFrame];
        let frame: NSRect = msg_send![ns_window, frame];
        if visible.size.width <= 0.0 || visible.size.height <= 0.0
            || frame.size.width <= 0.0 || frame.size.height <= 0.0 {
            return Err("Display work area unavailable".into());
        }
        let (x, y) = mac_toast_top_left(
            (visible.origin.x, visible.origin.y, visible.size.width, visible.size.height),
            (frame.size.width, frame.size.height),
            requested,
        );
        // The native API uses the same coordinate space as visibleFrame,
        // so Retina scaling and Y-axis conversion are not necessary.
        let _: () = msg_send![ns_window, setFrameTopLeftPoint: NSPoint::new(x, y)];
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn position_window(window: &Window, requested: &str) -> Result<(), String> {
    let monitor = window.primary_monitor().map_err(|e| e.to_string())?
        .ok_or("Display unavailable")?;
    let scale = monitor.scale_factor();
    let origin = monitor.position();
    let size = monitor.size();
    let outer = window.outer_size().map_err(|e| e.to_string())?;
    // Preserve the previous visible-pill placement on Windows despite a
    // smaller transparent frame: 16+12 = 24+4, 16+13 = 23+6.
    let margin_x = (24.0 * scale).round() as i32;
    let margin_y = (23.0 * scale).round() as i32;
    let mut left = origin.x;
    let mut top = origin.y;
    let mut right = origin.x + size.width as i32;
    let mut bottom = origin.y + size.height as i32 - (52.0 * scale) as i32;
    #[cfg(target_os = "windows")]
    if let Some((l, t, r, b)) = super::desktop_work_area_bounds() {
        left = l; top = t; right = r; bottom = b;
    }
    let position = match requested {
        "top-left" | "top-right" | "bottom-left" | "bottom-right" => requested,
        _ => "bottom-right",
    };
    let x = if position.ends_with("left") { left + margin_x } else { right - outer.width as i32 - margin_x };
    let y = if position.starts_with("top") { top + margin_y } else { bottom - outer.height as i32 - margin_y };
    window.set_position(PhysicalPosition::new(x.max(left), y.max(top))).map_err(|e| e.to_string())
}

#[cfg(test)]
mod placement_tests {
    use super::mac_toast_top_left;

    #[test]
    fn top_corners_follow_visible_menu_bar() {
        let visible = (0.0, 0.0, 1440.0, 875.0);
        let size = (328.0, 74.0);
        assert_eq!(mac_toast_top_left(visible, size, "top-right"), (1100.0, 873.0));
        assert_eq!(mac_toast_top_left(visible, size, "top-left"), (12.0, 873.0));
        assert_eq!(mac_toast_top_left(visible, size, "auto"), (1100.0, 873.0));
    }

    #[test]
    fn bottom_moves_when_dock_hides() {
        let size = (328.0, 74.0);
        let hidden = (0.0, 4.0, 1440.0, 871.0);
        let shown = (0.0, 70.0, 1440.0, 805.0);
        assert_eq!(mac_toast_top_left(hidden, size, "bottom-right"), (1100.0, 88.0));
        assert_eq!(mac_toast_top_left(shown, size, "bottom-right"), (1100.0, 154.0));
    }

    #[test]
    fn left_dock_and_nonzero_origin_are_respected() {
        let visible = (80.0, -100.0, 1360.0, 875.0);
        let size = (328.0, 74.0);
        assert_eq!(mac_toast_top_left(visible, size, "bottom-left"), (92.0, -16.0));
        assert_eq!(mac_toast_top_left(visible, size, "top-left"), (92.0, 773.0));
    }
}

// Use the same native visibility path for show and hide. This avoids relying on
// cached runtime visibility flags after ordering a native window without focus.
#[cfg(target_os = "windows")]
fn toast_is_visible(window: &Window) -> Result<bool, String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    Ok(unsafe { IsWindowVisible(hwnd) != 0 })
}

#[cfg(target_os = "windows")]
fn hide_without_focus(window: &Window) -> Result<(), String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    unsafe { ShowWindow(hwnd, SW_HIDE); }
    Ok(())
}

#[cfg(target_os = "macos")]
mod appkit {
    use std::ffi::{c_char, c_void};
    #[link(name = "objc")]
    extern "C" {
        pub fn sel_registerName(name: *const c_char) -> *const c_void;
        pub fn objc_msgSend();
    }
    pub unsafe fn visible(window: *mut c_void) -> bool {
        let send: unsafe extern "C" fn(*mut c_void, *const c_void) -> i8 =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        send(window, sel_registerName(b"isVisible\0".as_ptr().cast())) != 0
    }
    pub unsafe fn hide(window: *mut c_void) {
        let send: unsafe extern "C" fn(*mut c_void, *const c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        send(window, sel_registerName(b"orderOut:\0".as_ptr().cast()), std::ptr::null_mut());
    }
    pub unsafe fn show(window: *mut c_void) {
        // AppKit can draw a separate native shadow around the transparent
        // window. Disable it before every show, only for the capture toast.
        let set_has_shadow: unsafe extern "C" fn(*mut c_void, *const c_void, i8) =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        set_has_shadow(window, sel_registerName(b"setHasShadow:\0".as_ptr().cast()), 0);
        let send: unsafe extern "C" fn(*mut c_void, *const c_void) =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        send(window, sel_registerName(b"orderFrontRegardless\0".as_ptr().cast()));
    }
}

#[cfg(target_os = "macos")]
fn toast_is_visible(window: &Window) -> Result<bool, String> {
    let ns_window = window.ns_window().map_err(|e| e.to_string())?;
    Ok(unsafe { appkit::visible(ns_window) })
}

#[cfg(target_os = "macos")]
fn hide_without_focus(window: &Window) -> Result<(), String> {
    let ns_window = window.ns_window().map_err(|e| e.to_string())?;
    unsafe { appkit::hide(ns_window); }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn toast_is_visible(window: &Window) -> Result<bool, String> {
    window.is_visible().map_err(|e| e.to_string())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn hide_without_focus(window: &Window) -> Result<(), String> {
    window.hide().map_err(|e| e.to_string())
}

// On Windows show without activation (rather than changing the foreground target).
#[cfg(target_os = "windows")]
fn show_without_focus(window: &Window) -> Result<(), String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, ShowWindow, GWL_EXSTYLE,
        WS_EX_NOACTIVATE, SW_SHOWNOACTIVATE,
    };
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE as isize);
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    Ok(())
}

// AppKit orderFrontRegardless orders an NSWindow without making it key.
#[cfg(target_os = "macos")]
fn show_without_focus(window: &Window) -> Result<(), String> {
    let ns_window = window.ns_window().map_err(|e| e.to_string())?;
    unsafe { appkit::show(ns_window); }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn show_without_focus(window: &Window) -> Result<(), String> {
    window.show().map_err(|e| e.to_string())
}

// Only ordinary expiry animates. The existing capture barrier and replacements
// still call clear() directly; the native window never lingers for a fade-out.
fn request_expiry(app: &AppHandle, token: u64) {
    let state_store = app.state::<ToastState>();
    let active = match lock(&state_store) {
        Ok(state) => !state.capturing && state.presented
            && state.pending.as_ref().map(|p| p.token) == Some(token),
        Err(_) => false,
    };
    if active {
        if let Some(window) = app.get_window(LABEL) {
            let _ = window.emit(EXPIRE, token);
        }
    }
}

#[tauri::command]
pub fn present_capture_toast(app: AppHandle, token: u64) -> Result<bool, String> {
    let window = app.get_window(LABEL).ok_or("Capture notification unavailable")?;
    let store = app.state::<ToastState>();
    let mut state = lock(&store)?;
    if state.capturing { return Ok(false); }
    let pending = match state.pending.as_ref() {
        Some(p) if p.token == token && !state.presented => p.clone(),
        _ => return Ok(false),
    };
    position_window(&window, &pending.message.position)?;
    // Exclusion is best-effort: the hide-before-capture barrier remains mandatory.
    let _ = window.set_content_protected(true);
    show_without_focus(&window)?;
    state.presented = true;
    drop(state);
    let duration = match pending.message.duration { 2 | 3 | 5 => pending.message.duration, _ => 3 };
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(duration));
        let expiry_app = app.clone();
        let _ = app.run_on_main_thread(move || request_expiry(&expiry_app, token));
        // If the webview is suspended or its event fails, do not leave the
        // native notification floating indefinitely. clear() checks the token.
        thread::sleep(Duration::from_millis(EXIT_GRACE_MS));
        let fallback_app = app.clone();
        let _ = app.run_on_main_thread(move || { let _ = clear(&fallback_app, Some(token)); });
    });
    Ok(true)
}
