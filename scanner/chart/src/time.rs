//! New York time helpers (US DST since 2007) and civil-date conversion — same rules as the backtester and the web
//! terminal's `lib/time.ts`: the trading day runs 17:00 → 17:00 New York.

pub const H: i64 = 3600;
pub const DAY: i64 = 86400;

pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// (year, month 1–12, day 1–31) of a day count since 1970-01-01.
pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

fn nth_sunday(y: i64, m: i64, nth: i64) -> i64 {
    let d0 = days_from_civil(y, m, 1);
    let wd = (d0 + 4).rem_euclid(7); // 0 = Sunday
    d0 + (7 - wd) % 7 + 7 * (nth - 1)
}

/// New York offset from UTC in seconds (−4 h in summer, −5 h in winter).
pub fn ny_offset(t: i64) -> i64 {
    let y = civil_from_days(t.div_euclid(DAY)).0;
    let start = nth_sunday(y, 3, 2) * DAY + 7 * H;
    let end = nth_sunday(y, 11, 1) * DAY + 6 * H;
    if t >= start && t < end { -4 * H } else { -5 * H }
}

/// New York wall-clock seconds.
pub fn ny_local(t: i64) -> i64 {
    t + ny_offset(t)
}

/// "Trading-day clock": 17:00 New York = 00:00, so calendar boundaries fall on the 17:00 NY session break.
pub fn trading_clock(t: i64) -> i64 {
    ny_local(t) + 7 * H
}

pub const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
pub const WEEKDAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"]; // 1970-01-01 was a Thursday

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calendar_round_trip_and_offsets() {
        for z in [-1000, 0, 19000, 20802, 30000] {
            let (y, m, d) = civil_from_days(z);
            assert_eq!(days_from_civil(y, m, d), z);
        }
        assert_eq!(civil_from_days(20802), (2026, 12, 15));
        assert_eq!(ny_offset(1797206400), -5 * H); // 14 Dec 2026
        assert_eq!(ny_offset(1783987200), -4 * H); // 14 Jul 2026
        // Mon 14 Dec 2026 17:00 NY (22:00 UTC) is the start of the 15th on the trading clock
        assert_eq!(trading_clock(1797285600).div_euclid(DAY), 20802);
    }
}
