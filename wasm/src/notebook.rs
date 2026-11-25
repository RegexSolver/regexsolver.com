//! The notebook demo's engine: parses a notebook (one term per line:
//! `name = /pattern/` or `name = other.operation(…)`), runs it, and answers
//! the page's analyses of a line.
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

/// How many strings Compare gives of each part: in the target only, in both,
/// in the other only.
const COMPARE_EXAMPLES: usize = 5;

/// How many line terms the cache keeps, oldest dropped first.
const CACHE_SIZE: usize = 64;

/// The arguments an operation takes.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Shape {
    /// `()`
    Nothing,
    /// `(b)`
    One,
    /// `(b, c)`
    Many,
    /// `(2)`, `(2, 3)`, `(2, _)`
    Range,
}

impl Shape {
    fn signature(self) -> &'static str {
        match self {
            Shape::Nothing => "()",
            Shape::One => "(b)",
            Shape::Many => "(b, …)",
            Shape::Range => "(min, max)",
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
//
// A line is `name = expr`. An expression is a pattern between slashes
// (`/[a-z]+/`, `\/` for a slash), the name of a line above, or either followed
// by operations: `a.union(b, c).difference(/x/)`, `a.repeat(2, 3)`.
// `#` starts a comment.

/// Byte offsets in a line.
type Span = (usize, usize);

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Ident(String),
    /// The pattern, and where each of its bytes is in the line.
    Pattern(String, Vec<usize>),
    Int(u32),
    Punct(char),
}

#[derive(Debug, Clone)]
struct Token {
    tok: Tok,
    span: Span,
}

type ParseError = (String, Span);

fn lex(line: &str) -> Result<Vec<Token>, ParseError> {
    let mut tokens = vec![];
    let mut i = 0;
    while i < line.len() {
        let rest = &line[i..];
        let c = rest.chars().next().expect("not at the end");
        let one = (i, i + c.len_utf8());
        if c.is_whitespace() {
            i += c.len_utf8();
            continue;
        }
        if c == '#' {
            break;
        }
        if c == '/' {
            let (pattern, offsets, end) = lex_pattern(line, i)?;
            tokens.push(Token {
                tok: Tok::Pattern(pattern, offsets),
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
        let message = match c {
            '=' | '.' | '(' | ')' | ',' => {
                tokens.push(Token {
                    tok: Tok::Punct(c),
                    span: one,
                });
                i += 1;
                continue;
            }
            '"' | '\'' => "Write a pattern between slashes: /…/.".to_string(),
            '&' => "No `&` here: write `a.union(b)`.".to_string(),
            '[' | ']' => "No brackets here: list the terms, as in `a.union(b, c)`.".to_string(),
            c => format!("Unexpected `{c}`."),
        };
        return Err((message, one));
    }
    Ok(tokens)
}

/// A `/…/` pattern starting at `start`: the pattern, with `\/` read as `/`
/// and every other escape left for the pattern; where each byte of the
/// pattern is in the line, then where the closing slash is; and the offset
/// after the pattern.
fn lex_pattern(line: &str, start: usize) -> Result<(String, Vec<usize>, usize), ParseError> {
    let mut pattern = String::new();
    let mut offsets = vec![];
    let mut push = |pattern: &mut String, ch: char, at: usize| {
        pattern.push(ch);
        offsets.extend(std::iter::repeat_n(at, ch.len_utf8()));
    };
    let mut chars = line[start + 1..]
        .char_indices()
        .map(|(k, ch)| (start + 1 + k, ch));
    while let Some((k, ch)) = chars.next() {
        match ch {
            '/' => {
                offsets.push(k);
                return Ok((pattern, offsets, k + 1));
            }
            '\\' => match chars.next() {
                Some((_, '/')) => push(&mut pattern, '/', k),
                Some((at, next)) => {
                    push(&mut pattern, '\\', k);
                    push(&mut pattern, next, at);
                }
                None => push(&mut pattern, '\\', k),
            },
            ch => push(&mut pattern, ch, k),
        }
    }
    Err((
        "This pattern is never closed: end it with /.".into(),
        (start, line.len()),
    ))
}

#[derive(Debug, Clone)]
enum Expr {
    Pattern {
        pattern: String,
        /// Where each byte of `pattern` is in the line, then its closing
        /// slash.
        offsets: Vec<usize>,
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
    /// `repeat(min)`, `repeat(min, max)`, `repeat(min, _)`.
    Range(u32, Option<u32>),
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

    fn here(&self) -> Span {
        self.tokens
            .get(self.pos)
            .map_or((self.end, self.end), |t| t.span)
    }

    fn last_end(&self) -> usize {
        self.tokens[self.pos - 1].span.1
    }

    fn eat(&mut self, punct: char) -> bool {
        if self.peek() == Some(&Tok::Punct(punct)) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, punct: char, what: &str) -> Result<(), ParseError> {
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

    /// `name = expr`, or a bare `expr`, whose name is left empty for the
    /// notebook to give.
    fn line(&mut self) -> Result<Line, ParseError> {
        if matches!(self.peek(), Some(Tok::Ident(i)) if i == "let") {
            return Err(("No `let` here: write `name = …`.".into(), self.here()));
        }
        let named = matches!(self.peek(), Some(Tok::Ident(_)))
            && self.tokens.get(self.pos + 1).map(|t| &t.tok) == Some(&Tok::Punct('='));
        let (name, name_span) = if named {
            let name = self.ident("a name")?;
            self.pos += 1;
            name
        } else {
            (String::new(), (0, 0))
        };
        let expr = self.expr()?;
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
        while self.eat('.') {
            let start = expr.span().0;
            let (method, method_span) = self.ident("an operation after `.`")?;
            let Some(operation) = OPERATIONS.iter().find(|op| op.name == method) else {
                return Err((format!("A term has no operation `{method}`."), method_span));
            };
            self.expect('(', &format!("`(` after `{method}`"))?;
            let args = self.args(operation)?;
            self.expect(')', &format!("`)` to close `{method}(`"))?;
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
            Some(Tok::Pattern(pattern, offsets)) => {
                self.pos += 1;
                Ok(Expr::Pattern {
                    pattern: pattern.clone(),
                    offsets: offsets.clone(),
                    span,
                })
            }
            Some(Tok::Ident(name)) => {
                self.pos += 1;
                Ok(Expr::Ref {
                    name: name.clone(),
                    span,
                })
            }
            Some(Tok::Punct('(')) => {
                self.pos += 1;
                let expr = self.expr()?;
                self.expect(')', "`)`")?;
                Ok(expr)
            }
            _ => Err(("Expected a /pattern/ or the name of a line.".into(), span)),
        }
    }

    /// The terms between the parentheses, separated by commas.
    fn terms(&mut self) -> Result<Vec<Expr>, ParseError> {
        let mut terms = vec![];
        if self.peek() == Some(&Tok::Punct(')')) {
            return Ok(terms);
        }
        loop {
            terms.push(self.expr()?);
            if !self.eat(',') {
                return Ok(terms);
            }
        }
    }

    fn args(&mut self, operation: &Operation) -> Result<Args, ParseError> {
        let name = operation.name;
        let start = self.here();
        let count = |n: usize| match n {
            1 => "one term".to_string(),
            n => format!("{n} terms"),
        };
        match operation.shape {
            Shape::Nothing => Ok(Args::Terms(vec![])),
            Shape::One => {
                let terms = self.terms()?;
                if terms.len() != 1 {
                    let span = (start.0, self.here().0.max(start.0 + 1));
                    return Err((
                        format!(
                            "`{name}` takes one term, not {}: {name}(b).",
                            count(terms.len())
                        ),
                        span,
                    ));
                }
                Ok(Args::Terms(terms))
            }
            Shape::Many => {
                let terms = self.terms()?;
                if terms.is_empty() {
                    return Err((format!("`{name}` needs a term: {name}(b)."), self.here()));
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
                let Some(min) = int(self) else {
                    return Err((
                        format!(
                            "`{name}` takes how many times: {name}(2), {name}(2, 3) or {name}(2, _)."
                        ),
                        self.here(),
                    ));
                };
                if !self.eat(',') {
                    return Ok(Args::Range(min, Some(min)));
                }
                if matches!(self.peek(), Some(Tok::Ident(i)) if i == "_") {
                    self.pos += 1;
                    return Ok(Args::Range(min, None));
                }
                let Some(max) = int(self) else {
                    return Err((
                        "Expected the most times, or `_` for no limit.".into(),
                        self.here(),
                    ));
                };
                Ok(Args::Range(min, Some(max)))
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
    let len = line.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))?;
    (len > 0 && line[len..].trim_start().starts_with('=')).then(|| line[..len].into())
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
                Args::Range(min, Some(max)) => format!("{min}..={max}"),
                Args::Range(min, None) => format!("{min}.."),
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
                Args::Range(min, max) => (min, max).hash(h),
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
                    let name = name.unwrap_or_else(|| unnamed(number));
                    // Lines that read it say it has an error, not that it is
                    // missing.
                    defined.entry(name.clone()).or_insert(number);
                    entry.name = Some(name);
                    entry.error = Some(LineError {
                        message: error.0,
                        span: error.1,
                    });
                }
                Parsed::Line(mut line) => {
                    if line.name.is_empty() {
                        line.name = unnamed(number);
                    }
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

/// The characters of `class`, one character class (`[a-z0-9]`, `\\d`, `.`),
/// the way the crate's documentation builds a charset.
fn character_class(class: &str) -> Result<regexsolver::CharRange, Failure> {
    match regexsolver::regex::RegularExpression::new(class)? {
        regexsolver::regex::RegularExpression::Character(charset) => Ok(charset),
        _ => Err(Failure(format!(
            "The characters must be one character class, like [a-z0-9], not `{class}`."
        ))),
    }
}

/// The name a line without one gets: `_3` for line 3. Other lines can read it
/// by that name, and the Rust program declares it so.
fn unnamed(number: usize) -> String {
    format!("_{number}")
}

/// Why `pattern` does not parse, pointing at the part at fault: the engine
/// reports a pattern's syntax errors without their place, `regex-syntax` (the
/// parser it uses) with it.
fn syntax_error(pattern: &str, offsets: &[usize]) -> Option<LineError> {
    // Patterns the engine reads before parsing (`RegularExpression::parse`).
    if pattern.is_empty() || pattern == "[]" {
        return None;
    }
    let err = regex_syntax::ParserBuilder::new()
        .dot_matches_new_line(true)
        .build()
        .parse(pattern)
        .err()?;
    let (span, kind) = match &err {
        regex_syntax::Error::Parse(e) => (*e.span(), e.kind().to_string()),
        regex_syntax::Error::Translate(e) => (*e.span(), e.kind().to_string()),
        _ => return None,
    };
    let at = |byte: usize| offsets[byte.min(offsets.len() - 1)];
    let from = at(span.start.offset);
    let mut chars = kind.chars();
    let first = chars.next().map(|c| c.to_uppercase().collect::<String>());
    Some(LineError {
        message: format!("{}{}.", first.unwrap_or_default(), chars.as_str()),
        span: (from, at(span.end.offset).max(from + 1)),
    })
}

fn eval(expr: &Expr, deps: &HashMap<String, Term>) -> Result<Term, LineError> {
    let fail = |err: EngineError| LineError {
        message: describe(&err),
        span: expr.span(),
    };
    match expr {
        Expr::Pattern {
            pattern, offsets, ..
        } => {
            if let Some(error) = syntax_error(pattern, offsets) {
                return Err(error);
            }
            Term::from_pattern(pattern).map_err(fail)
        }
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
                Args::Range(min, max) => (
                    vec![],
                    (
                        Bound::Included(*min),
                        max.map_or(Bound::Unbounded, Bound::Included),
                    ),
                ),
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
        #[serde(rename = "minLength")]
        min_length: Option<usize>,
        #[serde(rename = "maxLength")]
        max_length: Option<usize>,
        /// One character class, `[a-z0-9]`: the characters the strings may
        /// use.
        charset: Option<String>,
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
                    "finite": minimal.is_finite()?,
                    "empty": minimal.is_empty()?,
                    "total": minimal.is_total()?,
                })
            }
            Analysis::Strings {
                limit,
                offset,
                path_order,
                character_order,
                min_length,
                max_length,
                charset,
            } => {
                let mut options =
                    generation_options(path_order.as_deref(), character_order.as_deref())
                        .with_min_length(min_length.unwrap_or(0));
                if let Some(max) = max_length {
                    options = options.with_max_length(max);
                }
                if let Some(charset) = charset.filter(|c| !c.trim().is_empty()) {
                    options = options.with_charset(character_class(&charset)?);
                }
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
                let examples = |t: Term| -> Result<Vec<String>, Failure> {
                    Ok(t.generate_strings(COMPARE_EXAMPLES, 0, generation_options(None, None))?)
                };
                let both = term.intersection([&other])?;
                json!({
                    "equivalent": term.equivalent(&other)?,
                    "subset": term.subset(&other)?,
                    "superset": other.subset(&term)?,
                    "disjoint": both.is_empty()?,
                    "onlyTarget": examples(term.difference(&other)?)?,
                    "both": examples(both)?,
                    "onlyOther": examples(other.difference(&term)?)?,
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

    const EMAIL: &str = r#"email = /[a-z0-9._]+@[a-z]+\.(com|org|io)/
gmail = /[a-z0-9.]+@gmail\.com/
others = email.difference(gmail)
tiny = /.{0,10}/
short = others.intersection(tiny)"#;

    const VOUCHER: &str = r#"code = /[A-Z0-9]{6}/
digit = /.*[0-9].*/
letter = /.*[A-Z].*/
lookalike = /.*[01IO].*/
voucher = code.intersection(digit, letter).difference(lookalike)"#;

    const REFACTOR: &str = r#"before = /(0|[1-9][0-9]*)(\.[0-9]+)?/
after = /(0|[1-9]\d*)(\.\d+)?/
diff = before.symmetric_difference(after)"#;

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
    fn syntax() {
        let source = "a = /x+/\n\n# a comment\nb = a.union(/y/, a) # trailing\nc = b.repeat(2, 3)\nd = c.repeat(2, _).complement()\ne = (a).repeat(4)\nf = /a#b/ # a # in a pattern is the pattern's";
        let lines = lines(source);
        assert_eq!(6, lines.len());
        assert!(lines.iter().all(|l| l["error"].is_null()), "{lines:?}");
        assert_eq!(4, lines[1]["line"]);
        assert_eq!(
            "let b = a.union([&Term::from_pattern(\"y\")?, &a])?;",
            lines[1]["rust"]
        );
        assert_eq!("let c = b.repeat(2..=3)?;", lines[2]["rust"]);
        assert_eq!("let d = c.repeat(2..)?.complement()?;", lines[3]["rust"]);
        assert_eq!("let e = a.repeat(4..=4)?;", lines[4]["rust"]);
        assert_eq!("let f: Term = \"a#b\".parse()?;", lines[5]["rust"]);
        // x+ four times: at least four characters.
        assert_eq!(json!([4, null]), lines[4]["length"]);
    }

    #[test]
    fn patterns_between_slashes() {
        // `\/` is a slash; every other escape is the pattern's.
        let lines = lines("a = /\\/api\\/v[12]\\/.*\\d/\nb = /a\\\\/");
        assert_eq!(
            "let a: Term = r\"/api/v[12]/.*\\d\".parse()?;",
            lines[0]["rust"]
        );
        assert_eq!("let b: Term = r\"a\\\\\".parse()?;", lines[1]["rust"]);
        assert_eq!("\"[a-z]+\"", literal("[a-z]+"));
        assert_eq!("r#\"a\"b\"#", literal("a\"b"));
        assert_eq!("\"a\\nb\"", literal("a\nb"));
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
            ("`b` is not defined above.".into(), 12, 13),
            error("a = /x/\nc = a.union(b)", 1)
        );
        assert_eq!(
            ("This pattern is never closed: end it with /.".into(), 4, 8),
            error("a = /x+y", 0)
        );
        assert_eq!(
            ("Write a pattern between slashes: /…/.".into(), 4, 5),
            error("a = \"x\"", 0)
        );
        assert_eq!(
            ("No `&` here: write `a.union(b)`.".into(), 12, 13),
            error("a = /x/\nb = a.union(&a)", 1)
        );
        assert_eq!(
            (
                "`difference` takes one term, not 2 terms: difference(b).".into(),
                17,
                21
            ),
            error("a = /x/\nb = a.difference(a, a)", 1)
        );
        assert_eq!(
            ("A term has no operation `unite`.".into(), 6, 11),
            error("a = /x/\nb = a.unite(a)", 1)
        );
        assert_eq!(
            ("No `let` here: write `name = …`.".into(), 0, 3),
            error("let a = /x/", 0)
        );
        assert_eq!(
            ("`a` is already defined on line 1.".into(), 0, 1),
            error("a = /x/\na = /y/", 1)
        );
        // A line that reads a broken line says so, and the rest still runs.
        let lines = lines("a = /(/\nb = a.complement()\nc = /z/");
        assert!(!lines[0]["error"].is_null());
        assert_eq!("`a` has an error.", lines[1]["error"]["message"]);
        assert!(lines[2]["error"].is_null());
        // Offsets count UTF-16 units, as the editor does.
        assert_eq!(
            ("`b` is not defined above.".into(), 14, 15),
            error("c = /é/.union(b)", 0)
        );
    }

    #[test]
    fn lines_without_a_name() {
        let lines = lines("a = /x/\na.union(/y/)\n/z+/\n_2.complement()");
        assert!(lines.iter().all(|l| l["error"].is_null()), "{lines:?}");
        assert_eq!("_2", lines[1]["name"]);
        assert_eq!(
            "let _2 = a.union([&Term::from_pattern(\"y\")?])?;",
            lines[1]["rust"]
        );
        assert_eq!("let _3: Term = \"z+\".parse()?;", lines[2]["rust"]);
        assert_eq!(json!(["_2"]), lines[3]["deps"]);
        // A line that does not parse is still a line the inspector can show.
        assert_eq!("_1", super::tests::lines("a.union(")[0]["name"]);
    }

    #[test]
    fn pattern_errors_point_inside_the_pattern() {
        assert_eq!(("Unclosed group.".into(), 5, 6), error("a = /(ab/", 0));
        // Offsets go through `\/`, which is one character in the pattern.
        assert_eq!(("Unclosed group.".into(), 8, 9), error(r"a = /\/x(ab/", 0));
        let (message, from, to) = error("a = /[a-z/", 0);
        assert_eq!("Unclosed character class.", message);
        assert_eq!((5, 6), (from, to));
        assert_eq!(("Unopened group.".into(), 7, 8), error("a = /ab)/", 0));
    }

    #[test]
    fn keys_follow_dependencies() {
        let key = |source: &str, i: usize| lines(source)[i]["key"].as_str().unwrap().to_string();
        let base = "a = /x/\nb = /y/\nc = a.union(b)";
        let unrelated = "a = /x/\nb = /y/\nz = /q/\nc = a.union(b)";
        let changed = "a = /x+/\nb = /y/\nc = a.union(b)";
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
        assert_eq!(true, facts["finite"]);
        let facts = ask(EMAIL, Some("short"), json!({ "kind": "facts" }));
        assert_eq!(json!({ "kind": "bigInteger" }), facts["cardinality"]);
        let facts = ask(EMAIL, Some("email"), json!({ "kind": "facts" }));
        assert_eq!(json!({ "kind": "infinite" }), facts["cardinality"]);
    }

    #[test]
    fn strings_within_a_length_and_charset() {
        let strings = ask(
            EMAIL,
            Some("email"),
            json!({ "kind": "strings", "limit": 3, "minLength": 9, "maxLength": 9, "charset": "[x@.a-z]" }),
        );
        let strings: Vec<String> = serde_json::from_value(strings["strings"].clone()).unwrap();
        assert_eq!(3, strings.len());
        assert!(
            strings.iter().all(|s| s.chars().count() == 9
                && s.chars()
                    .all(|c| c == '.' || c == '@' || c.is_ascii_lowercase())),
            "{strings:?}"
        );
        let request = json!({
            "source": EMAIL,
            "target": "email",
            "analysis": { "kind": "strings", "charset": "[a-z]+" },
        });
        let Err(Failure(message)) = answer(serde_json::from_value(request).unwrap()) else {
            panic!("a charset that is not a class is an error");
        };
        assert!(
            message.starts_with("The characters must be one character class"),
            "{message}"
        );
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
        assert_eq!(json!(["1", "2", "3", "4", "5"]), c["both"]);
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
