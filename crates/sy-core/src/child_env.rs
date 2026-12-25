//! The environment child processes start with.
//!
//! This process's own holds every provider key and the JWT and signing
//! secrets, and settings that make a program run a command of somebody's
//! choosing (`GIT_*`, `LD_*`, ...). A child gets neither, only what a program
//! needs to find its files and the network.

use std::ffi::OsString;

const PASSED_ON: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "TZ",
    "LANG",
    "LC_ALL",
    // How the site reaches the outside: its proxy, and the CA it trusts.
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

/// For `Command::env_clear().envs(..)`.
pub fn child_env() -> impl Iterator<Item = (&'static str, OsString)> {
    PASSED_ON
        .iter()
        .filter_map(|name| Some((*name, std::env::var_os(name)?)))
}
