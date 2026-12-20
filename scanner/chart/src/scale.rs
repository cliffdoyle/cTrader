//! Price axis: round tick steps and number formatting.

/// Round tick values (1 / 2 / 2.5 / 5 × 10ⁿ) inside [lo, hi], about `max_ticks` of them; returns (ticks, step).
pub fn nice_ticks(lo: f64, hi: f64, max_ticks: usize) -> (Vec<f64>, f64) {
    if !(hi > lo) || max_ticks == 0 {
        return (vec![], 1.0);
    }
    let raw = (hi - lo) / max_ticks as f64;
    let mag = 10f64.powf(raw.log10().floor());
    let f = raw / mag;
    let step = mag * if f <= 1.0 { 1.0 } else if f <= 2.0 { 2.0 } else if f <= 2.5 { 2.5 } else if f <= 5.0 { 5.0 } else { 10.0 };
    let mut v = (lo / step).ceil() * step;
    let mut out = Vec::new();
    while v <= hi + step * 1e-9 {
        out.push(v);
        v += step;
    }
    (out, step)
}

/// Decimals needed to show a tick step, at least `min_digits`.
pub fn step_digits(step: f64, min_digits: usize) -> usize {
    let mut d = 0usize;
    while d < 8 {
        let x = step * 10f64.powi(d as i32);
        if (x - x.round()).abs() < 1e-6 {
            break;
        }
        d += 1;
    }
    d.max(min_digits)
}

/// `1234567.5` → `1,234,567.50` with `digits` decimals.
pub fn fmt_price(v: f64, digits: usize) -> String {
    let s = format!("{:.*}", digits, v.abs());
    let (int, frac) = match s.split_once('.') {
        Some((a, b)) => (a.to_string(), Some(b.to_string())),
        None => (s, None),
    };
    let mut grouped = String::new();
    for (i, ch) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    let sign = if v < 0.0 { "−" } else { "" };
    match frac {
        Some(f) => format!("{sign}{grouped}.{f}"),
        None => format!("{sign}{grouped}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ticks_and_formatting() {
        let (t, step) = nice_ticks(21012.0, 21187.0, 6);
        assert_eq!(step, 50.0);
        assert_eq!(t, vec![21050.0, 21100.0, 21150.0]);
        assert_eq!(step_digits(0.25, 0), 2);
        assert_eq!(step_digits(50.0, 1), 1);
        assert_eq!(fmt_price(21345.5, 1), "21,345.5");
        assert_eq!(fmt_price(1.08765, 5), "1.08765");
        assert_eq!(fmt_price(-3.2, 1), "−3.2");
    }
}
