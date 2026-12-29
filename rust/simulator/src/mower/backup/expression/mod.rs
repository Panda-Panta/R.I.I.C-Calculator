//! Rust implementation of the Mower expression allowlist. Disallowed syntax
//! fails compilation. Evaluation failures affect only one condition at a time.
mod format;
mod lexer;
mod literals;
mod parser;
mod query;
#[cfg(test)]
mod tests;
mod values;

use crate::{Set, Value, World, mower::data::Data};
use anyhow::{Result, anyhow};
use values::{Val, builtin};

#[derive(Default, Clone, Copy, Debug)]
pub(super) struct Flags {
    pub inventory: bool,
    pub product: bool,
    pub facility: bool,
    pub mood: bool,
    pub maintenance: bool,
    pub mastery: bool,
    pub crafting: bool,
    pub operators_only: bool,
}

impl Flags {
    pub fn observed(self) -> bool {
        self.inventory || self.product || self.facility
    }
    pub fn include(&mut self, other: Self) {
        self.inventory |= other.inventory;
        self.product |= other.product;
        self.facility |= other.facility;
        self.mood |= other.mood;
        self.maintenance |= other.maintenance;
        self.mastery |= other.mastery;
        self.crafting |= other.crafting;
        self.operators_only &= other.operators_only;
    }
}

#[derive(Debug, Clone)]
enum Ast {
    Value(Val),
    Worker {
        key: usize,
        static_id: Option<String>,
        attr: String,
        args: Vec<usize>,
        invalid: bool,
    },
    Query(String, Vec<usize>),
    Maintenance(Vec<usize>),
    Party,
    List(Vec<usize>),
    Index(usize, usize),
    Call(String, Vec<usize>),
    Binary(usize, String, usize),
    Negative(usize),
    Comparison(Vec<usize>, Vec<String>),
    Not(usize, bool),
    Logical(Vec<usize>, bool),
    Conditional(usize, usize, usize),
}

#[derive(Clone, Debug)]
pub(super) struct Expression {
    ast: Vec<Ast>,
    root: usize,
    pub names: Set,
    pub flags: Flags,
}

struct Context<'a> {
    world: &'a World,
    data: Option<&'a Data>,
    time: f64,
}

impl Expression {
    pub fn compile(source: &Value) -> Result<Self> {
        parser::parse(source).map_err(|e| anyhow!("副表：{e}"))
    }
    pub fn evaluate(&self, w: &World, data: Option<&Data>, time: f64) -> Result<bool> {
        self.eval(
            self.root,
            &Context {
                world: w,
                data,
                time,
            },
        )
        .map(|v| v.truthy())
        .map_err(|e| anyhow!("副表：{e}"))
    }
    fn eval(&self, id: usize, c: &Context<'_>) -> Result<Val> {
        let get = |id| self.eval(id, c);
        let args = |items: &[usize]| items.iter().copied().map(get).collect::<Result<Vec<_>>>();
        Ok(match &self.ast[id] {
            Ast::Value(v) => v.clone(),
            Ast::List(items) => Val::List(args(items)?),
            Ast::Call(name, items) => builtin(name, args(items)?)?,
            Ast::Query(name, items) => c.query(name, args(items)?)?,
            Ast::Maintenance(items) => {
                c.maintenance(args(&items[..items.len().min(2)])?, items.len())?
            }
            Ast::Party => c.party(),
            Ast::Worker {
                key,
                static_id,
                attr,
                args: items,
                invalid,
            } => {
                let selected = get(*key)?;
                for item in items {
                    get(*item)?;
                }
                c.worker(
                    selected,
                    static_id.as_deref(),
                    attr,
                    *invalid || !items.is_empty(),
                )?
            }
            Ast::Index(a, b) => get(*a)?.index(&get(*b)?)?,
            Ast::Negative(a) => get(*a)?.negative()?,
            Ast::Binary(a, op, b) => get(*a)?.binary(op, get(*b)?)?,
            Ast::Not(a, invert) => Val::Bool(get(*a)?.truthy() != *invert),
            Ast::Logical(items, or) => {
                let mut value = Val::Bool(false);
                for item in items {
                    value = get(*item)?;
                    if value.truthy() == *or {
                        break;
                    }
                }
                value
            }
            Ast::Conditional(body, cond, other) => {
                get(if get(*cond)?.truthy() { *body } else { *other })?
            }
            Ast::Comparison(items, ops) => {
                let mut left = get(items[0])?;
                for (op, id) in ops.iter().zip(&items[1..]) {
                    let right = get(*id)?;
                    if !left.test(op, &right)? {
                        return Ok(Val::Bool(false));
                    }
                    left = right;
                }
                Val::Bool(true)
            }
        })
    }
}
