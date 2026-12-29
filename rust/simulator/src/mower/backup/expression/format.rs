//! Percent formatting is part of the expression language. Only one operand
//! is allowed since tuple construction is outside the native safe model.
use super::{literals::printable, values::Val};
use anyhow::{Context, Result, bail, ensure};
use num_bigint::BigInt;
use num_traits::{FromPrimitive, Signed, ToPrimitive};
use regex::Regex;
use std::fmt::Write;
use std::sync::LazyLock;

fn decimal(n: &BigInt) -> Result<String> {
    static LIMIT: LazyLock<BigInt> = LazyLock::new(|| BigInt::from(10).pow(4300));
    ensure!(
        n.magnitude() < LIMIT.magnitude(),
        "整数十进制转换超过Python3.12默认4300位限制"
    );
    Ok(n.to_string())
}
fn exponent(text: &str) -> String {
    let Some((number, exponent)) = text.split_once('e') else {
        return text.into();
    };
    let exp: i32 = exponent.parse().unwrap();
    format!("{number}e{exp:+03}")
}
fn python_float(x: f64) -> String {
    if x.is_nan() {
        return "nan".into();
    }
    if !x.is_finite() {
        return x.to_string();
    }
    if x != 0. && !(1e-4..1e16).contains(&x.abs()) {
        return exponent(&format!("{x:e}"));
    }
    let mut out = x.to_string();
    if !out.contains('.') {
        out.push_str(".0");
    }
    out
}

fn date(micros: i64) -> String {
    // Unix epoch in the proleptic Gregorian calendar, March-based year.
    let seconds = micros.div_euclid(1_000_000);
    let days = seconds.div_euclid(86400) + 719468;
    let era = days.div_euclid(146097);
    let day = days.rem_euclid(146097);
    let year = (day - day / 1460 + day / 36524 - day / 146096) / 365;
    let rem = day - (365 * year + year / 4 - year / 100);
    let m = (5 * rem + 2) / 153;
    let d = rem - (153 * m + 2) / 5 + 1;
    let month = if m < 10 { m + 3 } else { m - 9 };
    let y = year + era * 400 + i64::from(month <= 2);
    let t = seconds.rem_euclid(86400);
    let mut out = format!(
        "{y:04}-{month:02}-{d:02} {:02}:{:02}:{:02}",
        t / 3600,
        t / 60 % 60,
        t % 60
    );
    let fraction = micros.rem_euclid(1_000_000);
    if fraction != 0 {
        let _ = write!(out, ".{fraction:06}");
    }
    out
}
fn python_string(value: &Val) -> Result<String> {
    Ok(match value {
        Val::Null => "None".into(),
        Val::Bool(true) => "True".into(),
        Val::Bool(false) => "False".into(),
        Val::Str(s) => s.clone(),
        Val::Int(n) => decimal(n)?,
        Val::Float(x) => python_float(*x),
        Val::Complex(x, y) => {
            let component = |n| python_float(n).trim_end_matches(".0").to_owned();
            if *x == 0. && x.is_sign_positive() {
                format!("{}j", component(*y))
            } else {
                format!(
                    "({}{}{}j)",
                    component(*x),
                    if y.is_sign_negative() { "" } else { "+" },
                    component(*y)
                )
            }
        }
        Val::Date(d) => date(*d),
        Val::List(_) | Val::Bytes(_) => repr(value, false)?,
    })
}

fn repr(value: &Val, ascii: bool) -> Result<String> {
    let (bytes, text) = match value {
        Val::Str(s) => (false, s.clone()),
        Val::Bytes(b) => (true, b.iter().copied().map(char::from).collect()),
        Val::List(v) => {
            return Ok(format!(
                "[{}]",
                v.iter()
                    .map(|item| repr(item, ascii))
                    .collect::<Result<Vec<_>>>()?
                    .join(", ")
            ));
        }
        _ => return python_string(value),
    };
    let quote = if text.contains('\'') && !text.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut out = String::new();
    if bytes {
        out.push('b');
    }
    out.push(quote);
    for c in text.chars() {
        match c {
            _ if c == quote || c == '\\' => {
                out.push('\\');
                out.push(c);
            }
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ if !printable(c) || (!c.is_ascii() && (ascii || bytes)) => {
                let code = c as u32;
                match code {
                    0..=255 => write!(out, "\\x{code:02x}")?,
                    256..=65535 => write!(out, "\\u{code:04x}")?,
                    _ => write!(out, "\\U{code:08x}")?,
                }
            }
            _ => out.push(c),
        }
    }
    out.push(quote);
    Ok(out)
}

fn pad(out: &mut String, ch: char, count: usize) -> Result<()> {
    out.try_reserve(count)?;
    out.extend(std::iter::repeat_n(ch, count));
    Ok(())
}

fn float_format(n: f64, kind: char, p: usize, alternate: bool) -> Result<String> {
    if n.is_nan() {
        return Ok("nan".into());
    }
    if !n.is_finite() {
        return Ok("inf".into());
    }
    let significant = p.max(1);
    let exp = if kind == 'g' {
        let s = format!("{:.*e}", (significant - 1).min(1074), n);
        s.split_once('e').unwrap().1.parse::<i32>()?
    } else {
        0
    };
    let scientific =
        kind == 'e' || kind == 'g' && (exp < -4 || exp >= 0 && exp as usize >= significant);
    let places = if kind != 'g' {
        p
    } else if scientific {
        significant - 1
    } else {
        (significant - 1)
            .checked_add_signed(-(exp as isize))
            .context("格式化精度超过整数范围")?
    };
    // A binary64 has at most 1074 places after the decimal point. Append
    // additional requested zeroes explicitly to avoid formatter width limits.
    let exact = places.min(1074);
    let s = if scientific {
        format!("{n:.exact$e}")
    } else {
        format!("{n:.exact$}")
    };
    let (body, suffix) = s.split_once('e').unwrap_or((&s, ""));
    let mut body = body.to_string();
    if kind == 'g' && !alternate {
        if body.contains('.') {
            body.truncate(body.trim_end_matches('0').trim_end_matches('.').len());
        }
    } else {
        if alternate && exact == 0 {
            body.push('.');
        }
        pad(&mut body, '0', places - exact)?;
    }
    if scientific {
        body = exponent(&format!("{body}e{suffix}"));
    }
    Ok(body)
}

fn dimension(text: &str, what: &str) -> Result<usize> {
    ensure!(text != "*", "格式化{what}需要元组参数");
    if text.is_empty() {
        Ok(0)
    } else {
        text.parse::<usize>().context("格式化尺寸超过整数范围")
    }
}

pub(super) fn percent(fmt: Val, operand: &Val) -> Result<Val> {
    static SPEC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([-+#0 ]*)(\*|[0-9]*)(?:\.(\*|[0-9]*))?[hlL]?([\s\S])").unwrap()
    });
    let (bytes, source) = match fmt {
        Val::Str(s) => (false, s),
        Val::Bytes(b) => (true, b.into_iter().map(char::from).collect::<String>()),
        _ => unreachable!(),
    };
    let mut left = source.as_str();
    let mut out = String::new();
    let mut used = false;
    while let Some((before, after)) = left.split_once('%') {
        out.push_str(before);
        if let Some(tail) = after.strip_prefix('%') {
            out.push('%');
            left = tail;
            continue;
        }
        let spec = SPEC.captures(after).context("格式化占位符不完整")?;
        ensure!(!used, "格式化参数不足");
        used = true;
        left = &after[spec[0].len()..];
        let flags = &spec[1];
        let width = dimension(&spec[2], "宽度")?;
        let precision = spec
            .get(3)
            .map(|n| dimension(n.as_str(), "精度"))
            .transpose()?;
        let conv = spec[4].chars().next().unwrap();
        let kind = conv.to_ascii_lowercase();
        let alternate = flags.contains('#');
        let mut prefix = "";
        let mut sign = "";
        let select_sign = |negative| {
            if negative {
                "-"
            } else if flags.contains('+') {
                "+"
            } else if flags.contains(' ') {
                " "
            } else {
                ""
            }
        };
        let text = match conv {
            'd' | 'i' | 'u' | 'o' | 'x' | 'X' => {
                ensure!(operand.numeric(), "整数格式需要数字");
                let n = if let Some(n) = operand.integer() {
                    n
                } else {
                    ensure!(!matches!(kind, 'o' | 'x'), "进制格式需要整数");
                    BigInt::from_f64(operand.float()?.trunc()).context("不能格式化非有限整数")?
                };
                sign = select_sign(n.is_negative());
                let magnitude = n.abs();
                let mut digits = match kind {
                    'o' => magnitude.to_str_radix(8),
                    'x' => magnitude.to_str_radix(16),
                    _ => decimal(&magnitude)?,
                };
                if conv == 'X' {
                    digits.make_ascii_uppercase();
                }
                if alternate {
                    prefix = match conv {
                        'o' => "0o",
                        'x' => "0x",
                        'X' => "0X",
                        _ => "",
                    };
                }
                let mut text = String::new();
                pad(
                    &mut text,
                    '0',
                    precision.unwrap_or(1).saturating_sub(digits.len()),
                )?;
                text.push_str(&digits);
                text
            }
            'e' | 'E' | 'f' | 'F' | 'g' | 'G' => {
                ensure!(operand.numeric(), "浮点格式需要实数");
                let n = operand.float()?;
                sign = select_sign(n.is_sign_negative() && !n.is_nan());
                let mut text = float_format(n.abs(), kind, precision.unwrap_or(6), alternate)?;
                if conv.is_ascii_uppercase() {
                    text.make_ascii_uppercase();
                }
                text
            }
            'c' => {
                if let Some(n) = operand.integer() {
                    n.to_u32()
                        .filter(|n| !bytes || *n <= 255)
                        .and_then(char::from_u32)
                        .context("字符码点越界")?
                        .to_string()
                } else {
                    match operand {
                        Val::Bytes(b) if bytes && b.len() == 1 => char::from(b[0]).to_string(),
                        Val::Str(s) if !bytes && s.chars().count() == 1 => s.clone(),
                        _ => bail!("字符格式需要单个字符或整数"),
                    }
                }
            }
            's' | 'r' | 'a' | 'b' if conv != 'b' || bytes => {
                let text = if bytes && matches!(conv, 's' | 'b') {
                    let Val::Bytes(b) = operand else {
                        bail!("bytes格式需要bytes值")
                    };
                    b.iter().copied().map(char::from).collect()
                } else if conv == 's' {
                    python_string(operand)?
                } else {
                    repr(operand, bytes || conv == 'a')?
                };
                if let Some(p) = precision {
                    text.chars().take(p).collect()
                } else {
                    text
                }
            }
            _ => bail!("不支持的格式化占位符"),
        };
        let padding = width.saturating_sub(sign.len() + prefix.len() + text.chars().count());
        let align_left = flags.contains('-');
        let zero = "diuoxXeEfFgG".contains(conv) && flags.contains('0') && !align_left;
        if !zero && !align_left {
            pad(&mut out, ' ', padding)?;
        }
        out.push_str(sign);
        out.push_str(prefix);
        if zero {
            pad(&mut out, '0', padding)?;
        }
        out.push_str(&text);
        if align_left {
            pad(&mut out, ' ', padding)?;
        }
    }
    out.push_str(left);
    ensure!(
        used || matches!(operand, Val::List(_)) || !bytes && matches!(operand, Val::Bytes(_)),
        "格式化有未使用的参数"
    );
    Ok(if bytes {
        Val::Bytes(out.chars().map(|c| c as u8).collect())
    } else {
        Val::Str(out)
    })
}
