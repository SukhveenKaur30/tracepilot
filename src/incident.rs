use serde::Serialize;

pub const HIGH: f64 = 350.0;
pub const LOW: f64 = 200.0;
pub const HOLD: u64 = 8;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Incident {
    pub breach_at: u64,
    pub opened_at: u64,
    pub resolved_at: Option<u64>,
    pub baseline_ms: Option<f64>,
    pub opened_ms: f64,
    pub peak_ms: f64,
    pub recovery_ms: Option<f64>,
    pub fault_at: Option<u64>,
}

#[derive(Default)]
pub struct Monitor {
    pub incident: Option<Incident>,
    pub current: Option<f64>,
    pub sampled_at: Option<u64>,
    pending_since: Option<u64>,
    baseline: Option<f64>,
}

impl Monitor {
    pub fn observe(&mut self, at: u64, p95: Option<f64>, fault_at: Option<u64>) {
        if self
            .sampled_at
            .is_none_or(|last| at.saturating_sub(last) > 3)
        {
            self.pending_since = None;
        }
        self.sampled_at = Some(at);
        self.current = p95;
        let Some(p95) = p95 else {
            self.pending_since = None;
            return;
        };
        let active = self
            .incident
            .as_mut()
            .filter(|incident| incident.resolved_at.is_none());
        let qualifies = if active.is_some() {
            p95 < LOW
        } else {
            if p95 < LOW {
                self.baseline = Some(p95);
            }
            p95 > HIGH
        };
        if !qualifies {
            if let Some(incident) = active {
                incident.peak_ms = incident.peak_ms.max(p95);
            }
            self.pending_since = None;
            return;
        }
        let since = *self.pending_since.get_or_insert(at);
        if at.saturating_sub(since) < HOLD {
            return;
        }
        self.pending_since = None;
        if let Some(incident) = active {
            incident.resolved_at = Some(at);
            incident.recovery_ms = Some(p95);
            self.baseline = Some(p95);
        } else {
            self.incident = Some(Incident {
                breach_at: since,
                opened_at: at,
                resolved_at: None,
                baseline_ms: self.baseline,
                opened_ms: p95,
                peak_ms: p95,
                recovery_ms: None,
                fault_at,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_and_resolves_after_eight_continuous_seconds() {
        let mut monitor = Monitor::default();
        monitor.observe(0, Some(80.0), None);
        for at in [2, 4, 6, 8] {
            monitor.observe(at, Some(950.0), Some(1));
            assert!(monitor.incident.is_none());
        }
        monitor.observe(10, Some(950.0), Some(1));
        let incident = monitor.incident.as_ref().unwrap();
        assert_eq!(incident.opened_at, 10);
        assert_eq!(incident.baseline_ms, Some(80.0));
        for at in [12, 14, 16, 18] {
            monitor.observe(at, Some(90.0), None);
            assert!(monitor.incident.as_ref().unwrap().resolved_at.is_none());
        }
        monitor.observe(20, Some(90.0), None);
        assert_eq!(monitor.incident.unwrap().resolved_at, Some(20));
    }

    #[test]
    fn missing_data_breaks_continuity() {
        let mut monitor = Monitor::default();
        monitor.observe(0, Some(950.0), Some(0));
        monitor.observe(2, None, None);
        for at in [4, 6, 8, 10] {
            monitor.observe(at, Some(950.0), Some(0));
        }
        assert!(monitor.incident.is_none());
        monitor.observe(12, Some(950.0), Some(0));
        monitor.observe(14, Some(80.0), None);
        monitor.observe(22, Some(80.0), None);
        assert!(monitor.incident.unwrap().resolved_at.is_none());
    }
}
