//! Jobs that need Excalidraw itself: turning element skeletons into elements (exactly as the
//! artifact did, in a browser) and exporting PNG or SVG. Headless Chrome opens this server's own
//! page with `?job=<token>`; the page does the work and posts the result back. Chrome runs with a
//! throwaway profile and a resolver that only knows 127.0.0.1, so nothing leaves the computer.

use crate::server::{AppState, Job};
use anyhow::{anyhow, bail, Context, Result};
use serde_json::Value;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

pub fn chrome_path() -> String {
    std::env::var("VCANVAS_CHROME").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/usr/bin/google-chrome".into())
}

pub fn chrome_available() -> bool {
    std::path::Path::new(&chrome_path()).exists()
}

/// Runs one job in headless Chrome against the server at `base` (http://127.0.0.1:<port>).
pub async fn run_job(st: &Arc<AppState>, base: &str, kind: &str, input: Value) -> Result<Value> {
    if !chrome_available() {
        bail!("Chrome is needed for this and wasn't found at {} (set VCANVAS_CHROME)", chrome_path());
    }
    let token = format!("{:032x}", rand::random::<u128>());
    let (tx, rx) = tokio::sync::oneshot::channel();
    st.jobs.lock().unwrap().insert(token.clone(), Job { kind: kind.into(), input, tx: Some(tx) });
    let profile = tempfile::Builder::new().prefix("vcanvas-chrome-").tempdir()?;
    let url = format!("{base}/?job={token}");
    let mut child = tokio::process::Command::new(chrome_path())
        .args([
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--disable-extensions",
            "--disable-default-apps",
            "--metrics-recording-only",
            "--mute-audio",
            "--window-size=1600,1000",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ])
        .arg(format!("--user-data-dir={}", profile.path().display()))
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("starting Chrome")?;
    let res = tokio::time::timeout(Duration::from_secs(90), rx).await;
    let _ = child.kill().await;
    let _ = child.wait().await;
    st.jobs.lock().unwrap().remove(&token);
    drop(profile);
    let v = match res {
        Ok(Ok(v)) => v,
        Ok(Err(_)) => bail!("the job page went away"),
        Err(_) => bail!("Chrome took too long (90 s)"),
    };
    if let Some(e) = v.get("error").and_then(|e| e.as_str()) {
        return Err(anyhow!("in the browser: {e}"));
    }
    Ok(v.get("result").cloned().unwrap_or(Value::Null))
}

/// A throwaway server on a random port for the CLI's jobs (it never touches the running service).
pub async fn local_server(root: std::path::PathBuf) -> Result<(Arc<AppState>, String)> {
    let st = AppState::new(root, crate::store::Recent::default_dir());
    let (addr, _h) = crate::server::start(st.clone(), crate::server::ServeOpts { port: 0, watch: false }).await?;
    Ok((st, format!("http://127.0.0.1:{}", addr.port())))
}

/// Element skeletons to full Excalidraw elements.
pub async fn convert(root: std::path::PathBuf, skeletons: Value) -> Result<Value> {
    let (st, base) = local_server(root).await?;
    let v = run_job(&st, &base, "convert", serde_json::json!({ "elements": skeletons })).await?;
    if !v.is_array() {
        bail!("conversion gave no elements");
    }
    Ok(v)
}

/// A page document to an image: "png" (base64 in, bytes out) or "svg" (text).
pub async fn export(root: std::path::PathBuf, doc: Value, format: &str, dark: bool) -> Result<Vec<u8>> {
    let (st, base) = local_server(root).await?;
    let v = run_job(&st, &base, format, serde_json::json!({ "doc": doc, "dark": dark })).await?;
    let s = v.as_str().ok_or_else(|| anyhow!("export gave nothing"))?;
    Ok(if format == "png" {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode(s)?
    } else {
        s.as_bytes().to_vec()
    })
}
