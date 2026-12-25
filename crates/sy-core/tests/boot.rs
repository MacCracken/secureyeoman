//! How the `sy-core` binary refuses to start.

use std::net::TcpListener;
use std::process::{Command, Output};
use std::time::{Duration, Instant};

/// Run the server with only these settings until it exits by itself.
fn run(env: &[(&str, &str)]) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_sy-core"))
        .env_clear()
        .envs(env.iter().copied())
        .env("SECUREYEOMAN_HOST", "127.0.0.1")
        .env("SECUREYEOMAN_PORT", "0")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let started = Instant::now();
    while child.try_wait().unwrap().is_none() {
        if started.elapsed() > Duration::from_secs(120) {
            child.kill().unwrap();
            let output = child.wait_with_output().unwrap();
            panic!("the server kept running: {}", text(&output));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    child.wait_with_output().unwrap()
}

fn text(output: &Output) -> String {
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    text
}

#[test]
fn a_tls_setting_that_would_be_ignored_stops_the_server() {
    let config = tempfile::NamedTempFile::with_suffix(".toml").unwrap();
    std::fs::write(
        config.path(),
        "[tls]\nenabled = true\ncert_path = \"/c.pem\"\nkey_path = \"/k.pem\"\n",
    )
    .unwrap();
    let output = run(&[("SECUREYEOMAN_CONFIG", config.path().to_str().unwrap())]);
    assert!(!output.status.success());
    let text = text(&output);
    assert!(text.contains("[tls] enabled"), "{text}");
}

/// The port of something that answers and hangs up, as a proxy without a
/// backend does.
fn database_without_backend() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            drop(conn);
        }
    });
    port
}

#[test]
fn a_configured_database_that_stays_away_stops_the_server() {
    let port = database_without_backend();
    let url = format!("postgres://sy:sy@127.0.0.1:{port}/sy");
    let output = run(&[("DATABASE_URL", &url)]);
    assert!(!output.status.success());
    let text = text(&output);
    assert!(
        text.contains("giving up on the configured database"),
        "{text}"
    );
}

/// Compose passes on every setting its file names, the ones nobody made as "".
#[test]
fn an_empty_setting_counts_as_none() {
    let port = database_without_backend().to_string();
    let config = tempfile::NamedTempFile::with_suffix(".toml").unwrap();
    std::fs::write(config.path(), "database_url = \"\"\n").unwrap();
    let output = run(&[
        ("SECUREYEOMAN_CONFIG", config.path().to_str().unwrap()),
        ("DATABASE_URL", ""),
        ("DATABASE_HOST", ""),
        ("DATABASE_USER", ""),
        ("DATABASE_NAME", ""),
        ("DATABASE_PORT", &port),
        ("POSTGRES_PASSWORD", "x"),
        ("SECUREYEOMAN_JWT_SECRET", ""),
    ]);
    assert!(!output.status.success());
    let text = text(&output);
    assert!(
        text.contains("giving up on the configured database"),
        "{text}"
    );
    // It was the host beside the empty URL that it tried, and reached.
    assert!(text.contains("Failed to connect"), "{text}");
    assert!(!text.contains("Invalid database URL"), "{text}");
    assert!(!text.contains("lookup"), "{text}");
    // Left out, which is not the same as badly chosen.
    assert!(text.contains("SECUREYEOMAN_JWT_SECRET not set"), "{text}");
}
