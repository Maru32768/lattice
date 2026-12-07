//! Encounter-based review (design-review §43) shared by concepts and vocabulary: no daily quota. A word or concept met
//! again on a page after its interval has passed is shown once; recalling it lengthens the interval, missing it starts
//! over.

/// Days between encounters, step by step.
pub const LADDER: [i64; 8] = [1, 3, 7, 14, 30, 60, 120, 365];
const DAY: i64 = 86_400;

/// The interval after an encounter at `current` days: the next step when recalled (an off-ladder value goes to the
/// first step above it), else the first.
pub fn next_interval(current: i64, recalled: bool) -> i64 {
    if !recalled {
        return LADDER[0];
    }
    LADDER.iter().copied().find(|&d| d > current).unwrap_or(LADDER[LADDER.len() - 1])
}

pub fn unix_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or_default()
}

/// Never met, or met at least `interval_days` ago.
pub fn is_due(last_seen_at: Option<i64>, interval_days: i64, now_unix: i64) -> bool {
    last_seen_at.is_none_or(|t| now_unix - t >= interval_days * DAY)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recalling_climbs_the_ladder_and_missing_starts_over() {
        let mut d = 1;
        let mut seen = vec![d];
        for _ in 0..9 {
            d = next_interval(d, true);
            seen.push(d);
        }
        assert_eq!(seen, [1, 3, 7, 14, 30, 60, 120, 365, 365, 365]);
        assert_eq!(next_interval(365, false), 1);
        assert_eq!(next_interval(10, true), 14, "off the ladder: the next step up");
        assert_eq!(next_interval(0, true), 1);
    }

    #[test]
    fn due_once_the_interval_has_passed() {
        assert!(is_due(None, 365, 0));
        assert!(!is_due(Some(1_000), 1, 1_000 + DAY - 1));
        assert!(is_due(Some(1_000), 1, 1_000 + DAY));
        assert!(!is_due(Some(1_000), 3, 1_000 + 2 * DAY));
    }
}
