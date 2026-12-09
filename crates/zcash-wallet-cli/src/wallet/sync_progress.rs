use std::io::{self, IsTerminal, Write};
use std::time::Instant;
use zcash_wallet_core::SyncProgress;

#[derive(Default)]
struct Scan {
    saved_height: Option<u32>,
    start: Option<u32>,
    previous: Option<u32>,
    target: Option<u32>,
    rate_start: Option<(u32, u64)>,
    last_advance: u64,
    advances: u32,
}

impl Scan {
    fn line(&mut self, sample: SyncProgress, now: u64) -> String {
        if sample.initial {
            self.start = sample.start;
            self.saved_height = sample.height;
        } else if sample.height != self.saved_height {
            self.saved_height = None;
        }
        let height = sample.height;
        // A reorg can take the persisted frontier below the original starting point.
        if let Some(current) = height {
            self.start = Some(self.start.unwrap_or(current).min(current));
        }
        let stalled = now.saturating_sub(self.last_advance) >= 10;
        if sample.initial || height < self.previous || self.target != sample.target || stalled {
            self.rate_start = None;
            self.advances = 0;
        }
        if let Some(current) = height {
            if self.rate_start.is_none() {
                self.rate_start = Some((current, now));
            } else if height > self.previous {
                self.advances += 1;
            }
            if height != self.previous {
                self.last_advance = now;
            }
        }
        self.previous = height;
        self.target = sample.target;

        let checkpoint = match height {
            Some(h) if self.saved_height == Some(h) => {
                if sample.target.is_some_and(|target| target > h) {
                    format!("Resuming from saved block {h}")
                } else {
                    format!("Saved block {h}")
                }
            }
            Some(h) => format!("Scanned block {h}"),
            None if sample.target.is_none() => return "Checking chain tip…".to_owned(),
            None => "Waiting for first scanned block".to_owned(),
        };
        let Some(target) = sample.target else {
            return format!("{checkpoint} · Checking chain tip…");
        };
        let Some(start) = self.start else {
            return format!("{checkpoint} / {target} · ETA unknown");
        };
        let current = height.unwrap_or(start);
        if height.is_some_and(|h| h >= target) {
            // The SDK still has to verify the target hash and finish pending scan work.
            return format!("{checkpoint} / {target} · checking target");
        }
        let percent = u64::from(current.saturating_sub(start)) * 100
            / u64::from(target.saturating_sub(start).max(1));
        let eta = self.rate_start.and_then(|(first, since)| {
            let elapsed = now.saturating_sub(since);
            let blocks = u64::from(current.saturating_sub(first));
            (self.advances >= 2 && elapsed >= 3 && blocks > 0).then(|| {
                let seconds =
                    (u64::from(target.saturating_sub(current)) * elapsed).div_ceil(blocks);
                if seconds >= 3600 {
                    format!("{}h {}m", seconds / 3600, seconds % 3600 / 60)
                } else if seconds >= 60 {
                    format!("{}m {}s", seconds / 60, seconds % 60)
                } else {
                    format!("{seconds}s")
                }
            })
        });
        format!(
            "{checkpoint} / {target} · {percent}% · ETA {}",
            eta.as_deref().unwrap_or("unknown")
        )
    }
}

pub(super) struct Display {
    clock: Instant,
    scan: Scan,
    last: String,
    terminal: bool,
}

impl Display {
    pub(super) fn new() -> Self {
        Self {
            clock: Instant::now(),
            scan: Scan::default(),
            last: String::new(),
            terminal: io::stderr().is_terminal() && io::stdout().is_terminal(),
        }
    }

    pub(super) fn update(&mut self, sample: SyncProgress) {
        let line = self.scan.line(sample, self.clock.elapsed().as_secs());
        if line == self.last {
            return;
        }
        self.last = line;
        let mut err = io::stderr().lock();
        if self.terminal {
            let _ = write!(err, "\r\x1b[2K{}", self.last);
            let _ = err.flush();
        } else {
            let _ = writeln!(err, "{}", self.last);
        }
    }

    pub(super) fn finish(&self) {
        if self.terminal && !self.last.is_empty() {
            let _ = writeln!(io::stderr().lock());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Scan;
    use zcash_wallet_core::SyncProgress;

    #[test]
    fn percent_and_eta_use_this_scan_and_reset_after_a_stall() {
        let mut scan = Scan::default();
        let mut sample = SyncProgress {
            initial: true,
            height: Some(9000),
            start: Some(9000),
            target: Some(9100),
        };
        assert_eq!(
            scan.line(sample, 0),
            "Resuming from saved block 9000 / 9100 · 0% · ETA unknown"
        );
        sample.initial = false;
        sample.height = Some(9010);
        assert!(scan.line(sample, 1).ends_with("10% · ETA unknown"));
        sample.height = Some(9020);
        assert!(scan.line(sample, 4).ends_with("20% · ETA 16s"));
        assert!(scan.line(sample, 14).ends_with("20% · ETA unknown"));
        sample.height = Some(8990);
        assert!(scan.line(sample, 15).ends_with("0% · ETA unknown"));
        sample.target = None;
        assert_eq!(
            scan.line(sample, 16),
            "Scanned block 8990 · Checking chain tip…"
        );
        sample.target = Some(8990);
        assert!(scan.line(sample, 17).ends_with("checking target"));
    }

    #[test]
    fn checking_the_tip_keeps_the_saved_checkpoint_until_the_target_arrives() {
        let mut scan = Scan::default();
        let mut sample = SyncProgress {
            initial: true,
            height: Some(113),
            start: Some(113),
            target: None,
        };
        let waiting = "Saved block 113 · Checking chain tip…";
        assert_eq!(scan.line(sample, 0), waiting);
        sample.initial = false;
        assert_eq!(scan.line(sample, 1), waiting);
        sample.target = Some(213);
        assert!(scan
            .line(sample, 2)
            .starts_with("Resuming from saved block 113 / 213"));
        sample.height = Some(150);
        assert!(scan
            .line(sample, 3)
            .starts_with("Scanned block 150 / 213 · 37%"));
    }

    #[test]
    fn a_tip_check_does_not_claim_work_for_a_new_or_caught_up_wallet() {
        let mut scan = Scan::default();
        let mut sample = SyncProgress {
            initial: true,
            height: None,
            start: Some(100),
            target: None,
        };
        assert_eq!(scan.line(sample, 0), "Checking chain tip…");

        sample.height = Some(213);
        sample.start = Some(213);
        assert_eq!(
            scan.line(sample, 0),
            "Saved block 213 · Checking chain tip…"
        );
        sample.initial = false;
        sample.target = Some(213);
        assert_eq!(
            scan.line(sample, 1),
            "Saved block 213 / 213 · checking target"
        );
    }

    #[test]
    fn birthday_is_a_range_boundary_and_never_a_reported_checkpoint() {
        let mut scan = Scan::default();
        let mut sample = SyncProgress {
            initial: true,
            height: None,
            start: Some(99),
            target: Some(199),
        };
        assert_eq!(
            scan.line(sample, 0),
            "Waiting for first scanned block / 199 · 0% · ETA unknown"
        );
        sample.initial = false;
        sample.height = Some(109);
        assert!(scan.line(sample, 1).ends_with("10% · ETA unknown"));
    }
}
