pub use pika_backend::platform::*;

#[cfg(target_arch = "wasm32")]
#[derive(Clone, Copy, Debug, Default)]
pub struct WasmClock;

#[cfg(target_arch = "wasm32")]
impl pika_core::traits::Clock for WasmClock {
    fn now_ms(&self) -> i64 {
        js_sys::Date::now() as i64
    }
}

#[cfg(target_arch = "wasm32")]
pub type PlatformClock = WasmClock;
#[cfg(not(target_arch = "wasm32"))]
pub type PlatformClock = pika_backend::platform::SystemClock;
