use std::collections::HashMap;
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sheet_core::io::writer::sanitize_filename;

use crate::commands;
use crate::context_menu::percent_decode;
use crate::state::{AppState, LaunchAction};

mod assets {
    include!(concat!(env!("OUT_DIR"), "/embedded_dist.rs"));
}

const MAX_JSON_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB

pub fn start_server(state: Arc<AppState>) -> std::io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    listener.set_nonblocking(false)?;

    thread::spawn(move || {
        for stream in listener.incoming() {
            if state.is_shutdown_requested() {
                break;
            }
            if let Ok(stream) = stream {
                let st = Arc::clone(&state);
                thread::spawn(move || {
                    handle_connection(stream, st);
                });
            }
        }
    });

    Ok(port)
}

fn handle_connection(stream: TcpStream, state: Arc<AppState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }

    let parts: Vec<&str> = request_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let method = parts[0].to_string();
    let raw_target = parts[1].to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let (path, query) = match raw_target.split_once('?') {
        Some((p, q)) => (p.to_string(), parse_query(q)),
        None => (raw_target, HashMap::new()),
    };

    let content_length: u64 = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    // Handle SSE stream before reading body
    if method == "GET" && path == "/api/events" {
        let token = query
            .get("token")
            .cloned()
            .or_else(|| headers.get("x-sheetcraft-token").cloned())
            .unwrap_or_default();
        let mut stream = reader.into_inner();
        if token != state.auth_token {
            write_json_response(&mut stream, 403, "Forbidden", &json!({"error": "无效会话令牌"}));
            return;
        }
        handle_sse(stream, state);
        return;
    }

    // Handle streaming raw file upload (drag-and-drop or browser file input fallback)
    if method == "POST" && path == "/api/upload" {
        let token = headers
            .get("x-sheetcraft-token")
            .cloned()
            .or_else(|| query.get("token").cloned())
            .unwrap_or_default();
        if token != state.auth_token {
            let mut stream = reader.into_inner();
            write_json_response(&mut stream, 403, "Forbidden", &json!({"error": "无效会话令牌"}));
            return;
        }
        if content_length > MAX_UPLOAD_BODY_BYTES {
            let mut stream = reader.into_inner();
            write_json_response(
                &mut stream,
                413,
                "Payload Too Large",
                &json!({"error": "文件体积超过 1GB 限制"}),
            );
            return;
        }
        let raw_name = headers
            .get("x-file-name")
            .map(|s| percent_decode(s))
            .unwrap_or_else(|| "uploaded.xlsx".to_string());
        let saved = stream_upload_to_temp(&mut reader, content_length, &raw_name);
        let mut stream = reader.into_inner();
        match saved {
            Ok((saved_path, display_name)) => {
                write_json_response(
                    &mut stream,
                    200,
                    "OK",
                    &json!({ "path": saved_path, "displayName": display_name }),
                );
            }
            Err(e) => {
                write_json_response(&mut stream, 500, "Internal Server Error", &json!({"error": e}));
            }
        }
        return;
    }

    // Read JSON/text body for remaining endpoints
    let body_bytes = if content_length > 0 && content_length as usize <= MAX_JSON_BODY_BYTES {
        let mut buf = vec![0u8; content_length as usize];
        if reader.read_exact(&mut buf).is_err() {
            return;
        }
        buf
    } else {
        Vec::new()
    };

    let mut stream = reader.into_inner();

    if path.starts_with("/api/") {
        let token = headers
            .get("x-sheetcraft-token")
            .cloned()
            .or_else(|| query.get("token").cloned())
            .unwrap_or_default();
        if token != state.auth_token {
            write_json_response(&mut stream, 403, "Forbidden", &json!({"error": "无效会话令牌"}));
            return;
        }

        if method == "POST" && path == "/api/client-bye" {
            write_json_response(&mut stream, 200, "OK", &json!({"ok": true}));
            return;
        }

        if method == "POST" && path == "/api/shutdown" {
            state.request_shutdown();
            write_json_response(&mut stream, 200, "OK", &json!({"ok": true}));
            return;
        }

        if method == "POST" && path == "/api/launch-action" {
            if let Ok(Some(action)) = serde_json::from_slice::<Option<LaunchAction>>(&body_bytes) {
                state.push_launch_action(action);
            }
            write_json_response(&mut stream, 200, "OK", &json!({"ok": true}));
            return;
        }

        if method == "POST" {
            if let Some(cmd) = path.strip_prefix("/api/invoke/") {
                let body_val: Value = if body_bytes.is_empty() {
                    json!({})
                } else {
                    match serde_json::from_slice(&body_bytes) {
                        Ok(v) => v,
                        Err(e) => {
                            write_json_response(
                                &mut stream,
                                400,
                                "Bad Request",
                                &json!({"error": format!("请求 JSON 无效：{e}")}),
                            );
                            return;
                        }
                    }
                };

                match commands::dispatch(cmd, body_val, &state) {
                    Ok(val) => write_json_response(&mut stream, 200, "OK", &val),
                    Err(err) => {
                        write_json_response(&mut stream, 400, "Bad Request", &json!({"error": err}))
                    }
                }
                return;
            }
        }

        write_json_response(&mut stream, 404, "Not Found", &json!({"error": "接口不存在"}));
        return;
    }

    // Serve static frontend assets (GET / or /assets/...)
    if method == "GET" {
        let lookup = if path == "/" { "/index.html" } else { path.as_str() };
        if let Some((mime, data)) = assets::get_asset(lookup) {
            if lookup == "/index.html" {
                let html = inject_runtime_script(data, &state);
                write_raw_response(&mut stream, 200, "OK", mime, html.as_bytes());
            } else {
                write_raw_response(&mut stream, 200, "OK", mime, data);
            }
            return;
        }
        // SPA fallback to index.html for non-asset routes
        if !path.contains('.') {
            if let Some((mime, data)) = assets::get_asset("/index.html") {
                let html = inject_runtime_script(data, &state);
                write_raw_response(&mut stream, 200, "OK", mime, html.as_bytes());
                return;
            }
        }
    }

    write_raw_response(
        &mut stream,
        404,
        "Not Found",
        "text/plain; charset=utf-8",
        b"Not Found",
    );
}

fn inject_runtime_script(html_bytes: &[u8], state: &AppState) -> String {
    let html = String::from_utf8_lossy(html_bytes);
    let runtime_json = json!({
        "token": state.auth_token,
        "version": env!("CARGO_PKG_VERSION"),
        "os": env::consts::OS,
        "arch": env::consts::ARCH,
    });
    let snippet = format!(
        "<script>window.__SHEETCRAFT_LOCAL_WEB__={runtime_json};</script>"
    );
    if let Some(pos) = html.find("</head>") {
        let mut out = String::with_capacity(html.len() + snippet.len());
        out.push_str(&html[..pos]);
        out.push_str(&snippet);
        out.push_str(&html[pos..]);
        out
    } else {
        format!("{snippet}{html}")
    }
}

fn handle_sse(mut stream: TcpStream, state: Arc<AppState>) {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let header = "HTTP/1.1 200 OK\r\n\
        Content-Type: text/event-stream\r\n\
        Cache-Control: no-cache\r\n\
        Connection: keep-alive\r\n\
        X-Accel-Buffering: no\r\n\r\n\
        : connected\n\n";
    if stream.write_all(header.as_bytes()).is_err() || stream.flush().is_err() {
        return;
    }

    let (tx, rx) = mpsc::channel::<String>();
    state.on_sse_connect(tx);

    loop {
        if state.is_shutdown_requested() {
            break;
        }
        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(msg) => {
                if stream.write_all(msg.as_bytes()).is_err() || stream.flush().is_err() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stream.write_all(b": ping\n\n").is_err() || stream.flush().is_err() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    state.on_sse_disconnect();
}

fn stream_upload_to_temp(
    reader: &mut BufReader<TcpStream>,
    total_len: u64,
    raw_name: &str,
) -> Result<(String, String), String> {
    let upload_dir = env::temp_dir().join("sheetcraft-uploads");
    fs::create_dir_all(&upload_dir).map_err(|e| format!("创建临时上传目录失败：{e}"))?;

    let display_name = std::path::Path::new(raw_name)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "uploaded.xlsx".to_string());

    let safe_name = sanitize_filename(&display_name);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let target = upload_dir.join(format!("{ts}_{safe_name}"));

    let mut out = File::create(&target).map_err(|e| format!("创建临时文件失败：{e}"))?;
    let mut remaining = total_len;
    let mut buf = [0u8; 64 * 1024];
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        let n = reader
            .read(&mut buf[..to_read])
            .map_err(|e| format!("读取上传数据失败：{e}"))?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n])
            .map_err(|e| format!("写入临时文件失败：{e}"))?;
        remaining -= n as u64;
    }
    out.flush().map_err(|e| format!("刷新临时文件失败：{e}"))?;

    Ok((target.to_string_lossy().into_owned(), display_name))
}

fn parse_query(q: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(percent_decode(k), percent_decode(v));
        }
    }
    map
}

fn write_json_response(stream: &mut TcpStream, status: u16, reason: &str, value: &Value) {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    write_raw_response(
        stream,
        status,
        reason,
        "application/json; charset=utf-8",
        &body,
    );
}

fn write_raw_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn send_http(port: u16, raw: &[u8]) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        stream.write_all(raw).expect("write");
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).expect("read");
        let text = String::from_utf8_lossy(&buf).into_owned();
        let status = text
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        let body = text
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_string())
            .unwrap_or_default();
        (status, body)
    }

    #[test]
    fn serves_embedded_html_enforces_token_and_previews_uploaded_csv() {
        let state = Arc::new(AppState::new());
        let port = start_server(Arc::clone(&state)).expect("start server");

        // 1. Root page embeds runtime config
        let (status, html) = send_http(
            port,
            format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        );
        assert_eq!(status, 200);
        assert!(html.contains("__SHEETCRAFT_LOCAL_WEB__"));
        assert!(html.contains(&state.auth_token));

        // 2. Rejects unauthorized /api/invoke calls
        let (status, _) = send_http(
            port,
            format!(
                "POST /api/invoke/get_platform_info HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
            )
            .as_bytes(),
        );
        assert_eq!(status, 403);

        // 3. Returns PlatformInfo when authorized
        let (status, body) = send_http(
            port,
            format!(
                "POST /api/invoke/get_platform_info HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-SheetCraft-Token: {}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
                state.auth_token
            )
            .as_bytes(),
        );
        assert_eq!(status, 200);
        let info: Value = serde_json::from_str(&body).expect("valid json");
        assert_eq!(info["supportsDragDrop"], json!(true));
        assert_eq!(info["os"], json!(env::consts::OS));
        assert_eq!(info["arch"], json!(env::consts::ARCH));

        // 4. Streams upload and previews the uploaded CSV via preview_file
        let csv_bytes = "姓名,金额\n张三,100\n李四,200\n".as_bytes();
        let mut req = format!(
            "POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-SheetCraft-Token: {}\r\nX-File-Name: test.csv\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            state.auth_token,
            csv_bytes.len()
        )
        .into_bytes();
        req.extend_from_slice(csv_bytes);
        let (status, upload_body) = send_http(port, &req);
        assert_eq!(status, 200);
        let uploaded: Value = serde_json::from_str(&upload_body).expect("upload json");
        let uploaded_path = uploaded["path"].as_str().expect("uploaded path").to_string();
        assert_eq!(uploaded["displayName"], json!("test.csv"));

        let preview_payload = serde_json::to_string(&json!({
            "path": uploaded_path,
            "displayName": "test.csv",
            "options": {
                "hasHeader": true,
                "headerRowIndex": 0,
                "previewLimit": 50
            }
        }))
        .unwrap();
        let (status, preview_body) = send_http(
            port,
            format!(
                "POST /api/invoke/preview_file HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-SheetCraft-Token: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                state.auth_token,
                preview_payload.len(),
                preview_payload
            )
            .as_bytes(),
        );
        assert_eq!(status, 200);
        let preview: Value = serde_json::from_str(&preview_body).expect("preview json");
        assert_eq!(preview["inspection"]["totalRows"], json!(2));
        assert_eq!(preview["inspection"]["totalCols"], json!(2));

        let _ = fs::remove_file(uploaded["path"].as_str().unwrap());

        // 5. Shutdown endpoint flips shutdown flag
        let (status, _) = send_http(
            port,
            format!(
                "POST /api/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-SheetCraft-Token: {}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
                state.auth_token
            )
            .as_bytes(),
        );
        assert_eq!(status, 200);
        assert!(state.is_shutdown_requested());
    }
}
