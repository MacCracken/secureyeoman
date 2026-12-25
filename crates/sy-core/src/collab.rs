//! The documents behind collaborative editing: Yjs documents that hold one text.
//!
//! Such a document is, for every client that ever edited it, the run of
//! operations that client made, each identified by a clock. An operation says
//! which characters its author saw next to it, and never changes afterwards,
//! except that it may be deleted. So two states merge as sets do; only reading
//! the text has to work out where the characters go, the way Yjs does.
//!
//! States and updates are what `Y.encodeStateAsUpdate` makes (version 1). Next
//! to the text a document may hold plain values in maps, as the one the
//! dashboard's `seedDoc` starts with. Everything else Yjs knows is refused.

use std::collections::{BTreeMap, HashMap};
use std::ops::Range;

/// Largest state a document may grow to. Clients send whole states, so it has
/// to fit in a message, with room for what they are about to add.
pub const MAX_STATE_BYTES: usize = 768 * 1024;
/// How far [`Document::text`] goes in ordering concurrent insertions. Real
/// edits take a step or two each; the worst case is quadratic.
const MAX_ORDERING_STEPS: usize = 1_000_000;

/// Yjs counts in JavaScript numbers, and identifies clients by them.
const MAX_CLIENT: u64 = (1 << 53) - 1;
const MAX_CLOCK: u32 = i32::MAX as u32;

/// Flags of an operation, next to the kind of its content.
const HAS_ORIGIN: u8 = 0x80;
const HAS_RIGHT_ORIGIN: u8 = 0x40;
const HAS_KEY: u8 = 0x20;
const CONTENT: u8 = 0x1f;
const DELETED: u8 = 1;
const TEXT: u8 = 4;
const VALUES: u8 = 8;

/// Why an update is not merged.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Refused {
    #[error("not an update of a text document")]
    Malformed,
    /// It builds on operations the document does not have, or it is another
    /// document altogether, which merging would append to this one.
    #[error("not an update of this document")]
    Unrelated,
    #[error("the document would become too large")]
    TooLarge,
}

/// One operation: a character of the text, or a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct Id {
    client: u64,
    clock: u32,
}

#[derive(Debug, Clone, PartialEq)]
enum Content {
    Deleted,
    Text(String),
    /// The value of a map entry, as encoded.
    Value(Vec<u8>),
}

/// A top-level type, and the key if that is a map.
#[derive(Debug, Clone, PartialEq)]
struct Parent {
    name: String,
    key: Option<String>,
}

/// Consecutive operations of one client, each inserted right after the one
/// before it.
#[derive(Debug, Clone, PartialEq)]
struct Run {
    clock: u32,
    /// In UTF-16 units, as JavaScript counts characters.
    len: u32,
    /// What the first one was inserted after.
    origin: Option<Id>,
    /// What all of them were inserted before.
    right_origin: Option<Id>,
    /// Told only when no origin tells it.
    parent: Option<Parent>,
    content: Content,
}

impl Run {
    fn end(&self) -> u32 {
        self.clock + self.len
    }

    fn is_deleted(&self) -> bool {
        matches!(self.content, Content::Deleted)
    }

    /// Append `next` if that continues this run.
    fn absorb(&mut self, client: u64, next: &Run) -> bool {
        let last = Id {
            client,
            clock: self.end() - 1,
        };
        if next.origin != Some(last) || next.right_origin != self.right_origin {
            return false;
        }
        match (&mut self.content, &next.content) {
            (Content::Deleted, Content::Deleted) => {}
            (Content::Text(text), Content::Text(more)) => text.push_str(more),
            _ => return false,
        }
        self.len += next.len;
        true
    }

    fn write(&self, out: &mut Vec<u8>) {
        let mut info = match self.content {
            Content::Deleted => DELETED,
            Content::Text(_) => TEXT,
            Content::Value(_) => VALUES,
        };
        if self.origin.is_some() {
            info |= HAS_ORIGIN;
        }
        if self.right_origin.is_some() {
            info |= HAS_RIGHT_ORIGIN;
        }
        let key = self.parent.as_ref().and_then(|p| p.key.as_ref());
        if key.is_some() {
            info |= HAS_KEY;
        }
        out.push(info);
        for id in [self.origin, self.right_origin].into_iter().flatten() {
            write_uint(out, id.client);
            write_uint(out, id.clock.into());
        }
        if let Some(parent) = &self.parent {
            write_uint(out, 1);
            write_string(out, &parent.name);
        }
        if let Some(key) = key {
            write_string(out, key);
        }
        match &self.content {
            Content::Deleted => write_uint(out, self.len.into()),
            Content::Text(text) => write_string(out, text),
            Content::Value(value) => {
                write_uint(out, 1);
                out.extend_from_slice(value);
            }
        }
    }
}

/// The clock after the last of `runs`.
fn end(runs: &[Run]) -> u32 {
    runs.last().map_or(0, Run::end)
}

/// Cut `runs` so that one starts at each of the clocks `at` they cover. `at` is
/// sorted and without duplicates.
fn cut(client: u64, runs: Vec<Run>, at: &[u32]) -> Vec<Run> {
    let mut at = at.iter().copied().peekable();
    let mut pieces = Vec::with_capacity(runs.len());
    for mut run in runs {
        while at.next_if(|&clock| clock <= run.clock).is_some() {}
        let mut starts = vec![run.clock];
        starts.extend(std::iter::from_fn(|| {
            at.next_if(|&clock| clock < run.end())
        }));
        if starts.len() == 1 {
            pieces.push(run);
            continue;
        }
        let contents = match &run.content {
            Content::Text(text) => split_text(text, run.clock, &starts[1..]),
            content => vec![content.clone(); starts.len()],
        };
        let ends = starts[1..].iter().copied().chain([run.end()]);
        for ((&clock, end), content) in starts.iter().zip(ends).zip(contents) {
            let origin = if clock == run.clock {
                run.origin
            } else {
                Some(Id {
                    client,
                    clock: clock - 1,
                })
            };
            pieces.push(Run {
                clock,
                len: end - clock,
                origin,
                right_origin: run.right_origin,
                parent: run.parent.take(),
                content,
            });
        }
    }
    pieces
}

/// Split `text`, whose first unit has the clock `clock`, at the clocks `at`.
fn split_text(text: &str, mut clock: u32, at: &[u32]) -> Vec<Content> {
    let mut at = at.iter().copied().peekable();
    let mut pieces = Vec::with_capacity(at.len() + 1);
    let mut piece = String::new();
    for c in text.chars() {
        if at.next_if_eq(&clock).is_some() {
            pieces.push(Content::Text(std::mem::take(&mut piece)));
        }
        let units = c.len_utf16() as u32;
        if units == 2 && at.next_if_eq(&(clock + 1)).is_some() {
            // Yjs, too, gives up a character that is cut in half.
            piece.push(char::REPLACEMENT_CHARACTER);
            pieces.push(Content::Text(std::mem::take(&mut piece)));
            piece.push(char::REPLACEMENT_CHARACTER);
        } else {
            piece.push(c);
        }
        clock += units;
    }
    pieces.push(Content::Text(piece));
    pieces
}

/// Delete what `ranges`, sorted by their start, cover of `runs`. Whether any of
/// it was not deleted yet.
fn delete(client: u64, runs: &mut Vec<Run>, ranges: &[Range<u32>]) -> bool {
    let mut at: Vec<u32> = ranges.iter().flat_map(|r| [r.start, r.end]).collect();
    at.sort_unstable();
    at.dedup();
    *runs = cut(client, std::mem::take(runs), &at);
    let mut ranges = ranges.iter().peekable();
    let mut covered = 0;
    let mut changed = false;
    for run in runs {
        while let Some(range) = ranges.next_if(|range| range.start <= run.clock) {
            covered = covered.max(range.end);
        }
        if run.clock < covered && !run.is_deleted() {
            run.content = Content::Deleted;
            changed = true;
        }
    }
    changed
}

/// What a client knows of a document: for every client that edited it, the
/// clock up to which it has the operations.
pub type Known = HashMap<u64, u32>;

/// Read the state vector a client sends to ask for what it is missing.
pub fn read_known(state_vector: &[u8]) -> Option<Known> {
    let mut input = Reader(state_vector);
    let mut known = Known::new();
    for _ in 0..input.uint()? {
        known.insert(input.client()?, input.clock()?);
    }
    input.0.is_empty().then_some(known)
}

/// The operations of an update, and what it deletes.
#[derive(Default)]
struct Update {
    clients: BTreeMap<u64, Vec<Run>>,
    deleted: BTreeMap<u64, Vec<Range<u32>>>,
}

impl Update {
    fn is_empty(&self) -> bool {
        self.clients.is_empty() && self.deleted.is_empty()
    }

    /// Whether it continues, or refers to, what one of `clients` did.
    fn refers_to(&self, clients: &BTreeMap<u64, Vec<Run>>) -> bool {
        let origins = self.clients.values().flatten().flat_map(|run| {
            let ids = [run.origin, run.right_origin];
            ids.into_iter().flatten().map(|id| id.client)
        });
        let mut mentioned = self.clients.keys().chain(self.deleted.keys());
        mentioned.any(|client| clients.contains_key(client))
            || origins.into_iter().any(|c| clients.contains_key(&c))
    }
}

/// A document whose text has the name `text`.
#[derive(Debug, Clone, PartialEq)]
pub struct Document {
    text: &'static str,
    /// The runs of every client, from clock 0 on and without gaps.
    clients: BTreeMap<u64, Vec<Run>>,
}

impl Document {
    /// Read a state.
    pub fn read(text: &'static str, state: &[u8]) -> Result<Self, Refused> {
        let empty = Self {
            text,
            clients: BTreeMap::new(),
        };
        Ok(empty.merge(state)?.unwrap_or(empty))
    }

    /// A new document that holds `content`. The same as the dashboard's
    /// `seedDoc` makes, operation for operation, so that a client that started
    /// from the same text can merge with the server.
    pub fn seed(text: &'static str, content: &str) -> Self {
        // FNV-1a
        let client = content.encode_utf16().fold(0x811c_9dc5, |hash: u32, unit| {
            (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193)
        });
        let len = content.encode_utf16().count() as u32;
        let length = Run {
            clock: 0,
            len: 1,
            origin: None,
            right_origin: None,
            parent: Some(Parent {
                name: "seed".into(),
                key: Some("length".into()),
            }),
            content: Content::Value(encode_integer(len)),
        };
        let mut document = Self {
            text,
            clients: BTreeMap::from([(client.into(), vec![length])]),
        };
        document.insert(client.into(), content);
        document
    }

    /// Whether nobody ever wrote to it.
    pub fn is_blank(&self) -> bool {
        self.clients.is_empty()
    }

    /// The document with `update` merged into it; `None` if that has nothing
    /// new.
    pub fn merge(&self, update: &[u8]) -> Result<Option<Self>, Refused> {
        let update = Reader(update).update(self.text).ok_or(Refused::Malformed)?;
        if update.is_empty() {
            return Ok(None);
        }
        if self.has_text() && !update.refers_to(&self.clients) {
            return Err(Refused::Unrelated);
        }
        let mut merged = self.clone();
        let mut changed = false;
        let mut deleted = update.deleted;
        for (client, runs) in update.clients {
            let gone = runs.iter().filter(|run| run.is_deleted());
            let gone: Vec<_> = gone.map(|run| run.clock..run.end()).collect();
            if !gone.is_empty() {
                deleted.entry(client).or_default().extend(gone);
            }
            let known = merged.clients.entry(client).or_default();
            let known_end = end(known);
            if runs.first().is_none_or(|run| run.clock > known_end) {
                return Err(Refused::Unrelated);
            }
            let new = cut(client, runs, &[known_end]).into_iter();
            let had = known.len();
            known.extend(new.filter(|run| run.clock >= known_end));
            changed |= known.len() > had;
        }
        for (client, mut ranges) in deleted {
            let runs = merged.clients.entry(client).or_default();
            if ranges.iter().any(|range| range.end > end(runs)) {
                return Err(Refused::Unrelated);
            }
            ranges.sort_unstable_by_key(|range| range.start);
            changed |= delete(client, runs, &ranges);
        }
        if !changed {
            return Ok(None);
        }
        for (client, runs) in &mut merged.clients {
            runs.dedup_by(|run, before| before.absorb(*client, run));
        }
        // Clients could not apply an operation whose neighbours are missing.
        if merged.in_causal_order().is_none() {
            return Err(Refused::Unrelated);
        }
        Ok(Some(merged))
    }

    fn has_text(&self) -> bool {
        let mut runs = self.clients.values().flatten();
        runs.any(|run| matches!(run.content, Content::Text(_)))
    }

    /// Its state: everything there is to know.
    pub fn state(&self) -> Vec<u8> {
        self.missing_from(&Known::new())
    }

    /// The operations a client with `known` does not have yet, and all
    /// deletions.
    pub fn missing_from(&self, known: &Known) -> Vec<u8> {
        let mut out = Vec::new();
        // Yjs writes, and most easily reads, the highest clients first.
        let missing = self.clients.iter().rev().filter_map(|(client, runs)| {
            let from = known.get(client).copied().unwrap_or(0);
            let missing = &runs[runs.partition_point(|run| run.end() <= from)..];
            missing
                .split_first()
                .map(|(first, rest)| (*client, from, first, rest))
        });
        let missing: Vec<_> = missing.collect();
        write_uint(&mut out, missing.len() as u64);
        for (client, from, first, rest) in missing {
            write_uint(&mut out, rest.len() as u64 + 1);
            write_uint(&mut out, client);
            write_uint(&mut out, from.max(first.clock).into());
            // Of the first run the client may have the beginning.
            if let Some(run) = cut(client, vec![first.clone()], &[from]).last() {
                run.write(&mut out);
            }
            for run in rest {
                run.write(&mut out);
            }
        }

        let mut deleted: Vec<(u64, Vec<Range<u32>>)> = Vec::new();
        for (client, runs) in self.clients.iter().rev() {
            let mut ranges: Vec<Range<u32>> = Vec::new();
            for run in runs.iter().filter(|run| run.is_deleted()) {
                match ranges.last_mut() {
                    Some(range) if range.end == run.clock => range.end = run.end(),
                    _ => ranges.push(run.clock..run.end()),
                }
            }
            if !ranges.is_empty() {
                deleted.push((*client, ranges));
            }
        }
        write_uint(&mut out, deleted.len() as u64);
        for (client, ranges) in deleted {
            write_uint(&mut out, client);
            write_uint(&mut out, ranges.len() as u64);
            for range in ranges {
                write_uint(&mut out, range.start.into());
                write_uint(&mut out, (range.end - range.start).into());
            }
        }
        out
    }

    /// The state vector: how far it has the operations of every client.
    pub fn state_vector(&self) -> Vec<u8> {
        let mut out = Vec::new();
        write_uint(&mut out, self.clients.len() as u64);
        for (client, runs) in self.clients.iter().rev() {
            write_uint(&mut out, *client);
            write_uint(&mut out, end(runs).into());
        }
        out
    }

    /// The text. `None` if the document was made so that ordering it takes
    /// forever.
    pub fn text(&self) -> Option<String> {
        struct Placed<'a> {
            client: u64,
            run: &'a Run,
            in_text: bool,
            next: Option<usize>,
        }
        let document = self.cut_at_origins();
        let mut placed: Vec<Placed> = Vec::new();
        // Runs by the operations that others name as their neighbours.
        let mut by_first = HashMap::new();
        let mut by_last = HashMap::new();
        let mut start = None;
        let mut steps = 0;
        for (client, run) in document.in_causal_order()? {
            let left = match run.origin {
                Some(id) => Some(*by_last.get(&id)?),
                None => None,
            };
            let right = match run.right_origin {
                Some(id) => Some(*by_first.get(&id)?),
                None => None,
            };
            let in_text = match &run.parent {
                Some(parent) => parent.key.is_none(),
                None => {
                    let neighbour: usize = left.or(right)?;
                    placed[neighbour].in_text
                }
            };
            let this = placed.len();
            let last = run.end() - 1;
            by_first.insert(
                Id {
                    client,
                    clock: run.clock,
                },
                this,
            );
            by_last.insert(
                Id {
                    client,
                    clock: last,
                },
                this,
            );
            placed.push(Placed {
                client,
                run,
                in_text,
                next: None,
            });
            if !in_text {
                continue;
            }

            // Between the two neighbours others may have inserted something at
            // the same time. Where to go among that is Yjs's `Item.integrate`:
            // `seen` are its `itemsBeforeOrigin`, and those of the current
            // round its `conflictingItems`.
            let mut before = left;
            let mut seen = HashMap::new();
            let mut round = 0;
            let mut other = left.map_or(start, |left| placed[left].next);
            while let Some(o) = other.filter(|_| other != right) {
                steps += 1;
                if steps > MAX_ORDERING_STEPS {
                    return None;
                }
                seen.insert(o, round);
                let theirs = placed[o].run;
                if theirs.origin == run.origin {
                    if placed[o].client < client {
                        before = Some(o);
                        round += 1;
                    } else if theirs.right_origin == run.right_origin {
                        break;
                    }
                } else {
                    let origin = theirs.origin.and_then(|id| by_last.get(&id));
                    let Some(&seen_in) = origin.and_then(|origin| seen.get(origin)) else {
                        break;
                    };
                    if seen_in != round {
                        before = Some(o);
                        round += 1;
                    }
                }
                other = placed[o].next;
            }
            match before {
                Some(before) => placed[this].next = placed[before].next.replace(this),
                None => placed[this].next = start.replace(this),
            }
        }

        let mut text = String::new();
        let mut next = start;
        while let Some(this) = next {
            if let Content::Text(part) = &placed[this].run.content {
                text.push_str(part);
            }
            next = placed[this].next;
        }
        Some(text)
    }

    /// Replace the text, as an edit of a client that only makes this one.
    pub fn replace_text(&mut self, content: &str) {
        for run in self.clients.values_mut().flatten() {
            if matches!(run.content, Content::Text(_)) {
                run.content = Content::Deleted;
            }
        }
        let mut client = u64::from(rand::random::<u32>());
        while self.clients.contains_key(&client) {
            client = u64::from(rand::random::<u32>());
        }
        self.insert(client, content);
    }

    /// Insert `content` as the next operations of `client`.
    fn insert(&mut self, client: u64, content: &str) {
        if content.is_empty() {
            return;
        }
        let runs = self.clients.entry(client).or_default();
        runs.push(Run {
            clock: end(runs),
            len: content.encode_utf16().count() as u32,
            origin: None,
            right_origin: None,
            parent: Some(Parent {
                name: self.text.into(),
                key: None,
            }),
            content: Content::Text(content.into()),
        });
    }

    /// The same document, with no run that something was inserted into.
    fn cut_at_origins(&self) -> Self {
        let mut at: HashMap<u64, Vec<u32>> = HashMap::new();
        for run in self.clients.values().flatten() {
            if let Some(origin) = run.origin {
                at.entry(origin.client).or_default().push(origin.clock + 1);
            }
            if let Some(origin) = run.right_origin {
                at.entry(origin.client).or_default().push(origin.clock);
            }
        }
        let mut document = self.clone();
        for (client, runs) in &mut document.clients {
            if let Some(at) = at.get_mut(client) {
                at.sort_unstable();
                at.dedup();
                *runs = cut(*client, std::mem::take(runs), at);
            }
        }
        document
    }

    /// All runs with their clients, each after those its origins are in; `None`
    /// if one refers to an operation that is missing or comes after it.
    fn in_causal_order(&self) -> Option<Vec<(u64, &Run)>> {
        // For every client the next run and the clock before it.
        let mut done: HashMap<u64, (usize, u32)> = HashMap::new();
        let mut waiting: BTreeMap<Id, Vec<u64>> = BTreeMap::new();
        let mut ready: Vec<u64> = self.clients.keys().copied().collect();
        let mut order = Vec::new();
        while let Some(client) = ready.pop() {
            let (mut next, mut clock) = done.get(&client).copied().unwrap_or_default();
            for run in self.clients.get(&client)?.iter().skip(next) {
                let origins = [run.origin, run.right_origin].into_iter().flatten();
                let missing = origins.into_iter().find(|id| {
                    let theirs = done.get(&id.client).map_or(0, |done| done.1);
                    let have = if id.client == client { clock } else { theirs };
                    id.clock >= have
                });
                if let Some(id) = missing {
                    waiting.entry(id).or_default().push(client);
                    break;
                }
                order.push((client, run));
                next += 1;
                clock = run.end();
            }
            done.insert(client, (next, clock));
            let arrived = Id { client, clock: 0 }..Id { client, clock };
            while let Some((&id, _)) = waiting.range(arrived.clone()).next() {
                ready.extend(waiting.remove(&id).unwrap_or_default());
            }
        }
        let runs: usize = self.clients.values().map(Vec::len).sum();
        (order.len() == runs).then_some(order)
    }
}

/// Reads lib0's encoding. Everything is `None` when the input is not that.
struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let (bytes, rest) = self.0.split_at_checked(len)?;
        self.0 = rest;
        Some(bytes)
    }

    fn byte(&mut self) -> Option<u8> {
        self.bytes(1).map(|byte| byte[0])
    }

    fn uint(&mut self) -> Option<u64> {
        let mut value = 0;
        for shift in (0..56).step_by(7) {
            let byte = self.byte()?;
            value |= u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Some(value);
            }
        }
        None
    }

    fn client(&mut self) -> Option<u64> {
        self.uint().filter(|&client| client <= MAX_CLIENT)
    }

    fn clock(&mut self) -> Option<u32> {
        let clock = u32::try_from(self.uint()?).ok()?;
        (clock <= MAX_CLOCK).then_some(clock)
    }

    fn id(&mut self) -> Option<Id> {
        Some(Id {
            client: self.client()?,
            clock: self.clock()?,
        })
    }

    fn string(&mut self) -> Option<&'a str> {
        let len = usize::try_from(self.uint()?).ok()?;
        std::str::from_utf8(self.bytes(len)?).ok()
    }

    /// The end of a run that starts at `clock`.
    fn end_of(clock: u32, len: u32) -> Option<u32> {
        let end = clock.checked_add(len)?;
        (len > 0 && end <= MAX_CLOCK).then_some(end)
    }

    fn update(&mut self, text: &str) -> Option<Update> {
        let mut update = Update::default();
        for _ in 0..self.uint()? {
            let count = self.uint()?;
            let client = self.client()?;
            let mut clock = self.clock()?;
            let mut runs = Vec::new();
            for _ in 0..count {
                let run = self.run(clock, text)?;
                clock = Self::end_of(clock, run.len)?;
                runs.push(run);
            }
            if runs.is_empty() || update.clients.insert(client, runs).is_some() {
                return None;
            }
        }
        for _ in 0..self.uint()? {
            let client = self.client()?;
            let mut ranges = Vec::new();
            for _ in 0..self.uint()? {
                let clock = self.clock()?;
                let len = self.clock()?;
                ranges.push(clock..Self::end_of(clock, len)?);
            }
            if ranges.is_empty() || update.deleted.insert(client, ranges).is_some() {
                return None;
            }
        }
        self.0.is_empty().then_some(update)
    }

    fn run(&mut self, clock: u32, text: &str) -> Option<Run> {
        let info = self.byte()?;
        let origin = match info & HAS_ORIGIN {
            0 => None,
            _ => Some(self.id()?),
        };
        let right_origin = match info & HAS_RIGHT_ORIGIN {
            0 => None,
            _ => Some(self.id()?),
        };
        let parent = if origin.is_none() && right_origin.is_none() {
            // 1 is a type of the document itself, 0 one inside of another.
            if self.uint()? != 1 {
                return None;
            }
            let name = self.string()?.to_owned();
            let key = match info & HAS_KEY {
                0 if name != text => return None,
                0 => None,
                _ => Some(self.string()?.to_owned()),
            };
            Some(Parent { name, key })
        } else {
            None
        };
        let (content, len) = match info & CONTENT {
            DELETED => (Content::Deleted, self.clock()?),
            TEXT => {
                let text = self.string()?;
                let len = u32::try_from(text.encode_utf16().count()).ok()?;
                (Content::Text(text.to_owned()), len)
            }
            VALUES => {
                if self.uint()? != 1 {
                    return None;
                }
                (Content::Value(self.value()?.to_vec()), 1)
            }
            _ => return None,
        };
        Some(Run {
            clock,
            len,
            origin,
            right_origin,
            parent,
            content,
        })
    }

    /// A value that is not made of others.
    fn value(&mut self) -> Option<&'a [u8]> {
        let start = self.0;
        match self.byte()? {
            // undefined, null, true and false
            127 | 126 | 121 | 120 => {}
            // an integer
            125 => while self.byte()? >= 0x80 {},
            // a float, and what takes 64 bits
            124 => {
                self.bytes(4)?;
            }
            123 | 122 => {
                self.bytes(8)?;
            }
            119 => {
                self.string()?;
            }
            _ => return None,
        }
        Some(&start[..start.len() - self.0.len()])
    }
}

fn write_uint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

fn write_string(out: &mut Vec<u8>, string: &str) {
    write_uint(out, string.len() as u64);
    out.extend_from_slice(string.as_bytes());
}

/// `value` as a JavaScript number: the first byte has room for a sign.
fn encode_integer(value: u32) -> Vec<u8> {
    let first = (value & 0x3f) as u8;
    let mut out = vec![125];
    if value < 0x40 {
        out.push(first);
    } else {
        out.push(first | 0x80);
        write_uint(&mut out, (value >> 6).into());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Three people edited the first text at the same time. The states, and the
    /// texts they are compared with, are from yjs 13.6.31.
    const KIND: &str = "0101010004010c73797374656d50726f6d7074164265206b696e6420f09f9982\
        20616e6420627269656600";
    const KINDER: &str = "02010200c40106010702657203010001010c73797374656d50726f6d70740384\
        0102046b696e648401060f20f09f998220616e642062726965660101010003";
    const KINDLY: &str = "02020300c401060107026c79840113012102010004010c73797374656d50726f\
        6d7074074265206b696e648401060f20f09f998220616e6420627269656600";
    /// Inserted in the middle of the smiley, which takes two units.
    const SPLIT: &str = "02010400c401080109012d02010004010c73797374656d50726f6d70740b4265\
        206b696e6420efbfbd8401080defbfbd20616e6420627269656600";

    fn bytes(hex: &str) -> Vec<u8> {
        let digits: Vec<u8> = hex.bytes().filter(u8::is_ascii_hexdigit).collect();
        digits
            .chunks(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    fn read(state: &[u8]) -> Document {
        Document::read("systemPrompt", state).expect("a document")
    }

    fn blank() -> Document {
        read(&[0, 0])
    }

    #[test]
    fn a_seed_is_what_the_dashboard_makes_of_the_same_text() {
        // `seedDoc` of packages/dashboard/src/hooks/useCollabEditor.ts
        for (text, seed) in [
            ("", "0101c5bbf288080028010473656564066c656e677468017d0000"),
            (
                "You are FRIDAY 🤖.",
                "010297b69ddd050028010473656564066c656e677468017d1204010c73797374656d50726f\
                 6d707414596f75206172652046524944415920f09fa4962e00",
            ),
            (
                "Answer in one sentence, unless somebody asks for more. Never guess.",
                "010284d58eb7040028010473656564066c656e677468017d830104010c73797374656d5072\
                 6f6d707443416e7377657220696e206f6e652073656e74656e63652c20756e6c6573732073\
                 6f6d65626f64792061736b7320666f72206d6f72652e204e657665722067756573732e00",
            ),
        ] {
            let document = Document::seed("systemPrompt", text);
            assert_eq!(document.state(), bytes(seed), "{text}");
            assert_eq!(read(&bytes(seed)), document);
            assert_eq!(document.text().as_deref(), Some(text));
        }
    }

    #[test]
    fn states_merge_in_any_order_to_the_text_yjs_makes_of_them() {
        assert_eq!(
            read(&bytes(KIND)).text().as_deref(),
            Some("Be kind 🙂 and brief")
        );
        let states = [KIND, KINDER, KINDLY, SPLIT].map(bytes);
        for first in 0..4 {
            for step in [1, 3] {
                let merged = (0..4).fold(blank(), |document, i| {
                    let state = &states[(first + i * step) % 4];
                    document.merge(state).unwrap().unwrap_or(document)
                });
                assert_eq!(
                    merged.text().as_deref(),
                    Some("kinderly \u{fffd}-\u{fffd} and brief!")
                );
                assert_eq!(read(&merged.state()), merged);
                for state in &states {
                    assert_eq!(merged.merge(state), Ok(None), "nothing new in there");
                }
            }
        }
    }

    #[test]
    fn a_client_is_told_only_what_it_is_missing() {
        // What Y.encodeStateAsUpdate(kindly, Y.encodeStateVector(kind)) is.
        let known = read_known(&bytes("010114")).expect("a state vector");
        assert_eq!(
            read(&bytes(KINDLY)).missing_from(&known),
            bytes("01020300c401060107026c79840113012100")
        );
        // It may know the beginning of a run.
        let known = read_known(&bytes("010105")).expect("a state vector");
        let missing = read(&bytes(KIND)).missing_from(&known);
        assert_eq!(blank().merge(&missing), Err(Refused::Unrelated));
        let beginning = bytes("0101010004010c73797374656d50726f6d7074054265206b6900");
        let whole = read(&beginning).merge(&missing).unwrap().unwrap();
        assert_eq!(whole, read(&bytes(KIND)));
        assert_eq!(whole.state_vector(), bytes("010114"));
        assert_eq!(read_known(&bytes("0201")), None);
        assert_eq!(read_known(&bytes("ffffffff0f")), None);
    }

    #[test]
    fn another_document_is_not_appended() {
        let ours = Document::seed("systemPrompt", "Be brief.");
        let theirs = Document::seed("systemPrompt", "Be verbose.");
        assert_eq!(ours.merge(&theirs.state()), Err(Refused::Unrelated));
        // There is nothing to double in a document that has no text yet.
        let empty = Document::seed("systemPrompt", "");
        let merged = empty.merge(&theirs.state()).unwrap().unwrap();
        assert_eq!(merged.text().as_deref(), Some("Be verbose."));
    }

    #[test]
    fn replacing_the_text_is_an_edit_that_merges() {
        let kind = read(&bytes(KIND));
        let mut replaced = kind.clone();
        replaced.replace_text("Guess.");
        assert_eq!(replaced.text().as_deref(), Some("Guess."));
        let merged = kind.merge(&replaced.state()).unwrap().unwrap();
        assert_eq!(merged.text().as_deref(), Some("Guess."));
        assert_eq!(replaced.merge(&bytes(KIND)), Ok(None));
        replaced.replace_text("");
        assert_eq!(replaced.text().as_deref(), Some(""));
    }

    #[test]
    fn what_yjs_could_not_apply_is_refused() {
        // An operation next to one that is not there, or next to itself.
        for origin in ["0205", "0000"] {
            let update = bytes(&format!("0101000084{origin}017800"));
            assert_eq!(blank().merge(&update), Err(Refused::Unrelated), "{origin}");
        }
        // The deletion of something that never was.
        let update = bytes("00010101000a");
        assert_eq!(
            read(&bytes(KIND)).merge(&update).map(|d| d.is_some()),
            Ok(true)
        );
        let update = bytes("000101010015");
        assert_eq!(read(&bytes(KIND)).merge(&update), Err(Refused::Unrelated));
    }

    #[test]
    fn anything_but_a_text_and_plain_values_is_refused() {
        let map_entry = "0101010028016d016b01";
        let mut nested = bytes(map_entry);
        nested.extend([117, 1].repeat(100_000));
        let text = "0101010004";
        for (what, update) in [
            ("nothing", vec![]),
            ("a huge number of clients", bytes("ffffffff0f")),
            ("a huge number of operations", bytes("01ffffffff0f0100")),
            ("nested arrays", nested),
            ("another text", bytes(&format!("{text}01016d017800"))),
            ("a nested type", bytes(&format!("{text}000100017800"))),
            (
                "a length of 0",
                bytes(&format!("{text}010c73797374656d50726f6d70740000")),
            ),
            (
                "a clock past the end",
                bytes("0101 01feffffff07 04010c73797374656d50726f6d7074 027878 00"),
            ),
            ("more behind the end", bytes("000000")),
        ] {
            let merged = blank().merge(&update);
            assert_eq!(merged, Err(Refused::Malformed), "{what}");
        }
        // Whatever part of a state arrives.
        let state = bytes(KINDER);
        for len in 0..state.len() {
            assert_eq!(blank().merge(&state[..len]), Err(Refused::Malformed));
        }
    }

    #[test]
    fn ordering_a_document_that_was_made_to_be_slow_is_given_up() {
        // Everybody inserts after the first character, and before another one.
        let mut document = Document::seed("systemPrompt", &"x".repeat(2000));
        let seed = *document.clients.keys().next().unwrap();
        let id = |clock| {
            Some(Id {
                client: seed,
                clock,
            })
        };
        for client in 0..1990 {
            document.clients.insert(
                client,
                vec![Run {
                    clock: 0,
                    len: 1,
                    origin: id(1),
                    right_origin: id(3 + client as u32),
                    parent: None,
                    content: Content::Text("y".into()),
                }],
            );
        }
        assert_eq!(read(&document.state()), document);
        assert!(document.text().is_none());
    }
}
