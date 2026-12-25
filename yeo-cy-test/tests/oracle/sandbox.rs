//! Prints what crates/sy-core/src/sandbox/ answers, for tests/sandbox.tcyr.
//! Built by sandbox.sh around the real files: `sandbox` is that source, unmodified.
//!   parsers          one line per input: "function|input|answer"
//!   plant <i> <dir>  writes the kernel files of TREES[i] under <dir>
//!   tree <i>         "tree|name|files|answer", run where those files are /proc and /sys/fs/cgroup
//!   answer           the answer alone, for the machine it runs on

#[allow(dead_code)]
#[path = "sandbox/mod.rs"]
mod sandbox;

use sandbox::{cgroup, landlock, seccomp};
use std::os::unix::{ffi::OsStrExt, fs::symlink};
use std::{env, ffi::OsStr, fs, path::Path};

/// Printable ASCII as it is; `\`, the separators and every other byte as \xNN.
fn esc(b: &[u8]) -> String {
    let plain = |c: u8| (32..127).contains(&c) && !b"\\|;".contains(&c);
    b.iter().map(|&c| if plain(c) { (c as char).to_string() } else { format!("\\x{c:02x}") }).collect()
}

const STATUS: &[&str] = &[
    "Name:\ttest\nSeccomp:\t0\nSeccomp_filters:\t0\n",
    "Name:\ttest\nSeccomp:\t1\n",
    "Name:\ttest\nSeccomp:\t2\n",
    "Seccomp:\t99\n",
    "Name:\ttest\nPid:\t1234\n",
    "",
    "Seccomp:\t3\n",
    "Seccomp:\t-1\n",
    "Seccomp:\t00\n",
    "Seccomp:\t+1\n",
    "Seccomp:\t1 2\n",
    "Seccomp:\ttwo\n",
    "Seccomp:\n",
    "Seccomp:",
    "Seccomp:2",
    "Seccomp:   1   \n",
    "Seccomp:\t2\r\n",
    "Seccomp:\t2\r",
    "Seccomp:\u{b}\u{c}2\u{c}\n",
    "Seccomp:\u{a0}\u{3000}1\u{85}\n",
    "Seccomp:\u{200b}1\n",
    "Seccomp:\t\u{662}\n",
    "Seccomp:\t2\0\n",
    "Seccomp\t2\n",
    "seccomp:\t2\n",
    " Seccomp:\t2\n",
    "Seccomp_filters:\t1\n",
    "Seccomp_filters:\t1\nSeccomp:\t2\n",
    "Seccomp:\t1\nSeccomp:\t2\n",
    "Seccomp:\tx\nSeccomp:\t2\n",
    "Name:\tSeccomp:\t2\n",
    "Name:\tn\u{e9}\u{1f512}\nSeccomp:\t2\n",
    "\n\n\nSeccomp:\t0",
    "Name:\ta\rSeccomp:\t2\n",
];

const MOUNTS: &[&str] = &[
    "cgroup2 /sys/fs/cgroup cgroup2 rw,nosuid,nodev,noexec,relatime 0 0\nproc /proc proc rw,nosuid 0 0\n",
    "tmpfs /sys/fs/cgroup tmpfs rw 0 0\ncgroup /sys/fs/cgroup/memory cgroup rw,memory 0 0\n",
    "",
    "\n",
    "cgroup2 /sys/fs/cgroup cgroup2 rw 0 0",
    // Hybrid: v1 controllers with v2 mounted beside them.
    "cgroup /sys/fs/cgroup/memory cgroup rw,memory 0 0\ncgroup2 /sys/fs/cgroup/unified cgroup2 rw 0 0\n",
    "cgroup2 /mnt/cgroup cgroup2 rw 0 0\n",
    "cgroup2 /mnt/cgroup cgroup2 rw 0 0\ntmpfs /sys/fs/cgroup tmpfs rw 0 0\n",
    "/sys/fs/cgroup cgroup2\n",
    "tmpfs /sys/fs/cgroup2 tmpfs rw 0 0\n",
    "cgroup2 /sys/fs/cgrou\n",
    "CGROUP2 /sys/fs/cgroup CGROUP2 rw 0 0\n",
    "cgroup /sys/fs/cgroup cgroup rw 0 0\n",
    "proc /proc proc rw 0 0\r\ncgroup2 /sys/fs/cgroup cgroup2 rw 0 0\r\n",
    "cgroup2\r/sys/fs/cgroup\n",
    "tmpfs /m\u{e9}dia tmpfs rw 0 0\ncgroup2 /sys/fs/cgroup cgroup2 rw 0 0\n",
];

const NUMBERS: &[&str] = &[
    "max\n", "max", "  max  ", "MAX", "maximum", "1073741824\n", "536870912", "not_a_number", "", "\n", " ",
    "0", "00012", "+5", "+", "-", "-1", "-0", "++5", "+-5", "1 2", "1,024", "1_024", "0x10", "1e3", "1.0", "12K", "5\0",
    "\u{665}", "\u{2003}7\u{2003}", "\u{feff}7", "\t8\u{b}\u{c}\r\n",
    // The edges of u32, i64 and u64.
    "4294967295", "4294967296", "42949672950", "9223372036854775807", "9223372036854775808", "9999999999999999999",
    "18446744073709551614", "18446744073709551615", "18446744073709551616", "18446744073709551620",
    "99999999999999999999", "100000000000000000000", "184467440737095516150", "000000000000000000000000000007",
];

/// "7" with one character on both sides of it: each that str::trim removes, and its neighbours.
fn spaces() -> Vec<String> {
    let trims = |c: u32| char::from_u32(c).is_some_and(char::is_whitespace);
    (0..=char::MAX as u32)
        .filter(|&c| trims(c) || trims(c + 1) || (c > 0 && trims(c - 1)))
        .map(|c| format!("{0}7{0}", char::from_u32(c).unwrap()))
        .collect()
}

const ABI: &[&str] = &["1\n", "3", "  4  ", "0", "0\n", "abc"];

const RELEASES: &[&str] = &[
    "6.12.71-1-lts", "5.13.0", "5.15.0-generic", "6.0.0", "5.12.0", "4.19.0", "", "invalid", "5.14.0", "4.19.0-amd64",
    "5", "5.13", "5.13\n", "  5.13  ", "5.", ".13", "5..13", "5.13-rc1", "5.13rc1", "6.1rc2.0", "7.3.9-arch1-1\n", "4.99", "10.0",
    "05.013", "+5.+13", "-5.13", "5.-13", "5-1.13", "5 .13", "5. 13", "x.6.1", "6.x.1", "5.x.13", "4294967295.0",
    "4294967296.0", "5.4294967296", "0.0", "5.13\n6.1", "\u{665}.13", "\u{a0}6.1\u{a0}", "6.1\u{e9}", "6.1-\u{e9}",
];

const SYSCALLS: &[&str] = &["", " ", "nonexistent_syscall", "read ", " read", "read write", "READ", "rea", "reads", "rt_sig",
    "openat", "clone3", "seccomp", "pivot_root\n", "r\u{e9}ad"];

/// The kernel files of one machine: path and text, or None for a directory in the file's place.
/// The text "-> x" makes it a symbolic link to x.
type Tree = (&'static str, &'static [(&'static str, Option<&'static [u8]>)]);

const V2: &[u8] = b"proc /proc proc rw 0 0\ncgroup2 /sys/fs/cgroup cgroup2 rw,nosuid 0 0\n";
const V1: &[u8] = b"tmpfs /sys/fs/cgroup tmpfs rw 0 0\ncgroup /sys/fs/cgroup/memory cgroup rw,memory 0 0\n";
const LANDLOCK: &str = "proc/sys/kernel/landlock_restrict_self";
/// Its last line starts past the first 4096 bytes, as one does in a process of many groups.
const LONG_STATUS: &[u8] = &{
    let (mut text, end) = ([b'7'; 4200], b"\nSeccomp:\t2\n");
    let mut i = 0;
    while i < end.len() {
        text[text.len() - end.len() + i] = end[i];
        i += 1;
    }
    text
};

const TREES: &[Tree] = &[
    ("a container on a cgroup v2 host", &[
        ("proc/self/status", Some(b"Name:\tx\nSeccomp:\t2\nSeccomp_filters:\t1\n")), ("proc/self/ns/user", Some(b"")),
        ("proc/mounts", Some(V2)), ("proc/sys/kernel/osrelease", Some(b"6.12.71-1-lts\n")),
        ("cgroup/cgroup.controllers", Some(b"memory\n")), ("cgroup/memory.max", Some(b"536870912\n")),
        ("cgroup/memory.current", Some(b"18446744073709551615\n"))]),
    ("a cgroup v1 host with an old kernel", &[
        ("proc/self/status", Some(b"Name:\tx\nSeccomp:\t0\n")), ("proc/mounts", Some(V1)),
        ("proc/sys/kernel/osrelease", Some(b"4.19.0-amd64\n"))]),
    ("no files at all", &[]),
    ("an unlimited cgroup", &[("cgroup/memory.max", Some(b"max\n")), ("cgroup/memory.current", Some(b"4096\n"))]),
    ("a Landlock file on an old kernel", &[(LANDLOCK, Some(b"3\n")), ("proc/sys/kernel/osrelease", Some(b"5.12.0\n"))]),
    ("a Landlock file that says 0, on an old kernel", &[(LANDLOCK, Some(b"0\n")), ("proc/sys/kernel/osrelease", Some(b"5.12.0\n"))]),
    ("a Landlock file that says 0, on a new kernel", &[(LANDLOCK, Some(b"0\n")), ("proc/sys/kernel/osrelease", Some(b"6.1.0\n"))]),
    ("a Landlock file that is no number", &[(LANDLOCK, Some(b"yes\n")), ("proc/sys/kernel/osrelease", Some(b"6.1.0\n"))]),
    ("a Landlock file that cannot be read", &[(LANDLOCK, None)]),
    ("a Landlock file past u32", &[(LANDLOCK, Some(b"4294967296\n"))]),
    ("a Landlock file that says the largest u32", &[(LANDLOCK, Some(b"4294967295\n"))]),
    ("links to nothing", &[(LANDLOCK, Some(b"-> nothing")), ("proc/self/ns/user", Some(b"-> nothing"))]),
    ("a link to a file", &[("proc/self/ns/user", Some(b"-> net")), ("proc/self/ns/net", Some(b""))]),
    ("a long status file", &[("proc/self/status", Some(LONG_STATUS))]),
    ("an empty mounts file, cgroup.controllers", &[("proc/mounts", Some(b"")), ("cgroup/cgroup.controllers", Some(b""))]),
    ("no mounts file, cgroup.controllers", &[("cgroup/cgroup.controllers", Some(b""))]),
    ("a mounts file without cgroup2, cgroup.controllers", &[("proc/mounts", Some(V1)), ("cgroup/cgroup.controllers", Some(b""))]),
    ("a mounts file that is not UTF-8", &[("proc/mounts", Some(b"cgroup2 /sys/fs/cgroup cgroup2 rw 0 0\ntmpfs /\xff tmpfs rw 0 0\n"))]),
    ("a mounts file that is not UTF-8, cgroup.controllers", &[
        ("proc/mounts", Some(b"tmpfs /\xff tmpfs rw 0 0\n")), ("cgroup/cgroup.controllers", Some(b""))]),
    ("a status file that is not UTF-8", &[("proc/self/status", Some(b"Name:\t\xc3\x28\nSeccomp:\t2\n"))]),
    ("a status file with an unknown mode", &[("proc/self/status", Some(b"Seccomp:\t7\n"))]),
    ("an osrelease that is not UTF-8", &[("proc/sys/kernel/osrelease", Some(b"6.1.0-\xe2\x82\n"))]),
    ("memory files that are not UTF-8", &[("cgroup/memory.max", Some(b"1\xff")), ("cgroup/memory.current", Some(b"\xff"))]),
    ("empty files", &[
        ("proc/self/status", Some(b"")), ("proc/mounts", Some(b"")), (LANDLOCK, Some(b"")),
        ("proc/sys/kernel/osrelease", Some(b"")), ("cgroup/memory.max", Some(b"")), ("cgroup/memory.current", Some(b""))]),
];

fn opt<T: ToString>(v: Option<T>) -> String {
    v.map_or("none".into(), |v| v.to_string())
}

/// Every answer the module gives without an argument.
fn answer() -> String {
    let caps = sandbox::detect_capabilities();
    assert_eq!(caps.seccomp_available, seccomp::is_available());
    format!(
        "{}|{}|{}",
        serde_json::to_string(&caps).unwrap(),
        opt(cgroup::memory_limit()),
        opt(cgroup::memory_current())
    )
}

fn parsers() {
    for s in STATUS {
        println!("mode|{}|{}", esc(s.as_bytes()), seccomp::parse_seccomp_mode(s));
    }
    for s in MOUNTS {
        println!("mounts|{}|{}", esc(s.as_bytes()), cgroup::parse_mounts_for_cgroup2(s) as u8);
    }
    for s in NUMBERS {
        println!("memory_max|{}|{}", esc(s.as_bytes()), opt(cgroup::parse_memory_max(s)));
    }
    for s in spaces() {
        println!("memory_max|{}|{}", esc(s.as_bytes()), opt(cgroup::parse_memory_max(&s)));
    }
    for s in ABI.iter().chain(NUMBERS) {
        println!("abi|{}|{}", esc(s.as_bytes()), opt(landlock::parse_abi_from_proc(s)));
    }
    for s in RELEASES {
        println!("kernel|{}|{}", esc(s.as_bytes()), landlock::kernel_version_supports_landlock(s) as u8);
    }
    let (allowed, blocked) = (seccomp::allowed_syscalls(), seccomp::blocked_syscalls());
    for s in SYSCALLS.iter().chain(allowed).chain(blocked) {
        println!("allowed|{}|{}", esc(s.as_bytes()), seccomp::is_syscall_allowed(s) as u8);
    }
    println!("allowed_syscalls|{}|{}", allowed.join(" "), allowed.len());
    println!("blocked_syscalls|{}|{}", blocked.join(" "), blocked.len());
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let index = || args[2].parse::<usize>().unwrap();
    match args[1].as_str() {
        "parsers" => parsers(),
        "count" => println!("{}", TREES.len()),
        "plant" => {
            for (path, text) in TREES[index()].1 {
                let path = Path::new(&args[3]).join(path);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                match text {
                    Some([b'-', b'>', b' ', to @ ..]) => symlink(OsStr::from_bytes(to), path).unwrap(),
                    Some(text) => fs::write(path, text).unwrap(),
                    None => fs::create_dir(path).unwrap(),
                }
            }
        }
        "tree" => {
            let (name, files) = TREES[index()];
            let files: Vec<String> = files.iter()
                .map(|(path, text)| format!("{path}{}", text.map_or("/".into(), |t| format!("={}", esc(t)))))
                .collect();
            println!("tree|{name}|{}|{}", files.join(";"), answer());
        }
        _ => println!("{}", answer()),
    }
}
