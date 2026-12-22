// Native scroll input. Positive amounts move down; negative amounts move up.
// Wheel events target the current pointer; keyboard arrows are a fallback.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScrollMode { Wheel, Keyboard }

pub fn initial_amount(mode: ScrollMode, viewport_height: u32) -> i32 {
    match mode {
        ScrollMode::Keyboard => 6,
        ScrollMode::Wheel => {
            if cfg!(target_os = "macos") { (viewport_height / 4).clamp(60, 320) as i32 }
            else { 3 }
        }
    }
}

pub fn clamp_amount(mode: ScrollMode, amount: i32) -> i32 {
    let max = match mode {
        ScrollMode::Keyboard => 16,
        ScrollMode::Wheel if cfg!(target_os = "macos") => 900,
        ScrollMode::Wheel => 12,
    };
    amount.clamp(1, max)
}

pub fn adjusted_amount(mode: ScrollMode, amount: i32, shift: u32, viewport_height: u32) -> i32 {
    if shift == 0 { return clamp_amount(mode, amount); }
    // Aim for 55% movement with ample overlap, even with sticky headers.
    let target = (viewport_height as f64 * 0.55).max(1.0);
    let factor = (target / shift as f64).clamp(0.5, 2.0);
    clamp_amount(mode, (amount as f64 * factor).round() as i32)
}

#[cfg(target_os = "windows")]
mod platform {
    use super::ScrollMode;
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_KEYBOARD, INPUT_MOUSE, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
        MOUSEEVENTF_WHEEL, VK_CONTROL, VK_HOME, VK_UP, VK_DOWN,
    };

    unsafe fn key_input(vk: u16, flags: u32) -> INPUT {
        let mut input: INPUT = zeroed();
        input.r#type = INPUT_KEYBOARD;
        input.Anonymous.ki.wVk = vk;
        input.Anonymous.ki.dwFlags = flags;
        input
    }
    fn dispatch(inputs: &[INPUT]) -> Result<(), String> {
        let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
        if sent == inputs.len() as u32 { Ok(()) }
        else { Err("Windows menolak input scroll. Pastikan target bukan aplikasi dengan privilege lebih tinggi.".into()) }
    }
    pub fn document_start() -> Result<(), String> {
        let inputs = unsafe { [
            key_input(VK_CONTROL, 0),
            key_input(VK_HOME, KEYEVENTF_EXTENDEDKEY),
            key_input(VK_HOME, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP),
            key_input(VK_CONTROL, KEYEVENTF_KEYUP),
        ] };
        dispatch(&inputs)
    }
    pub fn step(mode: ScrollMode, amount: i32) -> Result<(), String> {
        if amount == 0 { return Ok(()); }
        if mode == ScrollMode::Wheel {
            let input = unsafe {
                let mut input: INPUT = zeroed();
                input.r#type = INPUT_MOUSE;
                input.Anonymous.mi.mouseData = (-amount * 120) as u32;
                input.Anonymous.mi.dwFlags = MOUSEEVENTF_WHEEL;
                input
            };
            dispatch(&[input])
        } else {
            let vk = if amount > 0 { VK_DOWN } else { VK_UP };
            for _ in 0..amount.unsigned_abs() {
                let inputs = unsafe { [
                    key_input(vk, KEYEVENTF_EXTENDEDKEY),
                    key_input(vk, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP),
                ] };
                dispatch(&inputs)?;
            }
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::ScrollMode;
    use std::{ffi::c_void, ptr};
    type Event = *mut c_void;
    #[repr(C)]
    struct Point { x: f64, y: f64 }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> Event;
        fn CGEventGetLocation(event: Event) -> Point;
        fn CGEventSetLocation(event: Event, location: Point);
        fn CGEventCreateScrollWheelEvent(source: *const c_void, units: u32, wheel_count: u32, wheel1: i32, ...) -> Event;
        fn CGEventCreateKeyboardEvent(source: *const c_void, keycode: u16, key_down: bool) -> Event;
        fn CGEventSetFlags(event: Event, flags: u64);
        fn CGEventPost(tap: u32, event: Event);
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" { fn CFRelease(object: *const c_void); }
    // kCGHIDEventTap = 0, kCGScrollEventUnitPixel = 0.
    fn post_key(keycode: u16, flags: u64) -> Result<(), String> {
        unsafe {
            let down = CGEventCreateKeyboardEvent(ptr::null(), keycode, true);
            let up = CGEventCreateKeyboardEvent(ptr::null(), keycode, false);
            if down.is_null() || up.is_null() {
                if !down.is_null() { CFRelease(down); }
                if !up.is_null() { CFRelease(up); }
                return Err("macOS gagal membuat input keyboard scroll.".into());
            }
            CGEventSetFlags(down, flags);
            CGEventSetFlags(up, flags);
            CGEventPost(0, down);
            CGEventPost(0, up);
            CFRelease(down);
            CFRelease(up);
        }
        Ok(())
    }
    pub fn document_start() -> Result<(), String> {
        post_key(126, 1 << 20) // Command + Up, best-effort jump to document top.
    }
    pub fn step(mode: ScrollMode, amount: i32) -> Result<(), String> {
        if amount == 0 { return Ok(()); }
        if mode == ScrollMode::Keyboard {
            let keycode = if amount > 0 { 125 } else { 126 };
            for _ in 0..amount.unsigned_abs() { post_key(keycode, 0)?; }
            return Ok(());
        }
        unsafe {
            // Sample the current cursor without moving it. The event is sent
            // at this location, including nested browser scroll containers.
            let cursor = CGEventCreate(ptr::null());
            if cursor.is_null() { return Err("macOS gagal membaca posisi cursor.".into()); }
            let location = CGEventGetLocation(cursor);
            CFRelease(cursor);
            let event = CGEventCreateScrollWheelEvent(ptr::null(), 0, 1, -amount);
            if event.is_null() { return Err("macOS gagal membuat input scroll. Periksa Accessibility MyTBC.".into()); }
            CGEventSetLocation(event, location);
            CGEventSetFlags(event, 0);
            CGEventPost(0, event);
            CFRelease(event);
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod platform {
    use super::ScrollMode;
    pub fn document_start() -> Result<(), String> { Err("Long screenshot hanya didukung di Windows dan macOS.".into()) }
    pub fn step(_mode: ScrollMode, _amount: i32) -> Result<(), String> { document_start() }
}
pub use platform::{document_start, step};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn adapts_scroll_to_observed_displacement() {
        assert!(adjusted_amount(ScrollMode::Keyboard, 6, 100, 1000) > 6);
        assert!(adjusted_amount(ScrollMode::Keyboard, 6, 900, 1000) < 6);
        assert_eq!(clamp_amount(ScrollMode::Keyboard, 100), 16);
        assert_eq!(clamp_amount(ScrollMode::Wheel, 0), 1);
    }
}
