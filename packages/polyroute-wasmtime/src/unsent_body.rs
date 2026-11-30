//! Response bodies that HTTP doesn't send, whose `content-length` the guest
//! still declares.
//!
//! A response to `HEAD` has no body, and neither does a `304`, but either may
//! carry the `content-length` the body would have had: Go's `http.ServeContent`
//! answers `HEAD` that way. wasmtime-wasi-http holds every response body to its
//! `content-length`, so such a route's body failed to finish. This replaces
//! `outgoing-response.body` with one that makes those bodies without the length
//! check and leaves the header as the guest set it. jco's host skips the same
//! check, and so does the native Python transfer. See ADR 0042.

use http::header::CONTENT_LENGTH;
use http::{HeaderMap, StatusCode};
use wasmtime::StoreContextMut;
use wasmtime::component::{Linker, Resource};
use wasmtime_wasi_http::p2::bindings::http::types::HostOutgoingResponse as _;
use wasmtime_wasi_http::p2::body::HostOutgoingBody;
use wasmtime_wasi_http::p2::types::HostOutgoingResponse;
use wasmtime_wasi_http::{FieldMap, WasiHttpCtxView, WasiHttpView};

use crate::Host;

/// The `wasi:http/types` instance wasmtime-wasi-http defines, which serves
/// every 0.2 version a component imports.
const TYPES: &str = "wasi:http/types@0.2.12";

pub fn add_to_linker(linker: &mut Linker<Host>) -> wasmtime::Result<()> {
    linker.allow_shadowing(true);
    let result = linker.instance(TYPES).and_then(|mut types| {
        types.func_wrap(
            "[method]outgoing-response.body",
            |mut store: StoreContextMut<'_, Host>,
             (response,): (Resource<HostOutgoingResponse>,)| {
                let head = store.data().head;
                Ok((body(&mut store.data_mut().http(), head, response)?,))
            },
        )
    });
    linker.allow_shadowing(false);
    result
}

/// `outgoing-response.body`, without the length check when HTTP sends no body.
pub fn body(
    http: &mut WasiHttpCtxView<'_>,
    head: bool,
    response: Resource<HostOutgoingResponse>,
) -> wasmtime::Result<Result<Resource<HostOutgoingBody>, ()>> {
    let rep = response.rep();
    let outgoing = http.table.get_mut(&response)?;
    let unsent = head || outgoing.status == StatusCode::NOT_MODIFIED;
    // Without a valid length there's nothing to leave out, and the usual body
    // refuses an invalid one.
    if !unsent || !valid_length(&outgoing.headers) {
        return http.body(response);
    }
    // wasmtime-wasi-http reads the length from the headers when it makes the
    // body, so it gets them without it, and the response keeps it.
    let mut headers = HeaderMap::clone(&outgoing.headers);
    headers.remove(CONTENT_LENGTH);
    let declared = std::mem::replace(
        &mut outgoing.headers,
        FieldMap::new_immutable(&mut *http.hooks, headers),
    );
    let body = http.body(response);
    http.table
        .get_mut(&Resource::<HostOutgoingResponse>::new_borrow(rep))?
        .headers = declared;
    body
}

/// Whether `headers` has one `content-length`, of digits only, as
/// wasmtime-wasi-http requires.
fn valid_length(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all(CONTENT_LENGTH).iter();
    match (values.next(), values.next()) {
        (Some(value), None) => {
            !value.is_empty()
                && value.as_bytes().iter().all(u8::is_ascii_digit)
                && value.to_str().is_ok_and(|text| text.parse::<u64>().is_ok())
        }
        _ => false,
    }
}
