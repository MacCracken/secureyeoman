//! Actions this server cannot carry out say so — 501 with an `error` and a
//! `message` — instead of reporting a success, and no route invents a sandbox.

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{call, test_app, test_token};
use serde_json::{Value, json};

#[tokio::test]
async fn what_is_not_implemented_answers_501_and_says_why() {
    let app = test_app();
    let admin = test_token("admin");
    for (method, path, body) in [
        // Messages that were "queued" and dropped.
        (
            "POST",
            "/comms/send",
            json!({ "peerId": "p", "content": "hi" }),
        ),
        ("POST", "/comms/peers/p1", Value::Null),
        (
            "POST",
            "/comms/message",
            json!({ "fromPeer": "p", "content": "hi" }),
        ),
        // Checks that always passed, and syncs that never started.
        (
            "POST",
            "/iac/validate",
            json!({ "content": "not a template" }),
        ),
        ("POST", "/iac/sync", Value::Null),
        ("POST", "/policy-as-code/sync", json!({})),
        ("GET", "/policy-as-code/repo", Value::Null),
        ("POST", "/policy-as-code/bundles/b/deploy", json!({})),
        (
            "POST",
            "/policy-as-code/rollback",
            json!({ "bundleName": "b" }),
        ),
        (
            "POST",
            "/policy-as-code/evaluate",
            json!({ "policyId": "p", "input": {} }),
        ),
        (
            "POST",
            "/desktop/recording/stop",
            json!({ "sessionId": "s" }),
        ),
        // Settings that were echoed and forgotten.
        ("PUT", "/sandbox/policy", json!({ "enabled": true })),
        (
            "PATCH",
            "/sandbox/config",
            json!({ "technology": "landlock" }),
        ),
        (
            "PATCH",
            "/multimodal/provider",
            json!({ "type": "tts", "provider": "openai" }),
        ),
        (
            "PATCH",
            "/multimodal/model",
            json!({ "type": "stt", "model": "base" }),
        ),
        // Providers there are none of, with the bodies the dashboard sends.
        (
            "POST",
            "/multimodal/vision/analyze",
            json!({ "imageBase64": "AA==", "mimeType": "image/png" }),
        ),
        (
            "POST",
            "/multimodal/audio/transcribe",
            json!({ "audioBase64": "AA==" }),
        ),
        ("POST", "/multimodal/audio/speak", json!({ "text": "hi" })),
        (
            "POST",
            "/multimodal/audio/speak/stream",
            json!({ "text": "hi" }),
        ),
        (
            "POST",
            "/multimodal/image/generate",
            json!({ "prompt": "a cat" }),
        ),
        (
            "POST",
            "/multimodal/haptic/trigger",
            json!({ "pattern": 100 }),
        ),
        ("GET", "/multimodal/polly/voices", Value::Null),
        ("GET", "/multimodal/polly/lexicons", Value::Null),
        (
            "POST",
            "/multimodal/polly/lexicons",
            json!({ "name": "n", "content": "x" }),
        ),
        ("GET", "/multimodal/transcribe/vocabulary", Value::Null),
        ("POST", "/risk/assessments", json!({ "name": "x" })),
        // Scans and extension runs.
        ("POST", "/sandbox/scan", json!({ "content": "x" })),
        ("GET", "/sandbox/quarantine", Value::Null),
        ("DELETE", "/sandbox/quarantine/q1", Value::Null),
        ("POST", "/sandbox/quarantine/q1/approve", Value::Null),
        ("POST", "/extensions/discover", Value::Null),
        (
            "POST",
            "/extensions/hooks/test",
            json!({ "hookPoint": "x" }),
        ),
        ("POST", "/simulation/tick/p1", json!({ "mode": "realtime" })),
        // Provider account keys, which "validated" and "connected" unseen.
        (
            "POST",
            "/provider-accounts",
            json!({ "provider": "openai", "label": "l", "apiKey": "k" }),
        ),
        ("POST", "/provider-accounts/validate-all", Value::Null),
        ("POST", "/provider-accounts/a1/validate", Value::Null),
        (
            "POST",
            "/provider-accounts/a1/rotate",
            json!({ "newKey": "k" }),
        ),
    ] {
        let path = format!("/api/v1{path}");
        let body = (!body.is_null()).then_some(&body);
        let (status, answer) = call(&app, &admin, method, &path, body).await;
        assert_eq!(
            status,
            StatusCode::NOT_IMPLEMENTED,
            "{method} {path}: {answer}"
        );
        assert!(answer["error"].is_string(), "{method} {path}: {answer}");
        assert!(answer["message"].is_string(), "{method} {path}: {answer}");
    }

    let (_, voice) = call(&app, &admin, "GET", "/api/v1/multimodal/config", None).await;
    assert_eq!(voice["enabled"], false);
    assert_eq!(voice["providers"]["tts"]["configured"], json!([]));
}

/// The dashboard's sandbox panels, against what this kernel offers.
#[tokio::test]
async fn sandbox_status_is_what_was_detected() {
    let app = test_app();
    let admin = test_token("admin");
    let get = async |path: &str| {
        let path = format!("/api/v1/sandbox/{path}");
        let (status, body) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        body
    };
    let detected = sy_core::sandbox::detect_capabilities();

    let status = get("status").await;
    assert_eq!(status["enabled"], false);
    assert_eq!(status["technology"], "none");
    assert_eq!(
        status["capabilities"]["landlock"],
        detected.landlock_available
    );
    assert_eq!(
        status["capabilities"]["seccomp"],
        detected.seccomp_available
    );

    let caps = get("capabilities").await;
    assert_eq!(caps["activeTechnology"], "none");
    assert_eq!(caps["technologies"][0]["technology"], "landlock");
    assert_eq!(
        caps["technologies"][0]["available"],
        detected.landlock_available
    );

    let health = get("health").await;
    let fit = detected.landlock_available && detected.seccomp_available;
    assert_eq!(health["healthy"], fit);
    assert_eq!(health["error"].is_null(), fit);
    assert!(health["lastChecked"].is_string());

    // What ScanningTab destructures.
    assert_eq!(get("policy").await["policy"]["enabled"], false);
    let threats = get("threats").await;
    for list in ["categories", "stages", "patterns"] {
        assert_eq!(threats[list], json!([]), "{list}");
    }
}
