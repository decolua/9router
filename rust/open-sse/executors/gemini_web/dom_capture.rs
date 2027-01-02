// DOM reply capture state machine for Gemini Web (port of gemini-web/domCapture.js).
// The polling loop is driver-agnostic; a live Playwright/CDP page still needs a backend.
use std::future::Future;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

const POLL_INTERVAL_MS: u64 = 400;
const STABLE_POLLS_DONE: usize = 5;
const STABLE_POLLS_FORCE: usize = 20;
const FIRST_TOKEN_TIMEOUT_MS: u64 = 30_000;
const REPLY_TIMEOUT_MS: u64 = 60_000;
const ASSISTANT_SELECTOR: &str = "model-response, message-content";

#[allow(dead_code)]
pub(super) const READ_REPLY_STATE: &str = r#"(() => {
  const msgs = [...document.querySelectorAll("model-response, message-content")];
  const last = msgs.length ? (msgs[msgs.length - 1].innerText || '').trim() : '';
  return {
    count: msgs.length,
    lastText: last,
    generating: !!document.querySelector('[data-test-id="thinking-overlay-content"], button[aria-label*="Stop" i]'),
  };
})()"#;

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub(crate) struct ReplyState {
    pub(crate) count: usize,
    pub(crate) last_text: String,
    pub(crate) generating: bool,
}

pub(crate) struct WaitForReply {
    pub(crate) base_count: usize,
    pub(crate) base_text: String,
    pub(crate) timeout_ms: u64,
    pub(crate) first_token_ms: u64,
}

impl Default for WaitForReply {
    fn default() -> Self {
        Self {
            base_count: 0,
            base_text: String::new(),
            timeout_ms: REPLY_TIMEOUT_MS,
            first_token_ms: FIRST_TOKEN_TIMEOUT_MS,
        }
    }
}

#[derive(Default)]
pub(crate) struct ReplyObservation {
    pub(crate) delta: Option<String>,
    pub(crate) result: Option<String>,
}

pub(crate) struct ReplyTracker {
    base_count: usize,
    base_text: String,
    emitted: String,
    last: Option<String>,
    stable: usize,
    got_first: bool,
    timeout_ms: u64,
    first_token_ms: u64,
}

impl ReplyTracker {
    pub(crate) fn new(
        base_count: usize,
        base_text: impl Into<String>,
        timeout_ms: u64,
        first_token_ms: u64,
    ) -> Self {
        Self {
            base_count,
            base_text: base_text.into(),
            emitted: String::new(),
            last: None,
            stable: 0,
            got_first: false,
            timeout_ms,
            first_token_ms,
        }
    }

    pub(crate) fn check_before_poll(&self, elapsed_ms: u64) -> Result<(), String> {
        if elapsed_ms > self.timeout_ms {
            return Err("Gemini reply timed out".into());
        }
        if !self.got_first && elapsed_ms > self.first_token_ms {
            return Err("no first token from Gemini".into());
        }
        Ok(())
    }

    pub(crate) fn observe(&mut self, state: &ReplyState) -> ReplyObservation {
        let text = state.last_text.clone();
        let is_new = state.count > self.base_count
            || (!text.is_empty() && text != self.base_text);
        if !is_new || text.is_empty() {
            return ReplyObservation::default();
        }
        self.got_first = true;
        if self.last.as_deref() != Some(text.as_str()) {
            self.last = Some(text.clone());
            self.stable = 0;
        } else {
            self.stable += 1;
        }

        let mut delta = None;
        if !state.generating && text != self.emitted {
            let next = if text.starts_with(self.emitted.as_str()) {
                text[self.emitted.len()..].to_string()
            } else {
                text.clone()
            };
            if !next.is_empty() {
                self.emitted = text.clone();
                delta = Some(next);
            }
        }

        let result = if self.stable >= STABLE_POLLS_FORCE {
            Some(if self.emitted.is_empty() {
                text.clone()
            } else {
                self.emitted.clone()
            })
        } else if !state.generating
            && self.stable >= STABLE_POLLS_DONE
            && text == self.emitted
        {
            Some(self.emitted.clone())
        } else {
            None
        };
        ReplyObservation { delta, result }
    }
}

pub(crate) async fn wait_for_gemini_reply<F, Fut>(
    mut read_state: F,
    wait: WaitForReply,
    cancel: Option<&CancellationToken>,
    mut on_delta: impl FnMut(&str),
) -> Result<String, String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = ReplyState>,
{
    let started = Instant::now();
    let mut tracker = ReplyTracker::new(
        wait.base_count,
        wait.base_text,
        wait.timeout_ms,
        wait.first_token_ms,
    );
    loop {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err("Request aborted".into());
        }
        tracker.check_before_poll(started.elapsed().as_millis() as u64)?;
        match cancel {
            Some(token) => tokio::select! {
                _ = token.cancelled() => return Err("Request aborted".into()),
                _ = tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)) => {}
            },
            None => tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await,
        }
        let state = read_state().await;
        let observation = tracker.observe(&state);
        if let Some(delta) = observation.delta {
            on_delta(&delta);
        }
        if let Some(result) = observation.result {
            return Ok(result);
        }
    }
}

#[allow(dead_code)]
pub(super) fn assistant_selector() -> &'static str {
    ASSISTANT_SELECTOR
}
