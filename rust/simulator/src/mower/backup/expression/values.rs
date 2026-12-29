//! Values for Mower alpha 94a49b4c's restricted Python expressions.
//! Keep arbitrary integers and binary64 floats distinct through comparisons.
use super::format::percent;
use anyhow::{Context, Result, bail, ensure};
use num_bigint::BigInt;
use num_traits::{FromPrimitive, Signed, ToPrimitive, Zero};
use std::cmp::Ordering::{self, Equal, Greater, Less};

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Val {
    Null,
    Bool(bool),
    Int(BigInt),
    Float(f64),
    Complex(f64, f64),
    Str(String),
    Bytes(Vec<u8>),
    List(Vec<Val>),
    Date(i64),
}

impl Val {
    pub fn truthy(&self) -> bool {
        match self {
            Self::Null => false,
            Self::Bool(b) => *b,
            Self::Int(i) => !i.is_zero(),
            Self::Float(x) => *x != 0.,
            Self::Complex(a, b) => *a != 0. || *b != 0.,
            Self::Str(s) => !s.is_empty(),
            Self::Bytes(b) => !b.is_empty(),
            Self::List(v) => !v.is_empty(),
            Self::Date(_) => true,
        }
    }

    pub fn integer(&self) -> Option<BigInt> {
        match self {
            Self::Int(i) => Some(i.clone()),
            Self::Bool(b) => Some(BigInt::from(*b)),
            _ => None,
        }
    }

    pub fn numeric(&self) -> bool {
        matches!(self, Self::Int(_) | Self::Bool(_) | Self::Float(_))
    }

    pub fn float(&self) -> Result<f64> {
        match self {
            Self::Int(i) => i
                .to_f64()
                .filter(|v| v.is_finite())
                .context("整数过大，无法转换成浮点数"),
            Self::Bool(b) => Ok(u8::from(*b) as f64),
            Self::Float(n) => Ok(*n),
            _ => bail!("需要数字"),
        }
    }

    fn complex(&self) -> Result<(f64, f64)> {
        match self {
            Self::Complex(r, i) => Ok((*r, *i)),
            x if x.numeric() => Ok((x.float()?, 0.)),
            _ => bail!("复数运算需要数字"),
        }
    }

    pub fn bits(&self) -> Option<usize> {
        match self {
            Self::Bool(_) => Some(1),
            Self::Int(i) => Some((i.bits() as usize).max(1)),
            Self::Float(_) | Self::Complex(_, _) => Some(64),
            _ => None,
        }
    }

    pub fn len(&self) -> Option<usize> {
        match self {
            Self::List(v) => Some(v.len()),
            Self::Str(s) => Some(s.chars().count()),
            Self::Bytes(b) => Some(b.len()),
            _ => None,
        }
    }

    fn into_items(self) -> Result<Vec<Self>> {
        match self {
            Self::List(v) => Ok(v),
            Self::Str(s) => Ok(s.chars().map(|c| Self::Str(c.to_string())).collect()),
            Self::Bytes(b) => Ok(b.into_iter().map(|b| Self::Int(b.into())).collect()),
            _ => bail!("需要可迭代的字符串、bytes或列表"),
        }
    }

    pub fn index(&self, idx: &Self) -> Result<Self> {
        let idx = idx.integer().context("索引需要整数")?;
        let len = self.len().context("需要可迭代的字符串、bytes或列表")?;
        let pos = if idx.is_negative() { idx + len } else { idx };
        let i = pos.to_usize().filter(|i| *i < len).context("索引越界")?;
        Ok(match self {
            Self::List(v) => v[i].clone(),
            Self::Str(s) => Self::Str(s.chars().nth(i).unwrap().to_string()),
            Self::Bytes(bytes) => Self::Int(bytes[i].into()),
            _ => unreachable!(),
        })
    }

    fn contains(&self, needle: &Self) -> Result<bool> {
        Ok(match self {
            Self::List(v) => v.iter().any(|item| item.equal(needle)),
            Self::Str(s) => match needle {
                Self::Str(v) => s.contains(v.as_str()),
                _ => bail!("字符串成员必须是字符串"),
            },
            Self::Bytes(b) => match needle {
                Self::Bytes(v) => v.is_empty() || b.windows(v.len()).any(|w| w == v),
                n => b.contains(
                    &n.integer()
                        .context("bytes成员必须是整数或bytes")?
                        .to_u8()
                        .context("bytes成员整数应在0到255之间")?,
                ),
            },
            _ => bail!("成员比较需要序列"),
        })
    }

    fn repeat(self, count: BigInt) -> Result<Self> {
        let mut n = count.to_i64().context("序列复制次数超过整数范围")?.max(0) as usize;
        let len = self.len().unwrap_or(0);
        if len == 0 {
            n = 0;
        }
        let total = len.checked_mul(n).context("序列复制次数超过整数范围")?;
        Ok(match self {
            Self::List(values) => {
                let mut out = vec![];
                out.try_reserve_exact(total)?;
                for _ in 0..n {
                    out.extend_from_slice(&values);
                }
                Self::List(out)
            }
            Self::Bytes(bytes) => {
                let mut out = vec![];
                out.try_reserve_exact(total)?;
                for _ in 0..n {
                    out.extend_from_slice(&bytes);
                }
                Self::Bytes(out)
            }
            Self::Str(text) => {
                let mut out = String::new();
                out.try_reserve_exact(
                    text.len()
                        .checked_mul(n)
                        .context("序列复制次数超过整数范围")?,
                )?;
                for _ in 0..n {
                    out.push_str(&text);
                }
                Self::Str(out)
            }
            _ => bail!("算术运算需要兼容的数字或序列"),
        })
    }

    fn equal(&self, b: &Self) -> bool {
        match (self, b) {
            (Self::Complex(real, imag), n) | (n, Self::Complex(real, imag)) if n.numeric() => {
                *imag == 0. && Self::Float(*real).equal(n)
            }
            (Self::List(a), Self::List(b)) => {
                a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.equal(y))
            }
            (a, b) if a.numeric() && b.numeric() => a.numeric_cmp(b) == Some(Equal),
            _ => self == b,
        }
    }

    fn numeric_cmp(&self, b: &Self) -> Option<Ordering> {
        match (self, b) {
            (Self::Float(x), Self::Float(y)) => x.partial_cmp(y),
            (_, Self::Float(y)) if y.is_nan() => None,
            (_, Self::Float(y)) if y.is_infinite() => Some(if *y > 0. { Less } else { Greater }),
            (x, Self::Float(y)) => {
                let i = BigInt::from_f64(y.trunc())?;
                let order = x.integer()?.cmp(&i);
                if order == Equal {
                    y.trunc().partial_cmp(y)
                } else {
                    Some(order)
                }
            }
            (Self::Float(_), y) => y.numeric_cmp(self).map(Ordering::reverse),
            _ => Some(self.integer()?.cmp(&b.integer()?)),
        }
    }

    fn compare(&self, b: &Self) -> Result<Option<Ordering>> {
        Ok(match (self, b) {
            (a, b) if a.numeric() && b.numeric() => a.numeric_cmp(b),
            (Self::Str(a), Self::Str(b)) => Some(a.cmp(b)),
            (Self::Bytes(a), Self::Bytes(b)) => Some(a.cmp(b)),
            (Self::Date(a), Self::Date(b)) => Some(a.cmp(b)),
            (Self::List(a), Self::List(b)) => {
                for (x, y) in a.iter().zip(b) {
                    if !x.equal(y) {
                        return x.compare(y);
                    }
                }
                Some(a.len().cmp(&b.len()))
            }
            _ => bail!("这些类型不能有序比较"),
        })
    }

    pub fn test(&self, op: &str, other: &Self) -> Result<bool> {
        Ok(match op {
            "is" | "is not" => {
                let same = !matches!(self, Self::Complex(_, _) | Self::List(_) | Self::Bytes(_))
                    && self == other;
                same == (op == "is")
            }
            "==" | "!=" => self.equal(other) == (op == "=="),
            "in" | "not in" => other.contains(self)? == (op == "in"),
            "<" => self.compare(other)? == Some(Less),
            ">" => self.compare(other)? == Some(Greater),
            "<=" => matches!(self.compare(other)?, Some(Less | Equal)),
            ">=" => matches!(self.compare(other)?, Some(Greater | Equal)),
            _ => bail!("不支持的比较运算"),
        })
    }

    pub fn negative(self) -> Result<Self> {
        Ok(match self {
            Self::Complex(a, b) => Self::Complex(-a, -b),
            Self::Float(x) => Self::Float(-x),
            x => Self::Int(-x.integer().context("负号运算需要数字")?),
        })
    }

    pub fn binary(self, op: &str, other: Self) -> Result<Self> {
        match (op, self, other) {
            ("%", a @ (Self::Str(_) | Self::Bytes(_)), b) => percent(a, &b),
            ("+", Self::Str(mut a), Self::Str(b)) => {
                a.push_str(&b);
                Ok(Self::Str(a))
            }
            ("+", Self::List(mut a), Self::List(b)) => {
                a.extend(b);
                Ok(Self::List(a))
            }
            ("+", Self::Bytes(mut a), Self::Bytes(b)) => {
                a.extend(b);
                Ok(Self::Bytes(a))
            }
            ("*", a, b) if a.len().is_some() && b.integer().is_some() => {
                a.repeat(b.integer().unwrap())
            }
            ("*", a, b) if b.len().is_some() && a.integer().is_some() => {
                b.repeat(a.integer().unwrap())
            }
            (_, a, b) if matches!(a, Self::Complex(_, _)) || matches!(b, Self::Complex(_, _)) => {
                complex_binary(op, a, b)
            }
            (_, a, b) if a.numeric() && b.numeric() => numeric_binary(op, a, b),
            _ => bail!("算术运算需要兼容的数字或序列"),
        }
    }
}

fn exponent(x: &Val) -> Result<u32> {
    x.integer()
        .and_then(|n| n.to_u32())
        .filter(|n| *n <= 64)
        .context("幂运算指数必须是0到64的整数常量")
}

// Round a nonnegative rational directly to a binary64 significand. Casting both
// operands before division loses significant bits and can turn large ratios into NaN.
fn rational_float(mut a: BigInt, mut b: BigInt) -> Result<f64> {
    if a.is_zero() {
        return Ok(0.);
    }
    let mut exponent = a.bits() as i64 - b.bits() as i64;
    if exponent > 1024 {
        bail!("整数真除法结果超过浮点范围");
    }
    if exponent < -1075 {
        return Ok(0.);
    }
    if if exponent >= 0 {
        a < (&b << exponent as usize)
    } else {
        (&a << -exponent as usize) < b
    } {
        exponent -= 1;
    }
    ensure!(exponent <= 1023, "整数真除法结果超过浮点范围");
    let shift = (exponent - 52).max(-1074);
    if shift < 0 {
        a <<= -shift as usize;
    } else {
        b <<= shift as usize;
    }
    let mut quotient = &a / &b;
    let twice = (a % &b) << 1usize;
    if twice > b || twice == b && quotient.bit(0) {
        quotient += 1;
    }
    let scale = if shift < -1022 {
        f64::from_bits(1u64 << (shift + 1074))
    } else {
        f64::from_bits(((shift + 1023) as u64) << 52)
    };
    let result = quotient.to_f64().unwrap() * scale;
    ensure!(result.is_finite(), "整数真除法结果超过浮点范围");
    Ok(result)
}

fn float_divmod(a: f64, b: f64) -> (f64, f64) {
    let mut remainder = a % b;
    let mut division = (a - remainder) / b;
    if remainder != 0. {
        if (remainder < 0.) != (b < 0.) {
            remainder += b;
            division -= 1.;
        }
    } else {
        remainder = 0f64.copysign(b);
    }
    let floor = if division == 0. {
        0f64.copysign(a / b)
    } else {
        let floor = division.floor();
        if division - floor > 0.5 {
            floor + 1.
        } else {
            floor
        }
    };
    (floor, remainder)
}

fn numeric_binary(op: &str, a: Val, b: Val) -> Result<Val> {
    if let (Some(x), Some(y)) = (a.integer(), b.integer()) {
        ensure!(!matches!(op, "/" | "//" | "%") || !y.is_zero(), "除零");
        if op == "/" {
            let negative = x.is_negative() != y.is_negative();
            let result = rational_float(x.abs(), y.abs())?;
            return Ok(Val::Float(if negative { -result } else { result }));
        }
        Ok(Val::Int(match op {
            "**" => x.pow(exponent(&b)?),
            "+" => x + y,
            "-" => x - y,
            "*" => x * y,
            "//" | "%" => {
                let r = &x % &y;
                let adjust = !r.is_zero() && r.is_negative() != y.is_negative();
                if op == "//" {
                    x / y - u8::from(adjust)
                } else if adjust {
                    r + y
                } else {
                    r
                }
            }
            _ => bail!("不支持的算术运算"),
        }))
    } else {
        let (x, y) = (a.float()?, b.float()?);
        ensure!(!matches!(op, "/" | "//" | "%") || y != 0., "除零");
        Ok(Val::Float(match op {
            "+" => x + y,
            "-" => x - y,
            "*" => x * y,
            "/" => x / y,
            "//" => float_divmod(x, y).0,
            "%" => float_divmod(x, y).1,
            "**" => {
                let p = x.powf(exponent(&b)? as f64);
                ensure!(!x.is_finite() || p.is_finite(), "幂运算浮点结果溢出");
                p
            }
            _ => bail!("不支持的算术运算"),
        }))
    }
}

fn complex_binary(op: &str, a: Val, b: Val) -> Result<Val> {
    let ((x, y), (u, v)) = (a.complex()?, b.complex()?);
    let mul = |(x, y): (f64, f64), (u, v): (f64, f64)| (x * u - y * v, x * v + y * u);
    let (r, i) = match op {
        "+" => (x + u, y + v),
        "-" => (x - u, y - v),
        "*" => mul((x, y), (u, v)),
        "/" => {
            ensure!(u != 0. || v != 0., "复数除零");
            if u.abs() >= v.abs() {
                let ratio = v / u;
                let den = u + v * ratio;
                ((x + y * ratio) / den, (y - x * ratio) / den)
            } else {
                let ratio = u / v;
                let den = u * ratio + v;
                ((x * ratio + y) / den, (y * ratio - x) / den)
            }
        }
        "**" => {
            let mut n = exponent(&b)?;
            let mut factor = (x, y);
            let mut result = (1., 0.);
            while n > 0 {
                if n & 1 != 0 {
                    result = mul(result, factor);
                }
                n >>= 1;
                if n > 0 {
                    factor = mul(factor, factor);
                }
            }
            ensure!(
                !x.is_finite() || !y.is_finite() || result.0.is_finite() && result.1.is_finite(),
                "复数幂运算结果溢出"
            );
            result
        }
        _ => bail!("复数不支持整除或取模"),
    };
    Ok(Val::Complex(r, i))
}

// CPython 3.12 sum on Windows uses a 32-bit C long but a 64-bit running
// integer. The float fast path accumulates compensation for float terms only.
fn python_sum(items: Vec<Val>, mut total: Val) -> Result<Val> {
    let mut items = items.into_iter();
    if let Val::Int(ref n) = total
        && let Some(initial) = n.to_i32()
    {
        let mut int_sum = initial as i64;
        loop {
            let Some(item) = items.next() else {
                return Ok(Val::Int(int_sum.into()));
            };
            if let Some(next) = item
                .integer()
                .and_then(|i| i.to_i32())
                .and_then(|i| int_sum.checked_add(i as i64))
            {
                int_sum = next;
            } else {
                total = Val::Int(int_sum.into()).binary("+", item)?;
                break;
            }
        }
    }
    if let Val::Float(mut sum) = total {
        let mut compensation: f64 = 0.;
        let finish = |sum, comp: f64| {
            Val::Float(if comp != 0. && comp.is_finite() {
                sum + comp
            } else {
                sum
            })
        };
        loop {
            let Some(item) = items.next() else {
                return Ok(finish(sum, compensation));
            };
            if let Val::Float(x) = item {
                let next = sum + x;
                compensation += if sum.abs() >= x.abs() {
                    (sum - next) + x
                } else {
                    (x - next) + sum
                };
                sum = next;
            } else if let Some(n) = item.integer().and_then(|i| i.to_i32()) {
                sum += f64::from(n);
            } else {
                total = finish(sum, compensation).binary("+", item)?;
                break;
            }
        }
    }
    items.try_fold(total, |a, b| a.binary("+", b))
}

pub(super) fn builtin(name: &str, mut args: Vec<Val>) -> Result<Val> {
    let cnt = args.len();
    ensure!(
        cnt > 0
            && (!matches!(name, "abs" | "any" | "all") || cnt == 1)
            && (name != "sum" || cnt <= 2),
        "{name}参数数量错误"
    );
    if name == "abs" {
        return Ok(match args.pop().unwrap() {
            Val::Complex(r, i) => {
                let result = r.hypot(i);
                ensure!(
                    !r.is_finite() || !i.is_finite() || result.is_finite(),
                    "复数绝对值溢出"
                );
                Val::Float(result)
            }
            Val::Float(x) => Val::Float(x.abs()),
            x => Val::Int(x.integer().context("abs需要数字")?.abs()),
        });
    }
    if name == "sum" {
        let start = if cnt == 2 {
            args.pop().unwrap()
        } else {
            Val::Int(0.into())
        };
        let items = args.pop().unwrap().into_items()?;
        ensure!(
            !matches!(start, Val::Str(_) | Val::Bytes(_)),
            "sum起始值不能是str或bytes"
        );
        return python_sum(items, start);
    }
    let items = if cnt == 1 {
        args.pop().unwrap().into_items()?
    } else {
        args
    };
    if name == "any" {
        return Ok(Val::Bool(items.iter().any(Val::truthy)));
    }
    if name == "all" {
        return Ok(Val::Bool(items.iter().all(Val::truthy)));
    }
    let mut values = items.into_iter();
    let mut best = values
        .next()
        .with_context(|| format!("{name}不能使用空序列"))?;
    for item in values {
        if item.compare(&best)? == Some(if name == "max" { Greater } else { Less }) {
            best = item;
        }
    }
    Ok(best)
}
