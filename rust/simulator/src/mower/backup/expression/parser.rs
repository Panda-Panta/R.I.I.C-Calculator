//! Construct a bounded, index-based tree. Only fold small metadata used to
//! identify operator dependencies. Runtime errors in skipped branches stay inert.
use super::{
    Ast, Expression, Flags,
    lexer::{self, Token},
    values::Val,
};
use crate::{
    Set, Value,
    catalog::{all, resolve_operator_char_id},
};
use anyhow::{Context, Result, bail, ensure};
use num_bigint::BigInt;
use num_traits::ToPrimitive;

#[derive(Default)]
struct Info {
    nodes: usize,
    bits: Option<usize>,
    constant: Option<Val>,
    literal: Option<BigInt>,
    integer_constant: bool,
}

struct Parser {
    tokens: Vec<Token>,
    at: usize,
    depth: usize,
    names: Set,
    keys_static: bool,
    ast: Vec<Ast>,
    info: Vec<Info>,
}

pub(super) fn parse(source: &Value) -> Result<Expression> {
    let tokens = lexer::tokenize(source)?;
    let mut flags = Flags::default();
    let mut worker = false;
    let mut extra = false;
    for token in &tokens {
        match token {
            Token::Query(name) => {
                extra = true;
                match &**name {
                    "inventory_count" => flags.inventory = true,
                    "facility_product"
                    | "facility_product_count"
                    | "facility_product_type_count" => flags.product = true,
                    "facility_type" | "facility_operator_count" => flags.facility = true,
                    "facility_has_mastery_plan"
                    | "facility_is_training"
                    | "facility_is_protected" => flags.mastery = true,
                    "facility_has_crafting_plan" => flags.crafting = true,
                    "group_min_mood" | "group_max_mood" => flags.mood = true,
                    _ => {}
                }
            }
            Token::External(name) => {
                extra = true;
                flags.maintenance |= name == "major_maintenance_remaining_hours";
            }
            Token::Worker => worker = true,
            Token::Attribute(name) if name == "current_mood" => flags.mood = true,
            _ => {}
        }
    }
    let mut parser = Parser {
        tokens,
        at: 0,
        depth: 0,
        names: Set::default(),
        keys_static: true,
        ast: vec![],
        info: vec![],
    };
    if parser.tokens.is_empty() {
        parser.tokens.push(Token::Literal(Val::Bool(false)));
    }
    let root = parser.expression(1)?;
    ensure!(
        parser.at == parser.tokens.len(),
        "条件存在未解析内容 {}",
        parser.describe()
    );
    flags.operators_only = worker && !extra && parser.keys_static;
    Ok(Expression {
        ast: parser.ast,
        root,
        names: parser.names,
        flags,
    })
}

impl Parser {
    fn describe(&self) -> String {
        match self.tokens.get(self.at) {
            Some(
                Token::Operator(s)
                | Token::Alias(s)
                | Token::Attribute(s)
                | Token::Query(s)
                | Token::External(s),
            ) => s.clone(),
            Some(Token::Worker) => "op_data.operators".into(),
            Some(Token::Literal(value)) => format!("{value:?}"),
            None => "空操作数".into(),
        }
    }
    fn peek(&self) -> &str {
        match self.tokens.get(self.at) {
            Some(Token::Operator(op)) => op,
            _ => "",
        }
    }
    fn take(&mut self, op: &str) -> bool {
        if self.peek() != op {
            false
        } else {
            self.at += 1;
            true
        }
    }
    fn push(&mut self, ast: Ast, info: Info) -> Result<usize> {
        // Count ast.Expression as one additional node.
        ensure!(info.nodes < 128, "条件表达式过于复杂");
        let index = self.ast.len();
        self.info.push(info);
        self.ast.push(ast);
        Ok(index)
    }
    fn node_sum(&self, items: &[usize]) -> usize {
        items.iter().map(|i| self.info[*i].nodes).sum()
    }
    fn args(&mut self, name: &str) -> Result<Vec<usize>> {
        ensure!(self.take("("), "{name} 缺少参数括号");
        let mut items = vec![];
        if self.take(")") {
            return Ok(items);
        }
        loop {
            ensure!(items.len() < 128, "函数参数超过限制");
            items.push(self.expression(1)?);
            if !self.take(",") || self.peek() == ")" {
                break;
            }
        }
        ensure!(self.take(")"), "{name} 参数括号不完整");
        Ok(items)
    }
    fn aggregate(&mut self, name: String) -> Result<usize> {
        let args = self.args(&name)?;
        let bits = match (name.as_str(), args.len()) {
            ("any" | "all", 1) => Some(1),
            ("abs", 1) => self.info[args[0]].bits,
            ("max" | "min", 2..) => self.max_width(&args),
            ("sum", 1) => {
                if let Ast::List(items) = &self.ast[args[0]] {
                    self.max_width(items).map(|n| {
                        n + items
                            .len()
                            .saturating_sub(1)
                            .checked_ilog2()
                            .map_or(0, |v| 1 + v as usize)
                    })
                } else {
                    None
                }
            }
            _ => None,
        };
        let nodes = 3 + self.node_sum(&args);
        self.push(
            Ast::Call(name, args),
            Info {
                nodes,
                bits,
                ..Info::default()
            },
        )
    }
    fn max_width(&self, items: &[usize]) -> Option<usize> {
        items
            .iter()
            .try_fold(1usize, |n, i| Some(n.max(self.info[*i].bits?)))
    }
    fn list(&mut self) -> Result<usize> {
        let mut items = vec![];
        if !self.take("]") {
            loop {
                ensure!(items.len() < 128, "条件列表超过限制");
                items.push(self.expression(1)?);
                if !self.take(",") || self.peek() == "]" {
                    break;
                }
            }
            ensure!(self.take("]"), "条件列表不完整");
        }
        let nodes = 2 + self.node_sum(&items);
        let constant = items
            .iter()
            .map(|i| self.info[*i].constant.clone())
            .collect::<Option<Vec<_>>>()
            .map(Val::List);
        self.push(
            Ast::List(items),
            Info {
                nodes,
                constant,
                ..Info::default()
            },
        )
    }
    fn worker(&mut self) -> Result<usize> {
        ensure!(self.take("["), "干员查询缺少下标");
        let before = self.at;
        let key = self.expression(1)?;
        let mut register = |s: &str| {
            let id = resolve_operator_char_id(s);
            if !all().contains_key(id) {
                return None;
            }
            self.names.insert(id.into());
            Some(id.to_owned())
        };
        for token in &self.tokens[before..self.at] {
            if let Token::Literal(Val::Str(s)) | Token::Alias(s) = token {
                register(s);
            }
        }
        let static_id = match &self.info[key].constant {
            Some(Val::Str(s)) => register(s),
            _ => None,
        };
        self.keys_static &= static_id.is_some();
        ensure!(self.take("]"), "干员下标不完整");
        let Some(Token::Attribute(attribute)) = self.tokens.get(self.at) else {
            bail!("原生安全模型不支持干员属性 {}", self.describe())
        };
        let attr = attribute.clone();
        ensure!(
            matches!(
                &*attr,
                "current_room" | "current_index" | "is_resting" | "is_working" | "current_mood"
            ),
            "原生安全模型不支持干员属性 {attr}"
        );
        self.at += 1;
        let property = matches!(&*attr, "current_room" | "current_index");
        let called = self.peek() == "(";
        ensure!(property || called, "干员观测方法需要调用括号");
        let args = if called { self.args(&attr)? } else { vec![] };
        let nodes = 8 + self.info[key].nodes + usize::from(called) + self.node_sum(&args);
        let bits = (attr == "current_mood").then_some(64);
        self.push(
            Ast::Worker {
                key,
                static_id,
                attr,
                invalid: property && called,
                args,
            },
            Info {
                nodes,
                bits,
                ..Info::default()
            },
        )
    }
    fn primary(&mut self) -> Result<usize> {
        self.depth += 1;
        ensure!(self.depth <= 201, "条件嵌套超过限制");
        let t = self
            .tokens
            .get(self.at)
            .cloned()
            .context("不支持的条件 空操作数")?;
        self.at += 1;
        let id = match t {
            Token::Operator(op) if op == "(" => {
                ensure!(!self.take(")"), "原生安全模型不支持Tuple");
                let id = self.expression(1)?;
                ensure!(self.take(")"), "条件括号不完整");
                id
            }
            Token::Operator(op) if op == "[" => self.list()?,
            Token::Operator(name) if lexer::builtin(&name) => self.aggregate(name)?,
            Token::Literal(v) => {
                let literal = v.integer();
                let info = Info {
                    nodes: 1,
                    bits: v.bits(),
                    integer_constant: literal.is_some(),
                    literal,
                    constant: Some(v.clone()),
                };
                self.push(Ast::Value(v), info)?
            }
            Token::Alias(s) => {
                let v = Val::Str(s);
                self.push(
                    Ast::Value(v.clone()),
                    Info {
                        nodes: 2,
                        constant: Some(v),
                        ..Info::default()
                    },
                )?
            }
            Token::Query(name) => {
                let args = self.args(&name)?;
                let bits = matches!(
                    &*name,
                    "inventory_count"
                        | "facility_operator_count"
                        | "facility_product_count"
                        | "facility_product_type_count"
                        | "group_min_mood"
                        | "group_max_mood"
                )
                .then_some(64);
                let nodes = 5 + self.node_sum(&args);
                self.push(
                    Ast::Query(name, args),
                    Info {
                        nodes,
                        bits,
                        ..Info::default()
                    },
                )?
            }
            Token::External(s) if s == "party_time" => self.push(
                Ast::Party,
                Info {
                    nodes: 4,
                    ..Info::default()
                },
            )?,
            Token::External(s) => {
                let args = self.args(&s)?;
                let nodes = 5 + self.node_sum(&args);
                self.push(
                    Ast::Maintenance(args),
                    Info {
                        nodes,
                        bits: Some(64),
                        ..Info::default()
                    },
                )?
            }
            Token::Worker => self.worker()?,
            _ => {
                self.at -= 1;
                bail!("不支持的条件 {}", self.describe())
            }
        };
        self.depth -= 1;
        Ok(id)
    }
    fn index(&mut self, container: usize) -> Result<usize> {
        self.at += 1;
        let idx = self.expression(1)?;
        ensure!(self.take("]"), "索引括号不完整或包含不支持的Slice");
        let (a, b) = (&self.info[container], &self.info[idx]);
        let constant = match (&a.constant, &b.constant) {
            (Some(target), Some(key))
                if target.len().is_some_and(|n| n <= 512)
                    && key
                        .integer()
                        .and_then(|n| n.to_i32())
                        .is_some_and(|n| (-512..=512).contains(&n)) =>
            {
                target.index(key).ok()
            }
            _ => None,
        };
        self.push(
            Ast::Index(container, idx),
            Info {
                nodes: a.nodes + b.nodes + 2,
                constant,
                ..Info::default()
            },
        )
    }
    fn binary(&mut self, left: usize, op: String, right: usize) -> Result<usize> {
        let (a, b) = (&self.info[left], &self.info[right]);
        let pow = if op == "**" {
            b.literal
                .as_ref()
                .and_then(|n| n.to_usize())
                .filter(|n| *n <= 64)
                .context("幂运算指数必须是0到64的整数常量")?
        } else {
            0
        };
        let bits = a.bits.zip(b.bits).map(|(x, y)| match op.as_str() {
            "**" => (x * pow).max(1),
            "*" => x + y,
            "+" | "-" => x.max(y) + 1,
            _ => x.max(y),
        });
        if op == "*" {
            ensure!(
                bits.context("乘法仅支持数值表达式")? <= 4096,
                "乘法结果过大"
            );
        }
        if op == "**" {
            ensure!(bits.is_some_and(|n| n <= 4096), "幂运算结果过大");
        }
        let constant = match (&a.constant, &b.constant) {
            (Some(Val::Str(a)), Some(Val::Str(b)))
                if op == "+" && a.chars().count() + b.chars().count() <= 512 =>
            {
                Some(Val::Str(format!("{a}{b}")))
            }
            _ => None,
        };
        let info = Info {
            nodes: a.nodes + b.nodes + 2,
            bits,
            constant,
            ..Info::default()
        };
        self.push(Ast::Binary(left, op, right), info)
    }

    fn conditional(&mut self, body: usize) -> Result<usize> {
        self.at += 1;
        let condition = self.expression(2)?;
        ensure!(self.take("else"), "条件表达式缺少else");
        let other = self.expression(1)?;
        let (a, c, b) = (&self.info[body], &self.info[condition], &self.info[other]);
        let info = Info {
            nodes: a.nodes + b.nodes + c.nodes + 1,
            bits: a.bits.zip(b.bits).map(|(x, y)| x.max(y)),
            constant: c.constant.as_ref().and_then(|v| {
                if v.truthy() {
                    a.constant.clone()
                } else {
                    b.constant.clone()
                }
            }),
            ..Info::default()
        };
        self.push(Ast::Conditional(body, condition, other), info)
    }
    fn logical(&mut self, first: usize, or: bool) -> Result<usize> {
        let mut items = vec![first];
        while self.take(if or { "or" } else { "and" }) {
            items.push(self.expression(if or { 3 } else { 4 })?);
        }
        let mut constant = None;
        for i in &items {
            constant = self.info[*i].constant.clone();
            if constant.as_ref().is_none_or(|v| v.truthy() == or) {
                break;
            }
        }
        let info = Info {
            nodes: 2 + self.node_sum(&items),
            bits: Some(1),
            constant,
            ..Info::default()
        };
        self.push(Ast::Logical(items, or), info)
    }

    fn comparison(&mut self, first: usize) -> Result<usize> {
        let mut items = vec![first];
        let mut ops = vec![];
        while matches!(
            self.peek(),
            "==" | "!=" | "<" | "<=" | ">" | ">=" | "is" | "in" | "not"
        ) {
            let mut op = self.peek().to_owned();
            self.at += 1;
            if op == "is" && self.take("not") {
                op = "is not".into();
            } else if op == "not" {
                ensure!(self.take("in"), "not 后缺少 in");
                op = "not in".into();
            }
            ops.push(op);
            items.push(self.expression(6)?);
        }
        let mut constant = None;
        if items.iter().all(|id| self.info[*id].constant.is_some()) {
            for (pair, op) in items.windows(2).zip(&ops) {
                let left = self.info[pair[0]].constant.as_ref().unwrap();
                let right = self.info[pair[1]].constant.as_ref().unwrap();
                constant = left.test(op, right).ok().map(Val::Bool);
                if constant != Some(Val::Bool(true)) {
                    break;
                }
            }
        }
        let info = Info {
            nodes: 1 + ops.len() + self.node_sum(&items),
            bits: Some(1),
            constant,
            ..Info::default()
        };
        self.push(Ast::Comparison(items, ops), info)
    }

    fn not(&mut self) -> Result<usize> {
        let mut count = 0;
        while self.take("not") {
            count += 1;
        }
        let arg = self.expression(5)?;
        let v = &self.info[arg];
        let invert = count % 2 != 0;
        let info = Info {
            nodes: v.nodes + 2 * count,
            bits: v.bits,
            constant: v.constant.as_ref().map(|x| Val::Bool(x.truthy() != invert)),
            ..Info::default()
        };
        self.push(Ast::Not(arg, invert), info)
    }

    fn negative(&mut self) -> Result<usize> {
        let mut count = 0;
        while self.take("-") {
            count += 1;
        }
        let mut id = self.expression(8)?;
        for _ in 0..count {
            let arg = &self.info[id];
            let constant = arg
                .constant
                .as_ref()
                .filter(|v| v.numeric())
                .and_then(|v| v.clone().negative().ok());
            let info = Info {
                nodes: 2 + arg.nodes,
                bits: arg.bits,
                constant,
                literal: if arg.integer_constant {
                    arg.literal.as_ref().map(|n| -n)
                } else {
                    None
                },
                integer_constant: false,
            };
            id = self.push(Ast::Negative(id), info)?;
        }
        Ok(id)
    }

    /// Binding powers in ascending order: conditional, or, and, not, compare,
    /// sum, product, unary minus, power, subscript.
    fn expression(&mut self, min: u8) -> Result<usize> {
        let mut left = match self.peek() {
            "not" if min <= 4 => self.not()?,
            "+" => bail!("原生安全模型不支持UAdd"),
            "-" if min <= 8 => self.negative()?,
            _ => self.primary()?,
        };
        loop {
            let bp = match self.peek() {
                "if" => 1,
                "or" => 2,
                "and" => 3,
                "==" | "!=" | "<" | "<=" | ">" | ">=" | "is" | "in" | "not" => 5,
                "+" | "-" => 6,
                "*" | "/" | "//" | "%" => 7,
                "**" => 9,
                "[" => 10,
                _ => break,
            };
            if bp < min {
                break;
            }
            left = match bp {
                1 => self.conditional(left)?,
                2 | 3 => self.logical(left, bp == 2)?,
                5 => self.comparison(left)?,
                10 => self.index(left)?,
                _ => {
                    let op = self.peek().to_owned();
                    self.at += 1;
                    let right = self.expression(if bp == 9 { 8 } else { bp + 1 })?;
                    self.binary(left, op, right)?
                }
            };
        }
        Ok(left)
    }
}
