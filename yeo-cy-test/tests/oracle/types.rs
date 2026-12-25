//! Prints what crates/sy-core/src/types accepts and writes back, for tests/types.tcyr.
//! Built by types.sh around the real module: `types` is that source, unmodified.
//!
//! Each output line is `what TAB input TAB answer`. The answer is the value serialised again, or
//! `-` for a refusal. A control byte, `~` or a byte that is not UTF-8 is written `~XX`.
//!   a type name   the input is JSON, read with serde_json::from_slice
//!   toml          the input is a file for CoreConfig::from_toml_file
//!   load          the input is `KEY=VALUE` settings for CoreConfig::load: environment variables,
//!                 with a `/` in the key a file holding `port = VALUE`, and as `explicit` the path
//!                 to load. `~XX` in a VALUE is a byte again. For a refusal the answer is the start of the error's text
//! With `-`, answers `what TAB input` lines from stdin instead of the fixtures below.

#[path = "types/mod.rs"]
mod types;

use serde::{Serialize, de::DeserializeOwned};
use std::collections::BTreeMap;
use std::io::BufRead;
use std::path::Path;
use types::{CoreConfig, api, auth, config, memory};

fn escape(b: &[u8]) -> String {
    let mut out = String::new();
    for chunk in b.utf8_chunks() {
        for c in chunk.valid().chars() {
            if c < ' ' || c == '~' { out += &format!("~{:02X}", c as u32) } else { out.push(c) }
        }
        for b in chunk.invalid() {
            out += &format!("~{b:02X}");
        }
    }
    out
}

fn unescape(s: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'~' {
            out.push(u8::from_str_radix(std::str::from_utf8(&s[i + 1..i + 3]).unwrap(), 16).unwrap());
            i += 3;
        } else {
            out.push(s[i]);
            i += 1;
        }
    }
    out
}

fn echo<T: DeserializeOwned + Serialize>(doc: &[u8]) -> Option<String> {
    let v: T = serde_json::from_slice(doc).ok()?;
    Some(serde_json::to_string(&v).unwrap())
}

/// A HashMap serialises in random order: its keys are put in byte order here.
fn sorted(json: String, maps: &[&std::collections::HashMap<String, String>]) -> String {
    maps.iter().fold(json, |json, m| {
        let ordered: BTreeMap<_, _> = m.iter().collect();
        json.replacen(&serde_json::to_string(m).unwrap(), &serde_json::to_string(&ordered).unwrap(), 1)
    })
}

fn answer(what: &str, input: &[u8]) -> Option<String> {
    match what {
        "ApiError" => echo::<api::ApiError>(input),
        "HealthResponse" => echo::<api::HealthResponse>(input),
        "PaginatedResponse<KnowledgeEntry>" => echo::<api::PaginatedResponse<memory::KnowledgeEntry>>(input),
        "PaginatedResponse<Memory>" => {
            let r: api::PaginatedResponse<memory::Memory> = serde_json::from_slice(input).ok()?;
            Some(sorted(serde_json::to_string(&r).unwrap(), &r.items.iter().map(|m| &m.context).collect::<Vec<_>>()))
        }
        // It has no Serialize: its fields, and safe_limit().
        "PaginationQuery" => {
            let q: api::PaginationQuery = serde_json::from_slice(input).ok()?;
            Some(format!("{} {} {}", q.offset, q.limit, q.safe_limit()))
        }
        "AuthUser" => echo::<auth::AuthUser>(input),
        "Permission" => echo::<auth::Permission>(input),
        "CoreConfig" => echo::<config::CoreConfig>(input),
        "TlsConfig" => echo::<config::TlsConfig>(input),
        "CorsConfig" => echo::<config::CorsConfig>(input),
        "KnowledgeEntry" => echo::<memory::KnowledgeEntry>(input),
        "Memory" => {
            let m: memory::Memory = serde_json::from_slice(input).ok()?;
            Some(sorted(serde_json::to_string(&m).unwrap(), &[&m.context]))
        }
        "toml" => {
            std::fs::write("input.toml", input).unwrap();
            let c = CoreConfig::from_toml_file(Path::new("input.toml")).ok()?;
            Some(serde_json::to_string(&c).unwrap())
        }
        "load" => Some(load(std::str::from_utf8(input).unwrap())),
        _ => panic!("unknown: {what}"),
    }
}

/// Runs CoreConfig::load in an empty directory with exactly these settings.
fn load(settings: &str) -> String {
    let mut explicit = None;
    let start = std::env::current_dir().unwrap();
    std::fs::create_dir("load").unwrap();
    std::env::set_current_dir("load").unwrap();
    for (k, _) in std::env::vars_os() {
        unsafe { std::env::remove_var(k) };
    }
    for (k, v) in settings.split(' ').filter_map(|s| s.split_once('=')) {
        if k == "explicit" {
            explicit = Some(Path::new(v));
        } else if k.contains('/') {
            std::fs::create_dir_all(Path::new(k).parent().unwrap()).unwrap();
            std::fs::write(k, [b"port = ", &unescape(v.as_bytes())[..]].concat()).unwrap();
        } else {
            use std::os::unix::ffi::OsStringExt;
            unsafe { std::env::set_var(k, std::ffi::OsString::from_vec(unescape(v.as_bytes()))) };
        }
    }
    let answer = match CoreConfig::load(explicit) {
        Ok(c) => serde_json::to_string(&c).unwrap(),
        Err(e) => e.to_string().split(": ").next().unwrap().to_owned(),
    };
    std::env::set_current_dir(start).unwrap();
    std::fs::remove_dir_all("load").unwrap();
    answer
}

fn show(what: &str, input: &[u8]) {
    println!("{what}\t{}\t{}", escape(input), answer(what, input).map_or("-".into(), |a| escape(a.as_bytes())));
}

/// One object of each type with every field present, as `(name, value)` pairs in declaration order.
const KNOWLEDGE: &[(&str, &str)] = &[
    ("id", r#""k-1""#), ("personalityId", r#""p-1""#), ("topic", r#""Käse""#), ("content", r#""a\nb""#),
    ("source", r#""doc""#), ("confidence", "0.75"), ("supersedes", r#""k-0""#), ("createdAt", "1700000000000"),
    ("updatedAt", "1700000000001"),
];
const SAMPLES: &[(&str, &[(&str, &str)])] = &[
    ("ApiError", &[("error", r#""not found""#), ("statusCode", "404")]),
    ("HealthResponse", &[
        ("status", r#""ok""#), ("version", r#""0.5.5""#), ("uptimeSeconds", "12.5"), ("environment", r#""production""#),
    ]),
    ("PaginatedResponse<KnowledgeEntry>", &[("items", "[]"), ("total", "3"), ("offset", "2"), ("limit", "20")]),
    ("PaginationQuery", &[("offset", "40"), ("limit", "50")]),
    ("AuthUser", &[
        ("userId", r#""u-1""#), ("role", r#""operator""#), ("displayName", r#""Zoë""#), ("tenantId", r#""t-1""#),
    ]),
    ("Permission", &[("resource", r#""brain""#), ("action", r#""read""#)]),
    ("CoreConfig", &[
        ("host", r#""0.0.0.0""#), ("port", "8080"), ("databaseUrl", r#""postgres://db/sy""#), ("environment", r#""test""#),
        ("tls", r#"{"enabled":true}"#), ("cors", r#"{"enabled":false}"#),
    ]),
    ("TlsConfig", &[
        ("enabled", "true"), ("certPath", r#""/c.pem""#), ("keyPath", r#""/k.pem""#), ("caPath", r#""/ca.pem""#),
    ]),
    ("CorsConfig", &[("enabled", "false"), ("allowedOrigins", r#"["https://a.example","https://b.example"]"#)]),
    ("Memory", &[
        ("id", r#""m-1""#), ("personalityId", r#""p-1""#), ("type", r#""semantic""#), ("content", r#""text""#),
        ("source", r#""chat""#), ("context", r#"{"a":"1","b":"2"}"#), ("importance", "0.5"), ("accessCount", "7"),
        ("lastAccessedAt", "1700000000002"), ("expiresAt", "1800000000000"), ("createdAt", "1700000000000"),
        ("updatedAt", "1700000000001"),
    ]),
    ("KnowledgeEntry", KNOWLEDGE),
];

fn object<'a>(fields: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let members: Vec<_> = fields.into_iter().map(|(k, v)| format!("\"{k}\":{v}")).collect();
    format!("{{{}}}", members.join(","))
}

/// Every field missing, null, of each JSON type, given twice; the array form at every length.
fn systematic(what: &str, fields: &[(&str, &str)]) {
    show(what, object(fields.iter().copied()).as_bytes());
    show(what, object(fields.iter().rev().copied()).as_bytes());
    for (i, f) in fields.iter().enumerate() {
        let with = |v| fields.iter().enumerate().map(move |(j, g)| if i == j { (g.0, v) } else { *g });
        show(what, object(fields.iter().enumerate().filter(|(j, _)| *j != i).map(|(_, g)| *g)).as_bytes());
        for v in ["null", "\"x\"", "1", "-1", "1.5", "true", "[]", "{}"] {
            show(what, object(with(v)).as_bytes());
        }
        show(what, object(fields.iter().copied().chain([*f])).as_bytes());
    }
    let mut values: Vec<_> = fields.iter().map(|f| f.1).collect();
    values.push("null");
    for n in 0..=values.len() {
        show(what, format!("[{}]", values[..n].join(",")).as_bytes());
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("-") {
        for line in std::io::stdin().lock().split(b'\n') {
            let line = line.unwrap();
            let tab = line.iter().position(|b| *b == b'\t').unwrap();
            show(std::str::from_utf8(&line[..tab]).unwrap(), &unescape(&line[tab + 1..]));
        }
        return;
    }
    for (what, fields) in SAMPLES {
        systematic(what, fields);
    }

    // Documents: what is JSON, what follows it, white space, duplicate and unknown members.
    for doc in [
        "", " ", "null", "true", "1", "\"x\"", "{", "}", "[", "{}x", "[]", "{}", "{\"error\"", "{\"error\":", "{\"error\":\"x\"",
        "{\"error\":\"x\",", "{\"error\":\"x\",}", "{\"error\":\"x\",\"statusCode\":1,}", "{,\"error\":\"x\",\"statusCode\":1}",
        "{\"error\":\"x\" \"statusCode\":1}", "{\"error\" \"x\",\"statusCode\":1}", "{\"error\",\"x\",\"statusCode\":1}", "{\"error\":\"x\",\"statusCode\":1]",
        "{error:\"x\",\"statusCode\":1}", "{'error':'x','statusCode':1}", "{\"error\":\"x\",\"statusCode\":1} ",
        "\n\t\r {\n\t\r \"error\"\n\t\r :\n\t\r \"x\"\n\t\r ,\n\t\r \"statusCode\"\n\t\r :\n\t\r 1\n\t\r }\n\t\r ",
        "{\"error\":\"x\",\"statusCode\":1}\u{b}", "\u{c}{\"error\":\"x\",\"statusCode\":1}", "{\"error\":\"x\",\"statusCode\":1}\0",
        "\u{feff}{\"error\":\"x\",\"statusCode\":1}", "{\"error\":\"x\",\"statusCode\":1}{}", "{\"error\":\"x\",\"statusCode\":1}//",
        "[\"x\",1]", "[ \"x\" , 1 ]", "[\"x\" 1]", "[\"x\",1,]", "[\"x\",1}", "[\"x\",1,2]", "[,\"x\",1]", "[\"x\",]",
        "{\"error\":\"x\",\"status_code\":1}", "{\"error\":\"x\",\"StatusCode\":1}", "{\"error\":\"x\",\"statusCode \":1}",
        "{\"\\u0065rror\":\"x\",\"statusCode\":1}", "{\"\\u0065rror\":\"x\",\"error\":\"y\",\"statusCode\":1}",
    ] {
        show("ApiError", doc.as_bytes());
    }
    // A member no type declares is only skimmed.
    let deep = |n| format!("{}{}", "[".repeat(n), "]".repeat(n));
    for v in [
        "1", "null", "{\"a\":[1,{\"b\":null}]}", "[]", "{}", "[1,2,]", "[1 2]", "[1}", "{\"a\":1]", "{\"a\"}", "{\"a\",1}", "{\"a\":}", "{1:2}",
        "{\"a\":1,}", "{\"a\":1,\"a\":2}", "nul", "nulls", "True", "tru", "falsy", "1e999", "-1e999", "123456789012345678901234567890",
        "-", "01", "1.", ".5", "1e", "1e+", "+1", "-0", "0x1", "--1", "1.5.5", "\"\\ud800\"", "\"\\ud800\\u0041\"", "\"\\udc00\"",
        "\"\\u12g4\"", "\"\\u123g\"", "\"\\u123\"", "\"\\x41\"", "\"\\", "\"", "\"a\tb\"", "\"a\0b\"", "\"\u{1f}\"", "\" \u{7f}\"", "{\"\\ud800\":1}", "{\"a\tb\":1}",
        "\"\\\"\\\\\\/\\b\\f\\n\\r\\t\\uABCD\"", "[[],[],{}]", "[[[1],[2]],[[3]]]", &deep(200), &deep(200).replace("]]", "]"),
    ] {
        show("ApiError", format!("{{\"x\":{v},\"error\":\"e\",\"statusCode\":1}}").as_bytes());
    }
    for k in ["\\ud800", "é", "", "\\q", "error\\u0000"] {
        show("ApiError", format!("{{\"error\":\"e\",\"{k}\":1,\"statusCode\":1,\"{k}\":2}}").as_bytes());
    }
    for doc in [
        &b"{\"error\":\"a\xffb\",\"statusCode\":1}"[..], b"{\"error\":\"e\",\"statusCode\":1,\"x\":\"a\xffb\"}",
        b"{\"error\":\"e\",\"statusCode\":1,\"x\":{\"a\xffb\":1}}", b"{\"error\":\"e\",\"statusCode\":1,\"a\xffb\":1}",
        b"{\"error\":\"\xc0\xaf\",\"statusCode\":1}", b"{\"error\":\"\xed\xa0\x80\",\"statusCode\":1}",
        b"{\"error\":\"\xf4\x90\x80\x80\",\"statusCode\":1}", b"{\"error\":\"\xe2\x82\",\"statusCode\":1}", b"\xff",
    ] {
        show("ApiError", doc);
    }
    // Strings a type declares.
    for s in [
        "", "é ☕ 𝄞 中文", "\\u00e9\\u2615\\ud834\\udd1e", "\\\"\\\\\\/\\b\\f\\n\\r\\t", "\\u0000\\u0001\\u001f\\u007f", "/", "\u{7f}",
        "\u{2028}\u{2029}", "<script>&'", "\\ud800", "\\udc00", "\\ud800x", "\\ud800\\n", "\\ud800\\u0041", "\\udc00\\ud800", "\\uD834\\uDD1E",
        "\\u12g4", "\\u12", "\\a", "\\", "\n", "\t", "~", "a\\u0022b", "\u{fffd}\u{ffff}\u{10ffff}",
    ] {
        show("ApiError", format!("{{\"error\":\"{s}\",\"statusCode\":1}}").as_bytes());
    }
    // Integers.
    for n in [
        "0", "65535", "65536", "-0", "-1", "1.0", "1e2", "00", "01", "4294967297", "18446744073709551615", "18446744073709551616", "1e", "1 ",
    ] {
        show("ApiError", format!("[\"e\",{n}]").as_bytes());
    }
    for n in [
        "0", "9223372036854775807", "9223372036854775808", "18446744073709551615", "18446744073709551616",
        "99999999999999999999999", "-0", "-1", "-9223372036854775808", "1.0", "1e3", "007", "1000", "1001",
    ] {
        show("PaginationQuery", format!("{{\"offset\":{n},\"limit\":{n}}}").as_bytes());
        let entry = |v: &str| object(SAMPLES[9].1.iter().map(|f| if f.0 == "expiresAt" || f.0 == "createdAt" { (f.0, v) } else { *f }));
        show("Memory", entry(n).as_bytes());
    }
    // Floats: the text, the power-of-ten scaling serde_json does without `float_roundtrip`, its range.
    for n in [
        "0", "-0", "0.0", "-0.0", "1", "-1", "100", "1.0", "1.50", "0.1", "-0.1", "3.14159", "0.30000000000000004", "1e5", "1E5", "1e+5", "1e-5",
        "12345.678e3", "0.00001", "0.00002", "0.000001", "0.0000015", "1e-7", "999999999999999", "9999999999999998", "1e15", "1e16", "1.5e16",
        "1e17", "1e20", "1e21", "1e22", "1e23", "1.2e34", "9007199254740993", "9223372036854775807", "9223372036854775808",
        "18446744073709551615", "18446744073709551616", "-9223372036854775808", "-9223372036854775809", "-18446744073709551616",
        "184467440737095516150", "1844674407370955161.5", "1844674407370955161.6", "18446744073709551616.5", "18446744073709551616.6",
        "184467440737095516169.9", "12345678901234567890123", "12345678901234567890123.25", "123456789012345678901234567890e-10",
        "0.12345678901234567890123", "0.1234567890123456789012345678901234567890e10", "1.7976931348623157e308", "1.7976931348623158e308",
        "1.7976931348623159e308", "17976931348623157e292", "1e308", "1e309", "-1e309", "10e307", "10e308", "0.1e309", "5e-324", "4.9e-324",
        "2e-324", "2.2250738585072014e-308", "2.225073858507201e-308", "1e-308", "1e-309", "123e-310", "1e-400", "-1e-400", "0e999", "0e99999999999",
        "0.0e-99999999999", "1e99999999999", "1e-99999999999", "1e2147483647", "1e2147483648", "0e2147483648", "1e-2147483648",
        "8.41e21", "2.0919495182368195e19", "6.02214076e23", "6.62607015e-34", "0.7", "0.07", "1234567.891", "2.718281828459045", "4.35", "0.045",
        "1.", ".1", "1.e5", "1e", "1e-", "01.5", "NaN", "Infinity", "-", "1_000", "1,5",
    ] {
        show("HealthResponse", format!("[\"ok\",\"1\",{n},null]").as_bytes());
    }
    let memory = |name: &str, v: &str| object(SAMPLES[9].1.iter().map(|f| if f.0 == name { (f.0, v) } else { *f }));
    for t in [
        "\"episodic\"", "\"semantic\"", "\"procedural\"", "\"preference\"", "\"Episodic\"", "\"EPISODIC\"", "\"\"", "\"episodic \"", "\"\\u0065pisodic\"",
        "0", "{\"episodic\":null}", "{ \"episodic\" : null }", "{\"episodic\":{}}", "{\"episodic\":1}", "{\"episodic\":null,\"x\":1}", "{\"episodic\":null,}",
        "{\"nope\":null}", "[\"episodic\"]", "\"\\ud800\"",
    ] {
        show("Memory", memory("type", t).as_bytes());
    }
    for c in [
        "{\"k\":\"v\"}", "{\"b\":\"1\",\"a\":\"2\",\"c\":\"3\"}", "{\"k\":\"v\",\"k\":\"w\"}", "{\"k\":\"v\",\"\\u006b\":\"w\"}", "{\"\":\"\"}", "{\"é\":\"\\u0000\"}",
        "{\"k\":1}", "{\"k\":null}", "{\"k\":{}}", "{\"k\":\"\\ud800\"}", "{\"\\ud800\":\"v\"}", "[\"k\",\"v\"]", "[[\"k\",\"v\"]]", "\"\"",
        "{\"aa\":\"1\",\"a\":\"2\",\"é\":\"3\",\"z\":\"4\",\"Z\":\"5\"}",
    ] {
        show("Memory", memory("context", c).as_bytes());
    }
    let entry = object(KNOWLEDGE.iter().copied());
    for items in [
        entry.clone(), format!("{entry},{entry}"), format!("{entry},"), format!("{entry},null"), "{}".into(), "null".into(), "1".into(),
        "[\"i\",null,\"t\",\"c\",\"s\",1,null,2,3]".into(), "[\"i\",\"t\",\"c\",\"s\",1,2,3]".into(),
    ] {
        show("PaginatedResponse<KnowledgeEntry>", format!("{{\"items\":[{items}],\"total\":1,\"offset\":0,\"limit\":20}}").as_bytes());
    }
    let page = format!("[[{},{}],2,0,20]", memory("context", "{}"), memory("lastAccessedAt", "null"));
    show("PaginatedResponse<Memory>", page.as_bytes());
    show("PaginatedResponse<Memory>", page.replace("semantic", "x").as_bytes());
    // Defaults, aliases, nested types.
    for doc in [
        "null", "{\"database_url\":\"x\"}", "{\"databaseUrl\":\"x\",\"database_url\":\"y\"}", "{\"databaseUrl\":null,\"database_url\":null}",
        "{\"database_url\":null}", "{\"databaseurl\":\"x\"}", "{\"port\":0}", "{\"port\":65535}", "{\"port\":65536}", "{\"port\":\"80\"}",
        "{\"host\":null}", "{\"tls\":null}", "{\"tls\":[]}", "{\"tls\":[true]}", "{\"tls\":[true,\"c\",null,\"a\"]}", "{\"tls\":[true,\"c\",null,\"a\",1]}",
        "{\"tls\":{\"cert_path\":\"c\",\"key_path\":\"k\",\"ca_path\":\"a\"}}", "{\"tls\":{\"certPath\":\"c\",\"cert_path\":\"d\"}}",
        "{\"tls\":{\"enabled\":1}}", "{\"tls\":{\"nope\":\"\\ud800\"}}", "{\"tls\":{\"nope\":{\"certPath\":1}}}", "{\"tls\":{},\"tls\":{}}",
        "{\"cors\":{}}", "{\"cors\":{\"allowed_origins\":[\"a\",\"b\"]}}", "{\"cors\":{\"allowed_origins\":[],\"allowedOrigins\":[]}}",
        "{\"cors\":{\"allowedOrigins\":null}}", "{\"cors\":{\"allowedOrigins\":[null]}}", "{\"cors\":{\"allowedOrigins\":[\"a\",1]}}",
        "{\"cors\":{\"allowedOrigins\":\"a\"}}", "{\"cors\":{\"allowedOrigins\":[\"a\",]}}", "{\"cors\":{\"allowedOrigins\":[[\"a\"]]}}",
        "{\"cors\":{\"allowedOrigins\":[\"\\ud800\"]}}", "{\"cors\":[]}", "{\"cors\":[false]}", "{\"cors\":[false,[\"é\"]]}",
        "[\"h\",1,\"d\",\"e\",[true],[false,[\"a\"]]]",
    ] {
        show("CoreConfig", doc.as_bytes());
    }
    for (a, b) in [("cert_path", "certPath"), ("key_path", "keyPath"), ("ca_path", "caPath")] {
        show("TlsConfig", format!("{{\"{a}\":\"x\"}}").as_bytes());
        show("TlsConfig", format!("{{\"{a}\":\"x\",\"{b}\":\"y\"}}").as_bytes());
    }

    // CoreConfig from TOML. The first two are the module's own tests.
    for doc in [
        "\nhost = \"0.0.0.0\"\nport = 9000\ndatabase_url = \"postgres://localhost/sy\"\nenvironment = \"production\"\n\n[tls]\nenabled = true\n\
         cert_path = \"/tls/fullchain.pem\"\nkey_path = \"/tls/privkey.pem\"\n\n[cors]\nenabled = true\n\
         allowed_origins = [\"https://dashboard.example.com\"]\n",
        "\ndatabaseUrl = \"postgres://db/sy\"\n\n[tls]\ncertPath = \"/etc/cert.pem\"\n", "", "# only a comment", "port = 12345", "port = \"not-a-number\"",
        "port = 0", "port = 65535", "port = 65536", "port = -1", "port = 80.0", "port = 0x50", "port = 0o120", "port = 0b1010000", "port = +80",
        "port = 8_0", "port = 080", "port = 99999999999999999999", "port = inf", "port = true", "port =", "port", "port = 80 80", "port = 80\nport = 81",
        "port = 80\r\nhost = 'h'\r\n", "\u{feff}port = 80", "host = 'C:\\x'", "host = \"\"\"\na\\\n   b\"\"\"", "host = \"\\u00e9 é\"", "host = \"\\ud800\"",
        "host = \"\\q\"", "host = 1", "host = true", "host = [\"h\"]", "host = 1979-05-27", "host = 07:32:00", "host = 1979-05-27T07:32:00Z", "host = nan",
        "host = {}", "databaseUrl = nan", "databaseUrl = -inf", "databaseUrl = 1979-05-27", "database_url = \"a\"\ndatabaseUrl = \"b\"", "port = nan",
        "port = 1979-05-27", "tls = true", "tls = {}", "tls = { enabled = true, certPath = \"c\" }", "tls = 1979-05-27", "tls = 07:32:00", "tls = inf",
        "tls = []", "tls = [true]", "tls = [true, \"c\"]", "tls = [true, \"c\", \"k\", \"a\"]", "tls = [true, \"c\", \"k\", \"a\", 5]", "tls = [\"c\"]",
        "tls.enabled = true\ntls.certPath = \"c\"", "tls.enabled = 1979-05-27", "tls.enabled = 1", "[tls]\n[tls]", "[[tls]]\nenabled = true", "[tls]\nenabled = \"true\"",
        "[tls]\nport = 1\nx = [1, 2.5, inf, 1979-05-27, {a = 1}]", "[tls.x]\ny = 1", "cors = []", "cors = [false]", "cors = [false, [\"a\"], 1]",
        "cors = 1979-05-27", "[cors]\nallowed_origins = [\"a\", 'b',\n # c\n \"d\",\n]", "[cors]\nallowed_origins = \"a\"", "[cors]\nallowed_origins = [1]",
        "[cors]\nallowed_origins = [\"a\", 1979-05-27]", "[cors]\nallowed_origins = 1979-05-27", "[cors]\nallowed_origins = []\nallowedOrigins = []",
        "[cors]\nenabled = 0", "x = 1e400", "host = \"\"\"a\r\nb\"\"\"", "x = 9223372036854775807", "x = 9223372036854775808", "x = [1, \"a\"]", "é = 1", "\"é\" = 1", "\"port\" = 80", "'port' = 80", "p\u{0}ort = 80", "host = \"a\u{1}\"", "= 1", "[",
        // TOML 1.1.0, which the toml crate reads.
        "tls = { enabled = true, }", "tls = {\n enabled = true\n}", "host = \"\\x41\"", "host = \"\\e\"", "x = 07:32", "x = 1979-05-27 07:32",
        // Values the toml crate reads and bayan, as Python's tomllib, does not.
        "x = 0000-01-01", "x = 23:59:60", "tls = 0000-01-01",
    ] {
        show("toml", doc.as_bytes());
    }
    show("toml", b"host = \"\xff\"");
    show("toml", b"port = 80 # \xff");
    for n in [79, 80, 81, 129] {
        show("toml", format!("x = {}", deep(n)).as_bytes());
        show("toml", format!("x = {}1{}", "{a=".repeat(n), "}".repeat(n)).as_bytes());
        show("toml", format!("{}a = 1", "a.".repeat(n - 1)).as_bytes());
    }

    // Where the file is looked for, and the environment on top of it.
    for settings in [
        "", "SECUREYEOMAN_HOST=0.0.0.0", "SECUREYEOMAN_HOST=", "SECUREYEOMAN_HOST=~FF", "SECUREYEOMAN_PORT=9000", "PORT=9001",
        "SECUREYEOMAN_PORT=9000 PORT=9001", "SECUREYEOMAN_PORT=x PORT=9001", "SECUREYEOMAN_PORT= PORT=9001", "SECUREYEOMAN_PORT=~FF PORT=9001", "PORT=0",
        "PORT=65535", "PORT=65536", "PORT=+80", "PORT=+", "PORT=-1", "PORT=-0", "PORT=0080", "PORT=0000000000000000000000080", "PORT=80~20", "PORT=8_0", "PORT=80.0",
        "DATABASE_URL=postgres://x", "DATABASE_URL=", "DATABASE_URL=~FF", "SECUREYEOMAN_ENVIRONMENT=production", "SECUREYEOMAN_ENVIRONMENT=",
        "SECUREYEOMAN_ENVIRONMENT=é", "./secureyeoman.toml=1", "home/.secureyeoman/config.toml=2", "HOME=home home/.secureyeoman/config.toml=2",
        "HOME=home/ home/.secureyeoman/config.toml=2", "HOME= ./.secureyeoman/config.toml=3", "HOME=home ./secureyeoman.toml=1 home/.secureyeoman/config.toml=2",
        "SECUREYEOMAN_CONFIG=c/x.toml c/x.toml=4 ./secureyeoman.toml=1", "SECUREYEOMAN_CONFIG=c/y.toml c/x.toml=4 ./secureyeoman.toml=1",
        "SECUREYEOMAN_CONFIG=c c/x.toml=4 ./secureyeoman.toml=1", "SECUREYEOMAN_CONFIG= ./secureyeoman.toml=1", "PORT=9 ./secureyeoman.toml=1",
        "PORT=x ./secureyeoman.toml=1", "./secureyeoman.toml=x", "PORT=9 ./secureyeoman.toml=x",
        "./secureyeoman.toml=1~23é", "./secureyeoman.toml=1~23~FF", "./secureyeoman.toml=x~FF",
        // A path given by the caller is the only one tried. /proc/self/mem cannot be read, and
        // /proc/self/status says that its size is 0.
        "explicit=a/b.toml a/b.toml=5 ./secureyeoman.toml=1 PORT=x", "explicit=a/c.toml a/b.toml=5 ./secureyeoman.toml=1",
        "explicit=a a/b.toml=5 ./secureyeoman.toml=1", "explicit= ./secureyeoman.toml=1", "explicit=/proc/self/mem",
        "explicit=/proc/self/status", "explicit=/dev/null ./secureyeoman.toml=1",
    ] {
        show("load", settings.as_bytes());
    }
}
