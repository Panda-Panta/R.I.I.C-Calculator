//! Mower ae9fc322 first renders LogicExpression and FunctionExpression as a
//! single string. Fields such as operator=">4" are legal fragment boundaries.
use super::{literals, values::Val};
use crate::Value;
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Token {
    Operator(String),
    Literal(Val),
    Alias(String),
    Worker,
    Attribute(String),
    Query(String),
    External(String),
}

pub(super) fn builtin(s: &str) -> bool {
    matches!(s, "max" | "min" | "abs" | "any" | "all" | "sum")
}

pub(super) fn room(s: &str) -> bool {
    matches!(
        s.as_bytes(),
        [b'r', b'o', b'o', b'm', b'_', b'1'..=b'3', b'_', b'1'..=b'3']
            | [
                b'd',
                b'o',
                b'r',
                b'm',
                b'i',
                b't',
                b'o',
                b'r',
                b'y',
                b'_',
                b'1'..=b'4'
            ]
            | [b'g', b'a', b'm', b'i', b'n', b'g', b'_', b'1'..=b'3']
    ) || matches!(
        s,
        "central" | "meeting" | "factory" | "contact" | "train" | "recycle"
    )
}

pub(super) fn product(s: &str) -> bool {
    matches!(
        s,
        "gold" | "exp3" | "orirock" | "orirock_device" | "lmd" | "orundum"
    )
}

fn number_text(n: &serde_json::Number) -> String {
    // JSON numbers enter the original serializer as binary64.
    let v = n.as_f64().unwrap();
    if v == 0. {
        return "0".into();
    }
    if (1e-6..1e21).contains(&v.abs()) {
        return v.to_string();
    }
    let s = format!("{v:e}");
    if v.abs() >= 1e21 {
        s.replace('e', "e+")
    } else {
        s
    }
}

fn render(node: &Value, depth: usize, budget: &mut usize) -> Result<String> {
    *budget += 1;
    ensure!(depth <= 256 && *budget <= 1024, "条件树超过限制");
    let text = match node {
        Value::Bool(b) => if *b { "True" } else { "False" }.into(),
        Value::Number(n) => number_text(n),
        Value::String(s) => s.clone(),
        Value::Object(obj) if obj.contains_key("function") => {
            let name = node["function"]
                .as_str()
                .filter(|s| builtin(s))
                .context("不支持的副表函数")?;
            let args = node["args"]
                .as_array()
                .filter(|v| !v.is_empty())
                .context("函数条件需要参数")?;
            ensure!(args.len() <= 128, "函数参数超过限制");
            ensure!(name != "abs" || args.len() == 1, "abs 条件只接受一项参数");
            let joined = args
                .iter()
                .map(|arg| render(arg, depth + 1, budget))
                .collect::<Result<Vec<_>>>()?
                .join(", ");
            if matches!(name, "sum" | "any" | "all")
                || matches!(name, "max" | "min") && args.len() == 1
            {
                format!("{name}([{joined}])")
            } else {
                format!("{name}({joined})")
            }
        }
        Value::Object(_) => {
            let keys = ["left", "operator", "right"];
            if keys.iter().all(|k| {
                node[*k].is_null() || node[*k].as_str().is_some_and(|s| s.trim().is_empty())
            }) {
                "False".into()
            } else {
                let empty = Value::String(String::new());
                let mut fields = vec![];
                for key in keys {
                    let value = &node[key];
                    fields.push(render(
                        if value.is_null() { &empty } else { value },
                        depth + 1,
                        budget,
                    )?);
                }
                format!("({})", fields.join(" "))
            }
        }
        _ => bail!("条件必须为表达式树"),
    };
    ensure!(text.chars().count() <= 2048, "条件文本超过限制");
    Ok(text)
}

fn word(s: &str) -> &str {
    let n = s
        .bytes()
        .take_while(|b| *b == b'_' || b.is_ascii_alphanumeric())
        .count();
    &s[..n]
}

fn token(rest: &str) -> Result<(Token, usize)> {
    static NUM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:0[xX]_?[0-9a-fA-F](?:_?[0-9a-fA-F])*|0[oO]_?[0-7](?:_?[0-7])*|0[bB]_?[01](?:_?[01])*|(?:[0-9](?:_?[0-9])*(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.[0-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)?[jJ]?)"
    ).unwrap()
    });
    if let Some((literal, len)) = literals::quoted(rest)? {
        return Ok((Token::Literal(literal), len));
    }
    if let Some(m) = NUM.find(rest) {
        return Ok((Token::Literal(literals::number(m.as_str())?), m.end()));
    }
    if let Some(body) = rest.strip_prefix('.') {
        let tail = body.trim_start();
        let name = word(tail);
        if !name.is_empty() && !name.as_bytes()[0].is_ascii_digit() {
            return Ok((
                Token::Attribute(name.into()),
                rest.len() - tail.len() + name.len(),
            ));
        }
    }
    if let Some(body) = rest
        .strip_prefix("op_data")
        .and_then(|s| s.trim_start().strip_prefix('.'))
    {
        let tail = body.trim_start();
        let member = word(tail);
        let token = match member {
            "operators" => Some(Token::Worker),
            "party_time" | "major_maintenance_remaining_hours" => {
                Some(Token::External(member.into()))
            }
            "group_min_mood"
            | "group_max_mood"
            | "facility_has_crafting_plan"
            | "facility_has_mastery_plan"
            | "facility_is_training"
            | "facility_is_protected"
            | "inventory_count"
            | "facility_product_count"
            | "facility_product_type_count"
            | "facility_product"
            | "facility_type"
            | "facility_operator_count" => Some(Token::Query(member.into())),
            _ => None,
        };
        if let Some(token) = token {
            return Ok((token, rest.len() - tail.len() + member.len()));
        }
    }
    let w = word(rest);
    match w {
        "True" | "False" => return Ok((Token::Literal(Val::Bool(w == "True")), w.len())),
        "None" => return Ok((Token::Literal(Val::Null), w.len())),
        "and" | "or" | "not" | "is" | "in" | "if" | "else" => {
            return Ok((Token::Operator(w.into()), w.len()));
        }
        _ if builtin(w) => return Ok((Token::Operator(w.into()), w.len())),
        _ if room(w) || product(w) || matches!(w, "manufacture" | "trade" | "power") => {
            return Ok((Token::Alias(w.into()), w.len()));
        }
        _ => {}
    }
    for op in [
        "==", "!=", "<=", ">=", "//", "**", "<", ">", "+", "-", "*", "/", "%", "(", ")", ",", "[",
        "]",
    ] {
        if rest.starts_with(op) {
            return Ok((Token::Operator(op.into()), op.len()));
        }
    }
    bail!(
        "不支持的条件 {}",
        rest.chars().take(120).collect::<String>()
    )
}

pub(super) fn tokenize(source: &Value) -> Result<Vec<Token>> {
    let text = render(source, 0, &mut 0)?;
    ensure!(!text.contains('\0'), "条件文本包含不允许的空字符");
    let mut tokens = Vec::new();
    let mut rest = text.trim();
    while !rest.is_empty() {
        if rest.starts_with('#') {
            rest = rest.split_once('\n').map_or("", |(_, s)| s.trim_start());
            continue;
        }
        if let Some(tail) = rest
            .strip_prefix("\\\n")
            .or_else(|| rest.strip_prefix("\\\r\n"))
        {
            rest = tail.trim_start();
            continue;
        }
        ensure!(tokens.len() < 1024, "条件文本超过限制");
        let (t, n) = token(rest)?;
        rest = rest[n..].trim_start();
        if matches!(t, Token::Literal(Val::Str(_) | Val::Bytes(_)))
            && matches!(
                tokens.last(),
                Some(Token::Literal(Val::Str(_) | Val::Bytes(_)))
            )
        {
            let (Some(Token::Literal(a)), Token::Literal(b)) = (tokens.pop(), t) else {
                unreachable!()
            };
            let merged = a.binary("+", b)?;
            ensure!(merged.len().unwrap() <= 512, "字符串常量过长");
            tokens.push(Token::Literal(merged));
        } else {
            tokens.push(t);
        }
    }
    Ok(tokens)
}
