// A borderless overlay, not a macOS native fullscreen Space. The dashboard
// retains its original size and is never brought forward to edit a capture.
use tauri::{PhysicalPosition, PhysicalSize, Window};

pub fn present(window: &Window) -> Result<(), String> {
    let monitor = window.primary_monitor().map_err(|e| e.to_string())?
        .ok_or("Layar utama tidak tersedia.")?;
    let size = monitor.size();
    let position = monitor.position();
    window.set_size(PhysicalSize::new(size.width, size.height)).map_err(|e| e.to_string())?;
    window.set_position(PhysicalPosition::new(position.x, position.y)).map_err(|e| e.to_string())?;
    window.set_always_on_top(true).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    prepare_mac_window(window)?;
    window.show().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    focus_mac_window(window)?;
    #[cfg(not(target_os = "macos"))]
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn prepare_mac_window(window: &Window) -> Result<(), String> {
    use cocoa::base::{id, YES, NO};
    use cocoa::foundation::NSRect;
    use objc::{class, msg_send, sel, sel_impl};

    let ns_window = window.ns_window().map_err(|e| e.to_string())? as id;
    unsafe {
        let screens: id = msg_send![class!(NSScreen), screens];
        let count: usize = msg_send![screens, count];
        if count == 0 { return Err("Layar utama tidak tersedia.".into()); }
        let screen: id = msg_send![screens, objectAtIndex: 0usize];
        let frame: NSRect = msg_send![screen, frame];
        // CanJoinAllSpaces | FullScreenAuxiliary. Do not create a new Space.
        let _: () = msg_send![ns_window, setCollectionBehavior: 257usize];
        let _: () = msg_send![ns_window, setHasShadow: NO];
        let _: () = msg_send![ns_window, setHidesOnDeactivate: NO];
        // Above normal application windows and the menu bar. Frame uses
        // AppKit points rather than screenshot pixels (including Retina).
        let _: () = msg_send![ns_window, setLevel: 25isize];
        let _: () = msg_send![ns_window, setFrame: frame display: YES];
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn focus_mac_window(window: &Window) -> Result<(), String> {
    use cocoa::base::{id, nil, YES};
    use objc::{class, msg_send, sel, sel_impl};
    let ns_window = window.ns_window().map_err(|e| e.to_string())? as id;
    unsafe {
        let app: id = msg_send![class!(NSApplication), sharedApplication];
        let _: () = msg_send![app, activateIgnoringOtherApps: YES];
        let _: () = msg_send![ns_window, makeKeyAndOrderFront: nil];
    }
    Ok(())
}
