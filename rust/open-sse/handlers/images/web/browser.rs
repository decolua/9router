// Provider-facing wrapper around the shared CDP driver (open_sse::browser).

use super::common::{WebErr, WebResult};
use crate::open_sse::browser as cdp;
use std::sync::Arc;

pub(super) use cdp::{Browser, Context, Cookie, Page};

impl From<cdp::BrowserError> for WebErr {
    fn from(error: cdp::BrowserError) -> Self {
        WebErr {
            status: error.status,
            message: error.message,
        }
    }
}

pub(super) async fn launch(headless: bool) -> WebResult<Arc<Browser>> {
    cdp::launch(headless).await.map_err(Into::into)
}
