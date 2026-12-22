// Keep only a small, process-local identity of the app/window that was active
// before the capture editor opened. No extra permissions or global hooks.
#[cfg(target_os = "macos")]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Target(i32);

#[cfg(target_os = "macos")]
pub fn foreground_target() -> Option<Target> {
    use cocoa::base::id;
    use objc::{class, msg_send, sel, sel_impl};

    unsafe {
        let workspace: id = msg_send![class!(NSWorkspace), sharedWorkspace];
        if workspace.is_null() {
            return None;
        }
        let app: id = msg_send![workspace, frontmostApplication];
        if app.is_null() {
            return None;
        }
        let pid: i32 = msg_send![app, processIdentifier];
        if pid <= 0 || pid as u32 == std::process::id() {
            return None;
        }
        Some(Target(pid))
    }
}

#[cfg(target_os = "macos")]
pub fn restore(target: Target) {
    use cocoa::base::{id, BOOL};
    use objc::{class, msg_send, sel, sel_impl};

    // Look up the running app again; it may have quit during annotation.
    // Do not activate all of its windows. Request only a normal activation.
    unsafe {
        let app: id = msg_send![class!(NSRunningApplication), runningApplicationWithProcessIdentifier: target.0];
        if !app.is_null() {
            // NSApplicationActivateIgnoringOtherApps (best-effort on newer macOS).
            let _: BOOL = msg_send![app, activateWithOptions: 2usize];
        }
    }
}

#[cfg(target_os = "windows")]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Target {
    hwnd: usize,
    pid: u32,
}

#[cfg(target_os = "windows")]
pub fn foreground_target() -> Option<Target> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut pid = 0;
        if GetWindowThreadProcessId(hwnd, &mut pid) == 0 || pid == 0 || pid == std::process::id() {
            return None;
        }
        Some(Target { hwnd: hwnd as usize, pid })
    }
}

#[cfg(target_os = "windows")]
pub fn restore(target: Target) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowThreadProcessId, IsWindow, IsWindowVisible, SetForegroundWindow,
    };

    unsafe {
        let hwnd = target.hwnd as HWND;
        if IsWindow(hwnd) == 0 || IsWindowVisible(hwnd) == 0 {
            return;
        }
        let mut pid = 0;
        if GetWindowThreadProcessId(hwnd, &mut pid) != 0 && pid == target.pid {
            // Best-effort; Windows controls foreground activation policy.
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Target;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn foreground_target() -> Option<Target> { None }

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn restore(_target: Target) {}
