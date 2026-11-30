//! A `wasi:http` error code as jco's host writes it: the case's WIT name, and
//! the message for a case that carries one, such as
//! `internal-error: unknown http method 'PURGE'`. A route that answers with an
//! error code then fails with the same `ROUTE_ERROR` message on both runtimes.
//! See ADR 0049.

use wasmtime_wasi_http::p2::bindings::http::types::ErrorCode;

pub fn describe(code: &ErrorCode) -> String {
    let message = match code {
        ErrorCode::InternalError(message)
        | ErrorCode::HttpResponseTransferCoding(message)
        | ErrorCode::HttpResponseContentCoding(message) => message.as_deref(),
        _ => None,
    };
    let name = name(code);
    match message {
        Some(message) => format!("{name}: {message}"),
        None => name.to_string(),
    }
}

/// The case's name in `wasi:http/types`. The match has no catch-all, so a new
/// case fails to compile until it's named here.
fn name(code: &ErrorCode) -> &'static str {
    match code {
        ErrorCode::DnsTimeout => "DNS-timeout",
        ErrorCode::DnsError(_) => "DNS-error",
        ErrorCode::DestinationNotFound => "destination-not-found",
        ErrorCode::DestinationUnavailable => "destination-unavailable",
        ErrorCode::DestinationIpProhibited => "destination-IP-prohibited",
        ErrorCode::DestinationIpUnroutable => "destination-IP-unroutable",
        ErrorCode::ConnectionRefused => "connection-refused",
        ErrorCode::ConnectionTerminated => "connection-terminated",
        ErrorCode::ConnectionTimeout => "connection-timeout",
        ErrorCode::ConnectionReadTimeout => "connection-read-timeout",
        ErrorCode::ConnectionWriteTimeout => "connection-write-timeout",
        ErrorCode::ConnectionLimitReached => "connection-limit-reached",
        ErrorCode::TlsProtocolError => "TLS-protocol-error",
        ErrorCode::TlsCertificateError => "TLS-certificate-error",
        ErrorCode::TlsAlertReceived(_) => "TLS-alert-received",
        ErrorCode::HttpRequestDenied => "HTTP-request-denied",
        ErrorCode::HttpRequestLengthRequired => "HTTP-request-length-required",
        ErrorCode::HttpRequestBodySize(_) => "HTTP-request-body-size",
        ErrorCode::HttpRequestMethodInvalid => "HTTP-request-method-invalid",
        ErrorCode::HttpRequestUriInvalid => "HTTP-request-URI-invalid",
        ErrorCode::HttpRequestUriTooLong => "HTTP-request-URI-too-long",
        ErrorCode::HttpRequestHeaderSectionSize(_) => "HTTP-request-header-section-size",
        ErrorCode::HttpRequestHeaderSize(_) => "HTTP-request-header-size",
        ErrorCode::HttpRequestTrailerSectionSize(_) => "HTTP-request-trailer-section-size",
        ErrorCode::HttpRequestTrailerSize(_) => "HTTP-request-trailer-size",
        ErrorCode::HttpResponseIncomplete => "HTTP-response-incomplete",
        ErrorCode::HttpResponseHeaderSectionSize(_) => "HTTP-response-header-section-size",
        ErrorCode::HttpResponseHeaderSize(_) => "HTTP-response-header-size",
        ErrorCode::HttpResponseBodySize(_) => "HTTP-response-body-size",
        ErrorCode::HttpResponseTrailerSectionSize(_) => "HTTP-response-trailer-section-size",
        ErrorCode::HttpResponseTrailerSize(_) => "HTTP-response-trailer-size",
        ErrorCode::HttpResponseTransferCoding(_) => "HTTP-response-transfer-coding",
        ErrorCode::HttpResponseContentCoding(_) => "HTTP-response-content-coding",
        ErrorCode::HttpResponseTimeout => "HTTP-response-timeout",
        ErrorCode::HttpUpgradeFailed => "HTTP-upgrade-failed",
        ErrorCode::HttpProtocolError => "HTTP-protocol-error",
        ErrorCode::LoopDetected => "loop-detected",
        ErrorCode::ConfigurationError => "configuration-error",
        ErrorCode::InternalError(_) => "internal-error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_cases_as_jco_does() {
        assert_eq!(
            describe(&ErrorCode::InternalError(Some("it broke".into()))),
            "internal-error: it broke"
        );
        assert_eq!(describe(&ErrorCode::InternalError(None)), "internal-error");
        assert_eq!(
            describe(&ErrorCode::HttpRequestDenied),
            "HTTP-request-denied"
        );
        assert_eq!(describe(&ErrorCode::DnsTimeout), "DNS-timeout");
        assert_eq!(
            describe(&ErrorCode::HttpRequestBodySize(Some(10))),
            "HTTP-request-body-size"
        );
        assert_eq!(
            describe(&ErrorCode::HttpResponseContentCoding(Some("br".into()))),
            "HTTP-response-content-coding: br"
        );
    }
}
