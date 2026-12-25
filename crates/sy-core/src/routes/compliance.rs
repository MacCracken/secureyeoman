//! Compliance routes. The TS gateway generated its Statement of Applicability
//! from a list of its own source files, control by control. No such list has
//! been drawn up for this server, and an auditor must not be given that one.

use axum::Router;
use axum::response::Response;
use axum::routing::get;

use crate::routes::respond::not_implemented;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/compliance/soa", get(no_statement))
        .route("/api/v1/compliance/soa/markdown", get(no_statement))
        .route("/api/v1/compliance/soa/summary", get(no_statement))
        .route("/api/v1/compliance/soa/{framework}", get(no_statement))
        .route(
            "/api/v1/compliance/soa/{framework}/markdown",
            get(no_statement),
        )
}

async fn no_statement() -> Response {
    not_implemented("sy-core's controls have not been mapped to the compliance frameworks yet")
}
