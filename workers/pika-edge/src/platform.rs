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
pub(crate) async fn read_request_bounded(
    req: &mut worker::Request,
    max_bytes: usize,
) -> std::result::Result<Vec<u8>, u16> {
    use futures_util::StreamExt;
    let Ok(mut stream) = req.stream() else {
        return Ok(Vec::new());
    };
    let mut buf = Vec::new();
    while let Some(chunk_res) = stream.next().await {
        let Ok(chunk) = chunk_res else {
            return Err(400);
        };
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(413);
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

#[cfg(target_arch = "wasm32")]
pub(crate) async fn read_response_bounded(
    resp: &mut worker::Response,
    max_bytes: usize,
) -> worker::Result<Vec<u8>> {
    use futures_util::StreamExt;
    let mut stream = resp.stream()?;
    let mut buf = Vec::new();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res?;
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(worker::Error::RustError("response exceeded byte cap".into()));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn streamed_response(
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
) -> worker::Result<worker::Response> {
    let mut resp = if crate::is_null_body_response(status, body.len()) {
        worker::Response::empty()?.with_status(status)
    } else {
        let stream =
            futures_util::stream::once(async move { Ok::<Vec<u8>, worker::Error>(body) });
        worker::Response::from_stream(stream)?.with_status(status)
    };
    {
        let h = resp.headers_mut();
        for (k, v) in headers {
            if k.eq_ignore_ascii_case("set-cookie") {
                let _ = h.append(&k, &v);
            } else {
                let _ = h.set(&k, &v);
            }
        }
    }
    Ok(resp)
}
