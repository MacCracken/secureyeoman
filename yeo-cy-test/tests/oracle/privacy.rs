//! Prints what crates/sy-core/src/privacy answers, for tests/privacy.tcyr.
//! Built by privacy.sh around the real files: `privacy` is that source, unmodified, with the
//! versions of regex and serde_json that crates/Cargo.lock names.
//!
//! Every text it is asked about comes from privacy.json through `Gen`, which the test repeats.

#[allow(dead_code)]
mod privacy;

use privacy::{ClassificationEngine, redact};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// The two serializers for a single column, as db/agents.rs and db/outbound_webhooks.rs use them.
#[derive(serde::Serialize)]
struct Row {
    #[serde(serialize_with = "redact::serialize_env_masked")]
    env: Option<Value>,
    #[serde(serialize_with = "redact::serialize_is_set")]
    set: Option<String>,
}

struct Gen<'a> {
    x: u64,
    noise: &'a [Value],
}

impl Gen<'_> {
    /// xorshift64, its high bits.
    fn below(&mut self, n: usize) -> usize {
        self.x ^= self.x << 13;
        self.x ^= self.x >> 7;
        self.x ^= self.x << 17;
        ((self.x >> 33) % n as u64) as usize
    }
    fn noise(&mut self, out: &mut String) {
        let i = self.below(self.noise.len());
        out.push_str(self.noise[i].as_str().unwrap());
    }
    /// A string as it is, or [choices, least, most]: that many picks.
    fn piece(&mut self, p: &Value, out: &mut String) {
        if let Some(s) = p.as_str() {
            return out.push_str(s);
        }
        let (choices, lo, hi) = (
            p[0].as_array().unwrap(),
            p[1].as_u64().unwrap(),
            p[2].as_u64().unwrap(),
        );
        for _ in 0..lo as usize + self.below((hi - lo + 1) as usize) {
            let i = self.below(choices.len());
            out.push_str(choices[i].as_str().unwrap());
        }
    }
    /// One template with about a sixth of its pieces dropped, doubled, replaced or pushed along.
    fn template(&mut self, topic: &Value, out: &mut String) {
        let all = topic.as_array().unwrap();
        let i = self.below(all.len());
        for p in all[i].as_array().unwrap() {
            // 0 drops the piece, 1 doubles it, 2 replaces it, 3 puts noise before it.
            let edit = self.below(24);
            if edit == 1 {
                self.piece(p, out)
            }
            if edit == 2 || edit == 3 {
                self.noise(out)
            }
            if edit != 0 && edit != 2 {
                self.piece(p, out)
            }
        }
    }
    fn text(&mut self, topic: &Value) -> String {
        let mut out = String::new();
        if self.below(2) == 0 {
            self.noise(&mut out)
        }
        self.template(topic, &mut out);
        if self.below(2) == 0 {
            self.noise(&mut out)
        }
        if self.below(3) == 0 {
            self.template(topic, &mut out)
        }
        out
    }
}

/// sensitive|level|rules|redacted
fn answer(engine: &ClassificationEngine, text: &str) -> String {
    let c = engine.classify(text);
    format!(
        "{}|{}|{}|{}\n",
        redact::is_sensitive_key(text) as u8,
        c.level as u8,
        c.rules_triggered.join(","),
        redact::redact_string(text)
    )
}

fn hash(b: &[u8]) -> String {
    Sha256::digest(b)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// "name: count sha256" of the code points `f` holds for, one decimal per line.
fn charset(name: &str, f: impl Fn(char, &str) -> bool) {
    let mut list = String::new();
    let mut n = 0;
    for c in '\0'..=char::MAX {
        if f(c, c.encode_utf8(&mut [0; 4])) {
            list += &format!("{}\n", c as u32);
            n += 1;
        }
    }
    println!("{name}: {n} {}", hash(list.as_bytes()));
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let input: Value = serde_json::from_str(&std::fs::read_to_string(&args[0]).unwrap()).unwrap();
    let count: usize = args[1].parse().unwrap();
    let engine = ClassificationEngine::new();
    // `privacy.json count topic seed`: the answers, and on stderr the texts, to look at.
    // `privacy.json 0 classify < text`: the answer for one text.
    if args.get(2).is_some_and(|a| a == "classify") {
        let text = std::io::read_to_string(std::io::stdin()).unwrap();
        println!(
            "{}",
            serde_json::to_string(&engine.classify(&text)).unwrap()
        );
        return print!("{}", answer(&engine, &text));
    }
    if let Some(topic) = args.get(2) {
        let mut g = Gen {
            x: args[3].parse().unwrap(),
            noise: input["noise"].as_array().unwrap(),
        };
        for _ in 0..count {
            let text = g.text(&input["topics"][topic]);
            eprintln!("{text:?}");
            print!("{}", answer(&engine, &text));
        }
        return;
    }

    println!("texts: {count}");
    for (topic, templates) in input["topics"].as_object().unwrap() {
        let mut g = Gen {
            x: 88172645463325252,
            noise: input["noise"].as_array().unwrap(),
        };
        let (mut all, mut flagged, mut changed) = (String::new(), 0, 0);
        for _ in 0..count {
            let text = g.text(templates);
            let a = answer(&engine, &text);
            flagged += (a.as_bytes()[2] != b'1') as u32;
            changed += (redact::redact_string(&text) != text) as u32;
            all += &a;
        }
        println!(
            "topic {topic}: {flagged} {changed} {}",
            hash(all.as_bytes())
        );
    }

    for (name, text) in input["cases"].as_object().unwrap() {
        print!("case {name}: {}", answer(&engine, text.as_str().unwrap()));
    }
    // A long text that a careless matcher takes quadratic time over: [before, unit, times, after].
    for (name, t) in input["hostile"].as_object().unwrap() {
        let [before, unit, after] = [0, 1, 3].map(|i| t[i].as_str().unwrap());
        let text = format!(
            "{before}{}{after}",
            unit.repeat(t[2].as_u64().unwrap() as usize)
        );
        println!(
            "hostile {name}: {}",
            hash(answer(&engine, &text).as_bytes())
        );
    }

    let [word, digit, space, alpha] =
        [r"^\w$", r"^\d$", r"^\s$", r"(?i)^[a-z]$"].map(|p| Regex::new(p).unwrap());
    charset("word", |_, s| word.is_match(s));
    charset("digit", |_, s| digit.is_match(s));
    charset("space", |_, s| space.is_match(s));
    charset("letter", |_, s| alpha.is_match(s));
    // What to_lowercase makes an ASCII letter of, besides A-Z: the keywords are searched in that.
    let lower: Vec<String> = ('\u{80}'..=char::MAX)
        .filter(|c| c.to_lowercase().any(|l| l.is_ascii()))
        .map(|c| format!("U+{:04X}", c as u32))
        .collect();
    println!("lowercase to ascii: {}", lower.join(" "));

    for d in input["documents"].as_array().unwrap() {
        println!("document: {}", redact::redacted(d));
    }
    let envs = input["environments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| Some(e.clone()));
    for (env, set) in envs
        .chain([None])
        .zip([Some("x"), Some(""), None].into_iter().cycle())
    {
        println!(
            "row: {}",
            serde_json::to_string(&Row {
                env,
                set: set.map(String::from)
            })
            .unwrap()
        );
    }
    println!(
        "classified: {}",
        serde_json::to_string(&engine.classify("SSN 123-45-6789, Top Secret")).unwrap()
    );
}
