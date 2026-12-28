use std::ffi::c_void;
use std::ptr;

use windows::core::PCWSTR;
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

struct ParsedUrl {
    https: bool,
    host: String,
    port: u16,
    base_path: String,
}

fn parse_base_url(raw: &str) -> Result<ParsedUrl, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (https, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (false, r)
    } else {
        return Err("Server URL must start with http:// or https://".to_string());
    };

    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], rest[idx..].trim_end_matches('/').to_string()),
        None => (rest, String::new()),
    };

    if authority.is_empty() {
        return Err("Server URL is missing a hostname".to_string());
    }

    let (host, port) = if let Some(bracket_end) = authority.find(']') {
        // IPv6 literal [::1]:3011
        let h = authority[..=bracket_end].to_string();
        let after = &authority[bracket_end + 1..];
        let p = if let Some(port_str) = after.strip_prefix(':') {
            port_str.parse::<u16>().map_err(|_| "Invalid port number".to_string())?
        } else if https {
            443
        } else {
            80
        };
        (h, p)
    } else if let Some((h, port_str)) = authority.rsplit_once(':') {
        let p = port_str.parse::<u16>().map_err(|_| "Invalid port number".to_string())?;
        (h.to_string(), p)
    } else {
        (authority.to_string(), if https { 443 } else { 80 })
    };

    Ok(ParsedUrl {
        https,
        host,
        port,
        base_path,
    })
}

pub struct HttpResult {
    pub status: u32,
    pub body: String,
}

/// Sends an HTTP/HTTPS POST with JSON body using native Windows WinHTTP (TLS 1.3 + system certs).
pub fn post_json(
    server_url: &str,
    path: &str,
    json_body: &str,
    extra_headers: &[(&str, &str)],
    timeout_ms: i32,
) -> Result<HttpResult, String> {
    let parsed = parse_base_url(server_url)?;
    let full_path = format!("{}{}", parsed.base_path, path);

    let agent_w = to_wide("AVAuditAgent/1.0");
    let host_w = to_wide(&parsed.host);
    let verb_w = to_wide("POST");
    let path_w = to_wide(&full_path);

    let mut header_lines = String::from("Content-Type: application/json\r\nAccept: application/json\r\n");
    for (k, v) in extra_headers {
        header_lines.push_str(k);
        header_lines.push_str(": ");
        header_lines.push_str(v);
        header_lines.push_str("\r\n");
    }
    let headers_w = to_wide(&header_lines);
    let body_bytes = json_body.as_bytes();

    unsafe {
        let h_session = WinHttpOpen(
            PCWSTR(agent_w.as_ptr()),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if h_session.is_null() {
            return Err("WinHttpOpen failed".to_string());
        }

        let _ = WinHttpSetTimeouts(h_session, timeout_ms, timeout_ms, timeout_ms, timeout_ms);

        let h_connect = WinHttpConnect(h_session, PCWSTR(host_w.as_ptr()), parsed.port, 0);
        if h_connect.is_null() {
            let _ = WinHttpCloseHandle(h_session);
            return Err(format!("Could not connect to {}:{}", parsed.host, parsed.port));
        }

        let flags = if parsed.https { WINHTTP_FLAG_SECURE } else { windows::Win32::Networking::WinHttp::WINHTTP_OPEN_REQUEST_FLAGS(0) };
        let h_request = WinHttpOpenRequest(
            h_connect,
            PCWSTR(verb_w.as_ptr()),
            PCWSTR(path_w.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            ptr::null(),
            flags,
        );
        if h_request.is_null() {
            let _ = WinHttpCloseHandle(h_connect);
            let _ = WinHttpCloseHandle(h_session);
            return Err("WinHttpOpenRequest failed".to_string());
        }

        let send_ok = WinHttpSendRequest(
            h_request,
            Some(&headers_w[..headers_w.len() - 1]),
            Some(body_bytes.as_ptr() as *const c_void),
            body_bytes.len() as u32,
            body_bytes.len() as u32,
            0,
        );
        if send_ok.is_err() {
            let err = send_ok.unwrap_err();
            let _ = WinHttpCloseHandle(h_request);
            let _ = WinHttpCloseHandle(h_connect);
            let _ = WinHttpCloseHandle(h_session);
            return Err(format!("HTTP request failed: {}", err));
        }

        if let Err(e) = WinHttpReceiveResponse(h_request, ptr::null_mut()) {
            let _ = WinHttpCloseHandle(h_request);
            let _ = WinHttpCloseHandle(h_connect);
            let _ = WinHttpCloseHandle(h_session);
            return Err(format!("No response from server: {}", e));
        }

        let mut status_code: u32 = 0;
        let mut status_len: u32 = std::mem::size_of::<u32>() as u32;
        let _ = WinHttpQueryHeaders(
            h_request,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status_code as *mut u32 as *mut c_void),
            &mut status_len,
            ptr::null_mut(),
        );

        let mut out: Vec<u8> = Vec::new();
        loop {
            let mut avail: u32 = 0;
            if WinHttpQueryDataAvailable(h_request, &mut avail).is_err() || avail == 0 {
                break;
            }
            let mut buf = vec![0u8; avail as usize];
            let mut read: u32 = 0;
            if WinHttpReadData(
                h_request,
                buf.as_mut_ptr() as *mut c_void,
                avail,
                &mut read,
            )
            .is_err()
                || read == 0
            {
                break;
            }
            out.extend_from_slice(&buf[..read as usize]);
            if out.len() > 2 * 1024 * 1024 {
                break;
            }
        }

        let _ = WinHttpCloseHandle(h_request);
        let _ = WinHttpCloseHandle(h_connect);
        let _ = WinHttpCloseHandle(h_session);

        Ok(HttpResult {
            status: status_code,
            body: String::from_utf8_lossy(&out).into_owned(),
        })
    }
}
