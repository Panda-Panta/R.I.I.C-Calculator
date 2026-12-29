//! One private request/response buffer per WebAssembly instance. Each worker
//! owns its instance, never a handle into another worker's world or report.
use crate::{Progress, simulate_with_progress};
use anyhow::Result;
use std::cell::RefCell;

#[link(wasm_import_module = "riic")]
unsafe extern "C" {
    fn now() -> f64;
    fn progress(elapsed: f64, warmup: f64, total: f64, activity: *const u8, len: usize);
}

pub(crate) fn wall_ms() -> f64 {
    // SAFETY: the import takes no arguments and returns a scalar. The value
    // is used only to regulate diagnostics, never by a simulation clock.
    unsafe { now() }
}

thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

// The host obtains a fresh view of memory after every allocating call.
// Offsets are valid only until the next call that changes the buffer.
#[unsafe(no_mangle)]
pub extern "C" fn riic_input(size: u32) -> *mut u8 {
    BUFFER.with_borrow_mut(|bytes| {
        bytes.resize(size as usize, 0);
        bytes.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn riic_output() -> *const u8 {
    BUFFER.with_borrow(|bytes| bytes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn riic_length() -> u32 {
    BUFFER.with_borrow(|bytes| bytes.len() as u32)
}

fn evaluate(bytes: &mut Vec<u8>, observe: bool) -> Result<()> {
    let request = serde_json::from_slice(bytes)?;
    bytes.clear();
    let report = if observe {
        simulate_with_progress(&request, &mut |p: Progress| {
            let activity = p
                .activity
                .as_ref()
                .map(|v| v.to_string())
                .unwrap_or_default();
            // SAFETY: the host reads the UTF-8 slice synchronously before
            // returning. No input or output buffer is borrowed by the host.
            unsafe {
                progress(
                    p.elapsed_hours,
                    p.warmup_hours,
                    p.total_hours,
                    activity.as_ptr(),
                    activity.len(),
                )
            }
        })?
    } else {
        crate::simulate(&request)?
    };
    report.write_desktop(bytes)
}

fn execute(run: impl FnOnce(&mut Vec<u8>) -> Result<()>) -> i32 {
    BUFFER.with_borrow_mut(|bytes| match run(bytes) {
        Ok(()) => 0,
        Err(e) => {
            *bytes = e.to_string().into_bytes();
            1
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn riic_run(observe: u32) -> i32 {
    execute(|bytes| evaluate(bytes, observe != 0))
}

#[unsafe(no_mangle)]
pub extern "C" fn riic_valuation() -> i32 {
    execute(|bytes| {
        let request = serde_json::from_slice(bytes)?;
        let result = crate::valuation::evaluate(&request)?;
        bytes.clear();
        serde_json::to_writer(bytes, &result)?;
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn riic_release() {
    BUFFER.with_borrow_mut(|bytes| *bytes = Vec::new());
}
