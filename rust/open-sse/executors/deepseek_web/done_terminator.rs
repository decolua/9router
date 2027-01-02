// DeepSeek Web SSE done-terminator state machine (port of deepseek-web-done-terminator.js).
use std::time::Duration;

#[allow(dead_code)]
pub(super) const DEEPSEEK_FINISHED_DRAIN_MS: u64 = 750;
pub(super) const DEEPSEEK_FINISHED_DRAIN: Duration = Duration::from_millis(DEEPSEEK_FINISHED_DRAIN_MS);

pub(super) struct FinishOnce {
    finished: bool,
}

impl FinishOnce {
    pub(super) fn new() -> Self { Self { finished: false } }
    pub(super) fn run(&mut self, finish: impl FnOnce()) -> bool {
        if self.finished { return false; }
        self.finished = true;
        finish();
        true
    }
    pub(super) fn has_finished(&self) -> bool { self.finished }
}

pub(super) struct FinishedDrainScheduler {
    deadline: Option<tokio::time::Instant>,
    drain: Duration,
}

impl FinishedDrainScheduler {
    pub(super) fn new(drain: Duration) -> Self { Self { deadline: None, drain } }
    pub(super) fn schedule_after_drain(&mut self) {
        self.deadline = Some(tokio::time::Instant::now() + self.drain);
    }
    pub(super) fn clear_finished_drain(&mut self) { self.deadline = None; }
    pub(super) fn is_drain_pending(&self) -> bool { self.deadline.is_some() }
    pub(super) fn deadline(&self) -> Option<tokio::time::Instant> { self.deadline }
}
