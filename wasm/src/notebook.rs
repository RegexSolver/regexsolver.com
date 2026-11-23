//! The notebook demo's engine: parses a notebook (one term per line, written
//! in a subset of Rust), runs it, and answers the page's analyses of a line.
//!
//! Every request carries the whole notebook. The page may terminate the worker
//! at any time (`site/src/lib/engine.ts`), so nothing lives only here: the
//! terms built for a line are kept in a small cache keyed by the line's
//! expression and its dependencies' keys, and an emptied cache only means
//! rebuilding them.
//!
//! The grammar, the operations and the Rust each line becomes all live here,
//! so an operation added to [`OPERATIONS`] reaches the page's autocomplete,
//! the notebook and its Rust program at once.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    ops::Bound,
};

use regexsolver::{Term, cardinality::Cardinality, error::EngineError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

use crate::{Failure, convert, describe, generation_options, profile};

/// How many line terms the cache keeps, oldest dropped first.
const CACHE_SIZE: usize = 64;

/// The arguments an operation takes.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Shape {
    /// `()`
    Nothing,
    /// `(&b)`
    One,
    /// `([&b, &c])`
    Many,
    /// `(2..=3)`
    Range,
}

impl Shape {
    fn signature(self) -> &'static str {
        match self {
            Shape::Nothing => "()",
            Shape::One => "(&b)",
            Shape::Many => "([&b, …])",
            Shape::Range => "(min..=max)",
        }
    }
}

/// A [`Term`] method that returns a term.
#[derive(Debug, PartialEq, Eq)]
struct Operation {
    name: &'static str,
    shape: Shape,
    doc: &'static str,
}

/// The operations a line can call, in the order autocomplete lists them.
const OPERATIONS: &[Operation] = &[
    Operation {
        name: "union",
        shape: Shape::Many,
        doc: "strings in any of the terms",
    },
    Operation {
        name: "intersection",
        shape: Shape::Many,
        doc: "strings in every term",
    },
    Operation {
        name: "difference",
        shape: Shape::One,
        doc: "strings in this term, not in b",
    },
    Operation {
        name: "symmetric_difference",
        shape: Shape::Many,
        doc: "strings in exactly one term",
    },
    Operation {
        name: "complement",
        shape: Shape::Nothing,
        doc: "every string this term rejects",
    },
    Operation {
        name: "concat",
        shape: Shape::Many,
        doc: "this term, then the others",
    },
    Operation {
        name: "repeat",
        shape: Shape::Range,
        doc: "this term, repeated",
    },
    Operation {
        name: "determinize",
        shape: Shape::Nothing,
        doc: "same strings, deterministic automaton",
    },
    Operation {
        name: "minimize",
        shape: Shape::Nothing,
        doc: "same strings, minimal automaton",
    },
];

fn apply(
    operation: &Operation,
    receiver: &Term,
    terms: &[Term],
    range: (Bound<u32>, Bound<u32>),
) -> Result<Term, EngineError> {
    match operation.name {
        "union" => receiver.union(terms),
        "intersection" => receiver.intersection(terms),
        "difference" => receiver.difference(&terms[0]),
        "symmetric_difference" => receiver.symmetric_difference(terms),
        "complement" => receiver.complement(),
        "concat" => receiver.concat(terms),
        "repeat" => receiver.repeat(range),
        "determinize" => receiver.determinize(),
        "minimize" => receiver.minimize(),
        other => unreachable!("`{other}` is in OPERATIONS but not applied"),
    }
}

/// The operations, for the page's autocomplete: `[{name, args, doc, docs}]`,
/// `docs` being the method's page on docs.rs, relative to the crate.
#[wasm_bindgen]
pub fn operations() -> String {
    let list: Vec<Value> = OPERATIONS
        .iter()
        .map(|op| {
            json!({
                "name": op.name,
                "args": op.shape.signature(),
                "doc": op.doc,
                "docs": format!("enum.Term.html#method.{}", op.name),
            })
        })
        .collect();
    serde_json::to_string(&list).expect("operations serialize")
}

// ---- Parsing ---------------------------------------------------------------

/// Byte offsets in a line.
type Span = (usize, usize);

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Ident(String),
    Str(String),
    Int(u32),
    Punct(&'static str),
}

#[derive(Debug, Clone)]
struct Token {
    tok: Tok,
    span: Span,
}

type ParseError = (String, Span);

const PUNCTS: &[&str] = &[
    "..=", "..", "::", "=", ".", "(", ")", "[", "]", "&", ",", "?", ";", ":", "<", ">",
];

fn lex(line: &str) -> Result<Vec<Token>, ParseError> {
    let bytes = line.as_bytes();
    let mut tokens = vec![];
    let mut i = 0;
    while i < line.len() {
        let rest = &line[i..];
        let c = rest.chars().next().expect("not at the end");
        if c.is_whitespace() {
            i += c.len_utf8();
            continue;
        }
        if rest.starts_with("//") {
            break;
        }
        // A raw string: r"…", r#"…"#, …
        if c == 'r' {
            let hashes = rest[1..].bytes().take_while(|&b| b == b'#').count();
            if bytes.get(i + 1 + hashes) == Some(&b'"') {
                let open = i + 2 + hashes;
                let close = format!("\"{}", "#".repeat(hashes));
                let Some(len) = line[open..].find(&close) else {
                    return Err(("This string is never closed.".into(), (i, line.len())));
                };
                let end = open + len + close.len();
                tokens.push(Token {
                    tok: Tok::Str(line[open..open + len].into()),
                    span: (i, end),
                });
                i = end;
                continue;
            }
        }
        if c == '"' {
            let (value, end) = lex_string(line, i)?;
            tokens.push(Token {
                tok: Tok::Str(value),
                span: (i, end),
            });
            i = end;
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let len = rest
                .find(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
                .unwrap_or(rest.len());
            tokens.push(Token {
                tok: Tok::Ident(rest[..len].into()),
                span: (i, i + len),
            });
            i += len;
            continue;
        }
        if c.is_ascii_digit() {
            let len = rest
                .find(|ch: char| !ch.is_ascii_digit())
                .unwrap_or(rest.len());
            let Ok(n) = rest[..len].parse() else {
                return Err(("This number is too large.".into(), (i, i + len)));
            };
            tokens.push(Token {
                tok: Tok::Int(n),
                span: (i, i + len),
            });
            i += len;
            continue;
        }
        let Some(&punct) = PUNCTS.iter().find(|p| rest.starts_with(**p)) else {
            return Err((format!("Unexpected `{c}`."), (i, i + c.len_utf8())));
        };
        tokens.push(Token {
            tok: Tok::Punct(punct),
            span: (i, i + punct.len()),
        });
        i += punct.len();
    }
    Ok(tokens)
}

/// A `"…"` string starting at `start`, with Rust's escapes: its value and the
/// offset after its closing quote.
fn lex_string(line: &str, start: usize) -> Result<(String, usize), ParseError> {
    let mut value = String::new();
    let mut chars = line[start + 1..]
        .char_indices()
        .map(|(k, ch)| (start + 1 + k, ch));
    while let Some((k, ch)) = chars.next() {
        match ch {
            '"' => return Ok((value, k + 1)),
            '\\' => {
                let Some((_, esc)) = chars.next() else { break };
                match esc {
                    '\\' => value.push('\\'),
                    '"' => value.push('"'),
                    '\'' => value.push('\''),
                    'n' => value.push('\n'),
                    't' => value.push('\t'),
                    'r' => value.push('\r'),
                    '0' => value.push('\0'),
                    'u' => {
                        let rest = &line[k + 2..];
                        let code = rest
                            .strip_prefix('{')
                            .and_then(|r| r.split_once('}'))
                            .and_then(|(hex, _)| u32::from_str_radix(hex, 16).ok())
                            .and_then(char::from_u32);
                        let Some(code) = code else {
                            return Err(("Write a code point as \\u{…}.".into(), (k, k + 2)));
                        };
                        value.push(code);
                        let close = rest.find('}').expect("checked above");
                        for _ in 0..=close {
                            chars.next();
                        }
                    }
                    other => {
                        return Err((
                            format!(
                                "`\\{other}` is not a Rust string escape: write the pattern as r\"…\", or double the backslash."
                            ),
                            (k, k + 1 + other.len_utf8()),
                        ));
                    }
                }
            }
            ch => value.push(ch),
        }
    }
    Err(("This string is never closed.".into(), (start, line.len())))
}

#[derive(Debug, Clone)]
enum Expr {
    Pattern {
        pattern: String,
        span: Span,
    },
    Ref {
        name: String,
        span: Span,
    },
    Call {
        receiver: Box<Expr>,
        operation: &'static Operation,
        args: Args,
        span: Span,
    },
}

#[derive(Debug, Clone)]
enum Args {
    Terms(Vec<Expr>),
    Range(Bound<u32>, Bound<u32>),
}

impl Expr {
    fn span(&self) -> Span {
        match self {
            Expr::Pattern { span, .. } | Expr::Ref { span, .. } | Expr::Call { span, .. } => *span,
        }
    }

    /// The lines this expression reads, each once, in reading order.
    fn refs<'a>(&'a self, out: &mut Vec<(&'a str, Span)>) {
        match self {
            Expr::Pattern { .. } => {}
            Expr::Ref { name, span } => {
                if !out.iter().any(|(n, _)| n == name) {
                    out.push((name, *span));
                }
            }
            Expr::Call { receiver, args, .. } => {
                receiver.refs(out);
                if let Args::Terms(terms) = args {
                    terms.iter().for_each(|t| t.refs(out));
                }
            }
        }
    }
}

/// One line of the notebook, parsed.
#[derive(Debug)]
struct Line {
    name: String,
    name_span: Span,
    expr: Expr,
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    end: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a Tok> {
        self.tokens.get(self.pos).map(|t| &t.tok)
    }

    fn peek_at(&self, ahead: usize) -> Option<&'a Tok> {
        self.tokens.get(self.pos + ahead).map(|t| &t.tok)
    }

    fn here(&self) -> Span {
        self.tokens
            .get(self.pos)
            .map_or((self.end, self.end), |t| t.span)
    }

    fn last_end(&self) -> usize {
        self.tokens[self.pos - 1].span.1
    }

    fn eat(&mut self, punct: &str) -> bool {
        if matches!(self.peek(), Some(Tok::Punct(p)) if *p == punct) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn eat_ident(&mut self, ident: &str) -> bool {
        if matches!(self.peek(), Some(Tok::Ident(i)) if i == ident) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, punct: &str, what: &str) -> Result<(), ParseError> {
        if self.eat(punct) {
            Ok(())
        } else {
            Err((format!("Expected {what}."), self.here()))
        }
    }

    fn ident(&mut self, what: &str) -> Result<(String, Span), ParseError> {
        match self.peek() {
            Some(Tok::Ident(name)) => {
                let span = self.here();
                self.pos += 1;
                Ok((name.clone(), span))
            }
            _ => Err((format!("Expected {what}."), self.here())),
        }
    }

    fn line(&mut self) -> Result<Line, ParseError> {
        self.eat_ident("let");
        let (name, name_span) = self.ident("a name, as in `a = \"[a-z]+\"`")?;
        if self.eat(":") {
            // `: Term`, `: regexsolver::Term`
            self.ident("a type")?;
            while self.eat("::") {
                self.ident("a type")?;
            }
        }
        self.expect("=", "`=` after the name")?;
        let expr = self.expr()?;
        self.eat(";");
        if self.pos < self.tokens.len() {
            return Err(("Expected the end of the line.".into(), self.here()));
        }
        Ok(Line {
            name,
            name_span,
            expr,
        })
    }

    fn expr(&mut self) -> Result<Expr, ParseError> {
        let mut expr = self.atom()?;
        while self.peek() == Some(&Tok::Punct(".")) {
            let start = expr.span().0;
            self.pos += 1;
            let (method, method_span) = self.ident("an operation after `.`")?;
            let Some(operation) = OPERATIONS.iter().find(|op| op.name == method) else {
                return Err((format!("A term has no operation `{method}`."), method_span));
            };
            self.expect("(", &format!("`(` after `{method}`"))?;
            let args = self.args(operation)?;
            self.expect(")", &format!("`)` to close `{method}(`"))?;
            self.eat("?");
            expr = Expr::Call {
                receiver: Box::new(expr),
                operation,
                args,
                span: (start, self.last_end()),
            };
        }
        Ok(expr)
    }

    fn atom(&mut self) -> Result<Expr, ParseError> {
        let span = self.here();
        match self.peek() {
            Some(Tok::Str(pattern)) => {
                self.pos += 1;
                // `"…".parse()?` and `"…".parse::<Term>()?`
                if self.peek() == Some(&Tok::Punct("."))
                    && matches!(self.peek_at(1), Some(Tok::Ident(i)) if i == "parse")
                {
                    self.pos += 2;
                    if self.eat("::") {
                        self.expect("<", "`<`")?;
                        self.ident("a type")?;
                        while self.eat("::") {
                            self.ident("a type")?;
                        }
                        self.expect(">", "`>`")?;
                    }
                    self.expect("(", "`(`")?;
                    self.expect(")", "`)`")?;
                    self.eat("?");
                }
                Ok(Expr::Pattern {
                    pattern: pattern.clone(),
                    span: (span.0, self.last_end()),
                })
            }
            Some(Tok::Ident(name))
                if name == "Term" && self.peek_at(1) == Some(&Tok::Punct("::")) =>
            {
                // `Term::from_pattern("…")?`
                self.pos += 2;
                if !self.eat_ident("from_pattern") {
                    return Err(("Expected `Term::from_pattern(\"…\")`.".into(), self.here()));
                }
                self.expect("(", "`(`")?;
                let Some(Tok::Str(pattern)) = self.peek() else {
                    return Err(("Expected a pattern string.".into(), self.here()));
                };
                self.pos += 1;
                self.expect(")", "`)`")?;
                self.eat("?");
                Ok(Expr::Pattern {
                    pattern: pattern.clone(),
                    span: (span.0, self.last_end()),
                })
            }
            Some(Tok::Ident(name)) => {
                self.pos += 1;
                Ok(Expr::Ref {
                    name: name.clone(),
                    span,
                })
            }
            Some(Tok::Punct("(")) => {
                self.pos += 1;
                let expr = self.expr()?;
                self.expect(")", "`)`")?;
                Ok(expr)
            }
            _ => Err((
                "Expected a pattern string or the name of a line.".into(),
                span,
            )),
        }
    }

    fn args(&mut self, operation: &Operation) -> Result<Args, ParseError> {
        let name = operation.name;
        match operation.shape {
            Shape::Nothing => Ok(Args::Terms(vec![])),
            Shape::One => {
                if self.peek() == Some(&Tok::Punct("[")) {
                    return Err((format!("`{name}` takes one term: {name}(&b)."), self.here()));
                }
                self.expect("&", &format!("a term, as in {name}(&b)"))?;
                Ok(Args::Terms(vec![self.expr()?]))
            }
            Shape::Many => {
                if !self.eat("[") {
                    return Err((format!("`{name}` takes a list: {name}([&b])."), self.here()));
                }
                let mut terms = vec![];
                loop {
                    if self.eat("]") {
                        break;
                    }
                    self.expect("&", &format!("a term, as in {name}([&b])"))?;
                    terms.push(self.expr()?);
                    if !self.eat(",") {
                        self.expect("]", "`]`")?;
                        break;
                    }
                }
                if terms.is_empty() {
                    return Err((format!("`{name}` needs at least one term."), self.here()));
                }
                Ok(Args::Terms(terms))
            }
            Shape::Range => {
                let int = |p: &mut Self| match p.peek() {
                    Some(Tok::Int(n)) => {
                        p.pos += 1;
                        Some(*n)
                    }
                    _ => None,
                };
                let min = int(self);
                let inclusive = if self.eat("..=") {
                    true
                } else if self.eat("..") {
                    false
                } else {
                    return Err((
                        format!("`{name}` takes a range, as in {name}(2..=3)."),
                        self.here(),
                    ));
                };
                let max = int(self);
                if inclusive && max.is_none() {
                    return Err((
                        "Expected the end of the range after `..=`.".into(),
                        self.here(),
                    ));
                }
                let min = min.map_or(Bound::Unbounded, Bound::Included);
                let max = match max {
                    Some(n) if inclusive => Bound::Included(n),
                    Some(n) => Bound::Excluded(n),
                    None => Bound::Unbounded,
                };
                Ok(Args::Range(min, max))
            }
        }
    }
}

/// What a source line is.
enum Parsed {
    /// Empty, or a comment.
    Blank,
    Line(Line),
    Error {
        name: Option<String>,
        error: ParseError,
    },
}

fn parse_line(line: &str) -> Parsed {
    let tokens = match lex(line) {
        Ok(tokens) => tokens,
        Err(error) => {
            return Parsed::Error {
                name: name_of(line),
                error,
            };
        }
    };
    if tokens.is_empty() {
        return Parsed::Blank;
    }
    let mut parser = Parser {
        tokens: &tokens,
        pos: 0,
        end: line.len(),
    };
    match parser.line() {
        Ok(line) => Parsed::Line(line),
        Err(error) => Parsed::Error {
            name: name_of(line),
            error,
        },
    }
}

/// The name a line that does not parse is meant to define, if it says.
fn name_of(line: &str) -> Option<String> {
    let line = line.trim_start();
    let line = line.strip_prefix("let ").unwrap_or(line).trim_start();
    let len = line.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))?;
    (len > 0 && line[len..].trim_start().starts_with(['=', ':'])).then(|| line[..len].into())
}

// ---- Rust ------------------------------------------------------------------

/// `pattern` as a Rust string literal, raw when it has backslashes or quotes.
fn literal(pattern: &str) -> String {
    if pattern.chars().any(char::is_control) {
        format!("{pattern:?}")
    } else if !pattern.contains(['\\', '"']) {
        format!("\"{pattern}\"")
    } else if !pattern.contains('"') {
        format!("r\"{pattern}\"")
    } else if !pattern.contains("\"#") {
        format!("r#\"{pattern}\"#")
    } else {
        format!("{pattern:?}")
    }
}

fn rust_expr(expr: &Expr) -> String {
    match expr {
        Expr::Pattern { pattern, .. } => format!("Term::from_pattern({})?", literal(pattern)),
        Expr::Ref { name, .. } => name.clone(),
        Expr::Call {
            receiver,
            operation,
            args,
            ..
        } => {
            let args = match args {
                Args::Terms(terms) if operation.shape == Shape::One => {
                    format!("&{}", rust_expr(&terms[0]))
                }
                Args::Terms(_) if operation.shape == Shape::Nothing => String::new(),
                Args::Terms(terms) => format!(
                    "[{}]",
                    terms
                        .iter()
                        .map(|t| format!("&{}", rust_expr(t)))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
                Args::Range(min, max) => {
                    let min = match min {
                        Bound::Included(n) => n.to_string(),
                        _ => String::new(),
                    };
                    match max {
                        Bound::Included(n) => format!("{min}..={n}"),
                        Bound::Excluded(n) => format!("{min}..{n}"),
                        Bound::Unbounded => format!("{min}.."),
                    }
                }
            };
            format!("{}.{}({args})?", rust_expr(receiver), operation.name)
        }
    }
}

/// The line as a Rust statement, in the README's idiom.
fn rust_statement(line: &Line) -> String {
    match &line.expr {
        Expr::Pattern { pattern, .. } => {
            format!("let {}: Term = {}.parse()?;", line.name, literal(pattern))
        }
        Expr::Ref { name, .. } => format!("let {} = {name}.clone();", line.name),
        call => format!("let {} = {};", line.name, rust_expr(call)),
    }
}

// ---- Running ---------------------------------------------------------------

thread_local! {
    /// Line terms by key, and their keys oldest first.
    static CACHE: RefCell<(HashMap<u64, Term>, VecDeque<u64>)> =
        RefCell::new((HashMap::new(), VecDeque::new()));
}

fn cached(key: u64) -> Option<Term> {
    CACHE.with(|cell| cell.borrow().0.get(&key).cloned())
}

fn store(key: u64, term: &Term) {
    CACHE.with(|cell| {
        let (terms, order) = &mut *cell.borrow_mut();
        if terms.insert(key, term.clone()).is_none() {
            order.push_back(key);
            if order.len() > CACHE_SIZE
                && let Some(oldest) = order.pop_front()
            {
                terms.remove(&oldest);
            }
        }
    });
}

fn hash_expr(expr: &Expr, keys: &HashMap<String, u64>, h: &mut DefaultHasher) {
    match expr {
        Expr::Pattern { pattern, .. } => {
            0u8.hash(h);
            pattern.hash(h);
        }
        Expr::Ref { name, .. } => {
            1u8.hash(h);
            keys[name].hash(h);
        }
        Expr::Call {
            receiver,
            operation,
            args,
            ..
        } => {
            2u8.hash(h);
            operation.name.hash(h);
            hash_expr(receiver, keys, h);
            match args {
                Args::Terms(terms) => terms.iter().for_each(|t| hash_expr(t, keys, h)),
                Args::Range(min, max) => {
                    format!("{min:?}{max:?}").hash(h);
                }
            }
        }
    }
}

/// A line that failed: why, and where in its source line.
#[derive(Clone)]
struct LineError {
    message: String,
    span: Span,
}

/// A source line that defines a term.
struct Entry {
    /// 1-based.
    number: usize,
    source: String,
    name: Option<String>,
    line: Option<Line>,
    key: Option<u64>,
    deps: Vec<String>,
    /// A parse or name error, found before running anything.
    error: Option<LineError>,
}

/// A notebook being run: its lines, and the terms built so far.
struct Notebook {
    entries: Vec<Entry>,
    terms: HashMap<usize, Result<Term, LineError>>,
}

impl Notebook {
    fn new(source: &str) -> Self {
        let mut entries: Vec<Entry> = vec![];
        let mut defined: HashMap<String, usize> = HashMap::new();
        let mut keys: HashMap<String, u64> = HashMap::new();
        for (index, text) in source.split('\n').enumerate() {
            let text = text.strip_suffix('\r').unwrap_or(text);
            let number = index + 1;
            let mut entry = Entry {
                number,
                source: text.into(),
                name: None,
                line: None,
                key: None,
                deps: vec![],
                error: None,
            };
            match parse_line(text) {
                Parsed::Blank => continue,
                Parsed::Error { name, error } => {
                    // Lines that read it say it has an error, not that it is
                    // missing.
                    if let Some(name) = &name {
                        defined.entry(name.clone()).or_insert(number);
                    }
                    entry.name = name;
                    entry.error = Some(LineError {
                        message: error.0,
                        span: error.1,
                    });
                }
                Parsed::Line(line) => {
                    entry.name = Some(line.name.clone());
                    let mut refs = vec![];
                    line.expr.refs(&mut refs);
                    entry.deps = refs.iter().map(|(n, _)| n.to_string()).collect();
                    if let Some(&previous) = defined.get(&line.name) {
                        entry.error = Some(LineError {
                            message: format!(
                                "`{}` is already defined on line {previous}.",
                                line.name
                            ),
                            span: line.name_span,
                        });
                    } else if let Some((name, span)) =
                        refs.iter().find(|(n, _)| !defined.contains_key(*n))
                    {
                        entry.error = Some(LineError {
                            message: format!("`{name}` is not defined above."),
                            span: *span,
                        });
                    } else if let Some((name, span)) =
                        refs.iter().find(|(n, _)| !keys.contains_key(*n))
                    {
                        entry.error = Some(LineError {
                            message: format!("`{name}` has an error."),
                            span: *span,
                        });
                    } else {
                        let mut h = DefaultHasher::new();
                        hash_expr(&line.expr, &keys, &mut h);
                        let key = h.finish();
                        entry.key = Some(key);
                        keys.insert(line.name.clone(), key);
                    }
                    if entry.error.is_none() || !defined.contains_key(&line.name) {
                        defined.insert(line.name.clone(), number);
                    }
                    entry.line = Some(line);
                }
            }
            entries.push(entry);
        }
        Notebook {
            entries,
            terms: HashMap::new(),
        }
    }

    fn index_of(&self, name: &str) -> Option<usize> {
        // The first definition: a later one with the same name is an error.
        self.entries
            .iter()
            .position(|e| e.name.as_deref() == Some(name))
    }

    /// The term line `index` defines, built from its dependencies first.
    fn term(&mut self, index: usize) -> Result<Term, LineError> {
        if let Some(done) = self.terms.get(&index) {
            return done.clone();
        }
        let result = self.build(index);
        self.terms.insert(index, result.clone());
        result
    }

    fn build(&mut self, index: usize) -> Result<Term, LineError> {
        let entry = &self.entries[index];
        if let Some(error) = &entry.error {
            return Err(error.clone());
        }
        let key = entry.key.expect("a line without an error has a key");
        if let Some(term) = cached(key) {
            return Ok(term);
        }
        let mut deps = HashMap::new();
        for name in entry.deps.clone() {
            let dep = self.index_of(&name).expect("checked when parsing");
            let span = self.entries[index]
                .line
                .as_ref()
                .map(|line| {
                    let mut refs = vec![];
                    line.expr.refs(&mut refs);
                    refs.iter()
                        .find(|(n, _)| *n == name)
                        .map_or((0, 0), |(_, s)| *s)
                })
                .unwrap_or_default();
            match self.term(dep) {
                Ok(term) => {
                    deps.insert(name, term);
                }
                Err(_) => {
                    return Err(LineError {
                        message: format!("`{name}` has an error."),
                        span,
                    });
                }
            }
        }
        let expr = self.entries[index]
            .line
            .as_ref()
            .expect("parsed")
            .expr
            .clone();
        let term = profile().run(|| eval(&expr, &deps))?;
        store(key, &term);
        Ok(term)
    }

    /// The line `name` defines and its term.
    fn target(&mut self, name: &str) -> Result<Term, Failure> {
        let index = self
            .index_of(name)
            .ok_or_else(|| Failure(format!("The notebook has no line `{name}`.")))?;
        self.term(index).map_err(|e| Failure(e.message))
    }
}

fn eval(expr: &Expr, deps: &HashMap<String, Term>) -> Result<Term, LineError> {
    let fail = |err: EngineError| LineError {
        message: describe(&err),
        span: expr.span(),
    };
    match expr {
        Expr::Pattern { pattern, .. } => Term::from_pattern(pattern).map_err(fail),
        Expr::Ref { name, .. } => Ok(deps[name].clone()),
        Expr::Call {
            receiver,
            operation,
            args,
            ..
        } => {
            let receiver = eval(receiver, deps)?;
            let (terms, range) = match args {
                Args::Terms(terms) => (
                    terms
                        .iter()
                        .map(|t| eval(t, deps))
                        .collect::<Result<Vec<_>, _>>()?,
                    (Bound::Unbounded, Bound::Unbounded),
                ),
                Args::Range(min, max) => (vec![], (*min, *max)),
            };
            apply(operation, &receiver, &terms, range).map_err(fail)
        }
    }
}

// ---- Requests --------------------------------------------------------------

#[derive(Deserialize)]
struct Request {
    source: String,
    target: Option<String>,
    analysis: Analysis,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Analysis {
    Status,
    Facts,
    Strings {
        limit: Option<usize>,
        offset: Option<usize>,
        #[serde(rename = "pathOrder")]
        path_order: Option<String>,
        #[serde(rename = "characterOrder")]
        character_order: Option<String>,
    },
    Match {
        inputs: Vec<String>,
    },
    Compare {
        other: String,
    },
    Convert {
        format: Option<String>,
    },
}

/// A line's state, for the editor.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LineStatus {
    /// 1-based.
    line: usize,
    name: Option<String>,
    /// Changes when the line's term changes, and only then.
    key: Option<String>,
    deps: Vec<String>,
    /// The line as a Rust statement.
    rust: Option<String>,
    length: Option<(Option<u32>, Option<u32>)>,
    error: Option<StatusError>,
}

#[derive(Serialize)]
struct StatusError {
    message: String,
    /// UTF-16 offsets in the line, as the editor counts.
    from: usize,
    to: usize,
}

fn utf16(text: &str, byte: usize) -> usize {
    text[..byte.min(text.len())].encode_utf16().count()
}

/// Runs the analysis `request` (`{source, target?, analysis: {kind, …}}`)
/// asks for and returns its result as JSON. `status` runs every line;
/// the others run the target line and what it reads, then analyze it.
#[wasm_bindgen]
pub fn notebook(request: &str) -> Result<String, JsError> {
    let request: Request =
        serde_json::from_str(request).map_err(|err| JsError::new(&err.to_string()))?;
    let value = answer(request).map_err(|Failure(message)| JsError::new(&message))?;
    Ok(value.to_string())
}

fn answer(request: Request) -> Result<Value, Failure> {
    let mut notebook = Notebook::new(&request.source);
    if let Analysis::Status = request.analysis {
        return Ok(json!({ "lines": status(&mut notebook) }));
    }
    let target = request
        .target
        .ok_or_else(|| Failure("No line is selected.".into()))?;
    let term = notebook.target(&target)?;
    let other = match &request.analysis {
        Analysis::Compare { other } => Some(notebook.target(other)?),
        _ => None,
    };
    profile().run(|| -> Result<Value, Failure> {
        Ok(match request.analysis {
            Analysis::Status => unreachable!("answered above"),
            Analysis::Facts => {
                let minimal = term.minimize()?;
                let cardinality = match minimal.cardinality()? {
                    Cardinality::Integer(n) => json!({ "kind": "integer", "value": n }),
                    Cardinality::Infinite => json!({ "kind": "infinite" }),
                    Cardinality::BigInteger => json!({ "kind": "bigInteger" }),
                };
                json!({
                    "cardinality": cardinality,
                    "length": minimal.length(),
                    "states": minimal.to_automaton()?.number_of_states(),
                    "finite": minimal.is_finite()?,
                    "empty": minimal.is_empty()?,
                    "total": minimal.is_total()?,
                })
            }
            Analysis::Strings { limit, offset, path_order, character_order } => {
                let options = generation_options(path_order.as_deref(), character_order.as_deref());
                json!({
                    "strings": term.minimize()?.generate_strings(
                        limit.unwrap_or(12),
                        offset.unwrap_or(0),
                        options,
                    )?,
                })
            }
            Analysis::Match { inputs } => {
                let automaton = term.to_automaton()?;
                json!({ "results": inputs.iter().map(|s| automaton.is_match(s)).collect::<Vec<_>>() })
            }
            Analysis::Compare { .. } => {
                let other = other.expect("built above");
                let examples = |a: &Term, b: &Term| -> Result<Vec<String>, Failure> {
                    Ok(a.difference(b)?.generate_strings(3, 0, generation_options(None, None))?)
                };
                json!({
                    "equivalent": term.equivalent(&other)?,
                    "subset": term.subset(&other)?,
                    "superset": other.subset(&term)?,
                    "disjoint": term.intersection([&other])?.is_empty()?,
                    "onlyTarget": examples(&term, &other)?,
                    "onlyOther": examples(&other, &term)?,
                })
            }
            Analysis::Convert { format } => {
                // As the Rust program does: from the minimal automaton.
                serde_json::to_value(convert(term.minimize()?, format.as_deref())?)
                    .expect("serializes")
            }
        })
    })
}

fn status(notebook: &mut Notebook) -> Vec<LineStatus> {
    (0..notebook.entries.len())
        .map(|index| {
            let result = notebook.term(index);
            let entry = &notebook.entries[index];
            let error = result.as_ref().err().map(|e| StatusError {
                message: e.message.clone(),
                from: utf16(&entry.source, e.span.0),
                to: utf16(&entry.source, e.span.1),
            });
            LineStatus {
                line: entry.number,
                name: entry.name.clone(),
                key: entry.key.map(|k| format!("{k:016x}")),
                deps: entry.deps.clone(),
                rust: entry.line.as_ref().map(rust_statement),
                length: result.as_ref().ok().map(Term::length),
                error,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMAIL: &str = r#"email = r"[a-z0-9._]+@[a-z]+\.(com|org|io)"
gmail = r"[a-z0-9.]+@gmail\.com"
others = email.difference(&gmail)
tiny = ".{0,10}"
short = others.intersection([&tiny])"#;

    const VOUCHER: &str = r#"code = "[A-Z0-9]{6}"
digit = ".*[0-9].*"
letter = ".*[A-Z].*"
lookalike = ".*[01IO].*"
voucher = code.intersection([&digit, &letter]).difference(&lookalike)"#;

    const REFACTOR: &str = r#"before = r"(0|[1-9][0-9]*)(\.[0-9]+)?"
after = r"(0|[1-9]\d*)(\.\d+)?"
diff = before.symmetric_difference([&after])"#;

    fn ask(source: &str, target: Option<&str>, analysis: Value) -> Value {
        let request = json!({ "source": source, "target": target, "analysis": analysis });
        answer(serde_json::from_value(request).unwrap()).unwrap_or_else(|Failure(m)| panic!("{m}"))
    }

    fn lines(source: &str) -> Vec<Value> {
        ask(source, None, json!({ "kind": "status" }))["lines"]
            .as_array()
            .unwrap()
            .clone()
    }

    #[test]
    fn status_runs_every_line() {
        let lines = lines(EMAIL);
        assert_eq!(5, lines.len());
        assert!(lines.iter().all(|l| l["error"].is_null()), "{lines:?}");
        assert_eq!(json!([6, null]), lines[2]["length"]);
        assert_eq!(json!(["email", "gmail"]), lines[2]["deps"]);
        assert_eq!(
            "let email: Term = r\"[a-z0-9._]+@[a-z]+\\.(com|org|io)\".parse()?;",
            lines[0]["rust"]
        );
        assert_eq!("let others = email.difference(&gmail)?;", lines[2]["rust"]);
        assert_eq!(
            "let short = others.intersection([&tiny])?;",
            lines[4]["rust"]
        );
    }

    #[test]
    fn rust_syntax_is_accepted() {
        let source = "let a: Term = r\"x+\".parse()?;\n\n// a comment\nlet b = a.union([&Term::from_pattern(\"y\")?])?; // trailing\nc = b.repeat(2..=3)\nd = c.repeat(..4).complement()";
        let lines = lines(source);
        assert_eq!(4, lines.len());
        assert!(lines.iter().all(|l| l["error"].is_null()), "{lines:?}");
        assert_eq!(4, lines[1]["line"]);
        assert_eq!(
            "let b = a.union([&Term::from_pattern(\"y\")?])?;",
            lines[1]["rust"]
        );
        assert_eq!("let c = b.repeat(2..=3)?;", lines[2]["rust"]);
        assert_eq!("let d = c.repeat(..4)?.complement()?;", lines[3]["rust"]);
    }

    #[test]
    fn literals_round_trip() {
        assert_eq!("\"[a-z]+\"", literal("[a-z]+"));
        assert_eq!("r\"\\d+\"", literal("\\d+"));
        assert_eq!("r#\"a\"b\"#", literal("a\"b"));
        assert_eq!("\"a\\nb\"", literal("a\nb"));
        let lines = lines("a = \"\\u{41}\\\\d\"");
        assert_eq!("let a: Term = r\"A\\d\".parse()?;", lines[0]["rust"]);
    }

    fn error(source: &str, line: usize) -> (String, usize, usize) {
        let lines = lines(source);
        let e = &lines[line]["error"];
        assert!(!e.is_null(), "line {line} of {source:?} has no error");
        (
            e["message"].as_str().unwrap().into(),
            e["from"].as_u64().unwrap() as usize,
            e["to"].as_u64().unwrap() as usize,
        )
    }

    #[test]
    fn errors_point_at_their_cause() {
        assert_eq!(
            ("`b` is not defined above.".into(), 14, 15),
            error("a = \"x\"\nc = a.union([&b])", 1)
        );
        let (message, from, _) = error("a = \"\\d\"", 0);
        assert!(
            message.starts_with("`\\d` is not a Rust string escape"),
            "{message}"
        );
        assert_eq!(5, from);
        assert_eq!(
            ("`union` takes a list: union([&b]).".into(), 12, 13),
            error("a = \"x\"\nb = a.union(&a)", 1)
        );
        assert_eq!(
            ("A term has no operation `unite`.".into(), 6, 11),
            error("a = \"x\"\nb = a.unite([&a])", 1)
        );
        assert_eq!(
            ("`a` is already defined on line 1.".into(), 0, 1),
            error("a = \"x\"\na = \"y\"", 1)
        );
        // A line that reads a broken line says so, and the rest still runs.
        let lines = lines("a = \"(\"\nb = a.complement()\nc = \"z\"");
        assert!(!lines[0]["error"].is_null());
        assert_eq!("`a` has an error.", lines[1]["error"]["message"]);
        assert!(lines[2]["error"].is_null());
        // Offsets count UTF-16 units, as the editor does.
        assert_eq!(
            ("`b` is not defined above.".into(), 16, 17),
            error("c = \"é\".union([&b])", 0)
        );
    }

    #[test]
    fn keys_follow_dependencies() {
        let key = |source: &str, i: usize| lines(source)[i]["key"].as_str().unwrap().to_string();
        let base = "a = \"x\"\nb = \"y\"\nc = a.union([&b])";
        let unrelated = "a = \"x\"\nb = \"y\"\nz = \"q\"\nc = a.union([&b])";
        let changed = "a = \"x+\"\nb = \"y\"\nc = a.union([&b])";
        assert_eq!(key(base, 2), key(unrelated, 3));
        assert_ne!(key(base, 2), key(changed, 2));
        assert_eq!(key(base, 1), key(changed, 1));
    }

    #[test]
    fn facts() {
        let facts = ask(VOUCHER, Some("voucher"), json!({ "kind": "facts" }));
        assert_eq!(
            json!({ "kind": "integer", "value": 882376704 }),
            facts["cardinality"]
        );
        assert_eq!(json!([6, 6]), facts["length"]);
        assert_eq!(16, facts["states"]);
        assert_eq!(true, facts["finite"]);
        let facts = ask(EMAIL, Some("short"), json!({ "kind": "facts" }));
        assert_eq!(json!({ "kind": "bigInteger" }), facts["cardinality"]);
        let facts = ask(EMAIL, Some("email"), json!({ "kind": "facts" }));
        assert_eq!(json!({ "kind": "infinite" }), facts["cardinality"]);
    }

    #[test]
    fn strings() {
        let strings = ask(
            EMAIL,
            Some("others"),
            json!({ "kind": "strings", "limit": 3 }),
        );
        assert_eq!(json!(["_@a.io", "_@b.io", "_@c.io"]), strings["strings"]);
    }

    #[test]
    fn matching() {
        let result = ask(
            REFACTOR,
            Some("after"),
            json!({ "kind": "match", "inputs": ["3.14", "042", "1٣", "7."] }),
        );
        assert_eq!(json!([true, false, true, false]), result["results"]);
    }

    #[test]
    fn compare() {
        let c = ask(
            REFACTOR,
            Some("before"),
            json!({ "kind": "compare", "other": "after" }),
        );
        assert_eq!(false, c["equivalent"]);
        assert_eq!(true, c["subset"]);
        assert_eq!(false, c["superset"]);
        assert_eq!(json!([]), c["onlyTarget"]);
        assert_eq!("1٠", c["onlyOther"][0]);
        let c = ask(
            EMAIL,
            Some("others"),
            json!({ "kind": "compare", "other": "gmail" }),
        );
        assert_eq!(true, c["disjoint"]);
    }

    #[test]
    fn convert_by_state_elimination() {
        let c = ask(
            EMAIL,
            Some("gmail"),
            json!({ "kind": "convert", "format": "state_elimination" }),
        );
        assert_eq!("regex", c["type"]);
        assert_eq!("[\\.0-9a-z]+@gmail\\.com", c["value"]);
        let c = ask(
            EMAIL,
            Some("gmail"),
            json!({ "kind": "convert", "format": "automaton" }),
        );
        assert_eq!("dot", c["type"]);
    }

    #[test]
    fn operations_list_every_operation() {
        let list: Vec<Value> = serde_json::from_str(&operations()).unwrap();
        assert_eq!(OPERATIONS.len(), list.len());
        assert_eq!("enum.Term.html#method.union", list[0]["docs"]);
    }
}
