//! Multimodal routes — vision, speech, image generation and haptics.
//!
//! sy-core has none of the provider clients behind these (they were part of
//! the TS gateway), so everything that would call one answers 501. The log of
//! the jobs that ran under the TS gateway is still readable.

use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::db::multimodal;
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, internal_error, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/multimodal/config", get(get_config))
        .route("/api/v1/multimodal/jobs", get(list_jobs))
        .route("/api/v1/multimodal/provider", patch(no_provider_choice))
        .route("/api/v1/multimodal/model", patch(no_provider_choice))
        .route("/api/v1/multimodal/vision/analyze", post(no_vision))
        .route(
            "/api/v1/multimodal/audio/transcribe",
            post(no_transcription),
        )
        .route("/api/v1/multimodal/audio/speak", post(no_speech))
        .route("/api/v1/multimodal/audio/speak/stream", post(no_speech))
        .route(
            "/api/v1/multimodal/image/generate",
            post(no_image_generation),
        )
        .route("/api/v1/multimodal/haptic/trigger", post(no_haptics))
        .route(
            "/api/v1/multimodal/transcribe/vocabulary",
            get(no_aws).post(no_aws),
        )
        .route(
            "/api/v1/multimodal/transcribe/vocabulary/{name}",
            delete(no_aws),
        )
        .route("/api/v1/multimodal/polly/voices", get(no_aws))
        .route(
            "/api/v1/multimodal/polly/lexicons",
            get(no_aws).post(no_aws),
        )
}

/// GET /multimodal/config — no provider is available to any of the three
/// kinds, whichever API keys are set.
async fn get_config() -> Response {
    let none = json!({ "available": [], "configured": [], "active": null, "metadata": {} });
    Json(json!({
        "enabled": false,
        "providers": { "vision": none, "tts": none, "stt": none },
    }))
    .into_response()
}

#[derive(Deserialize)]
struct JobFilter {
    #[serde(rename = "type")]
    kind: Option<String>,
    status: Option<String>,
}

async fn list_jobs(
    State(state): State<AppState>,
    Query(filter): Query<JobFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match multimodal::list_jobs(
        pool,
        filter.kind.as_deref(),
        filter.status.as_deref(),
        page.limit(50),
        page.offset(),
    )
    .await
    {
        Ok((jobs, total)) => Json(json!({ "jobs": jobs, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn no_provider_choice() -> Response {
    not_implemented("sy-core has no vision or speech provider to choose from")
}

async fn no_vision() -> Response {
    not_implemented("Image analysis needs a vision provider, which sy-core does not have yet")
}

async fn no_transcription() -> Response {
    not_implemented(
        "Transcription needs a speech-to-text provider, which sy-core does not have yet",
    )
}

async fn no_speech() -> Response {
    not_implemented("Speech needs a text-to-speech provider, which sy-core does not have yet")
}

async fn no_image_generation() -> Response {
    not_implemented("Image generation needs an image provider, which sy-core does not have yet")
}

async fn no_haptics() -> Response {
    not_implemented("sy-core has no channel to a haptic device")
}

async fn no_aws() -> Response {
    not_implemented(
        "Voices, lexicons and vocabularies need the AWS client, which sy-core does not have",
    )
}
