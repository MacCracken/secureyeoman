//! Prints what crates/sy-core/src/auth/permissions.rs answers, for tests/permissions.tcyr.
//! Built by rbac.sh around the real file: `perms` is that source, unmodified.

#[path = "permissions.rs"]
mod perms;

use perms::*;
use std::collections::BTreeSet;

const ROLES: &[&str] = &["admin", "operator", "auditor", "viewer", "service", "user", ""];
const ACTIONS: &[&str] = &[
    "read", "write", "execute", "cancel", "delete", "test", "verify", "export", "review", "capture",
    "configure", "stream", "listen", "tts", "*", "whatever",
];

fn main() {
    // Every resource any table names, plus some no table names.
    let mut res: BTreeSet<&str> = ["anything", "capture", "captures", "capture.screen.x", "*", ""].into();
    res.extend(PREFIX_MAP.iter().map(|p| p.1));
    res.extend(OVERRIDES.iter().map(|o| o.2));
    for r in ROLES {
        res.extend(role_permissions(r).iter().map(|g| g.0));
    }
    let which = std::env::args().nth(1).unwrap_or_default();
    if which == "matrix" {
        for role in ROLES {
            for r in &res {
                for a in ACTIONS {
                    println!("{role}|{r}|{a}|{}", check_permission(role, r, a) as u8);
                }
            }
        }
    } else if which == "resources" {
        println!("{}", res.into_iter().collect::<Vec<_>>().join("|"));
    } else {
        // Every override template and prefix, the path below it, and a sibling sharing its text.
        let mut routes: BTreeSet<String> = ["/", "", "/api/v1/unknown/route", "/api/v1/personalities/{id}"]
            .iter().map(|s| s.to_string()).collect();
        routes.extend(OVERRIDES.iter().map(|o| o.1.to_string()));
        for (p, _) in PREFIX_MAP {
            routes.extend([p.to_string(), format!("{p}/x/{{id}}"), format!("{p}zz")]);
        }
        if which == "routes" {
            println!("{}", routes.into_iter().collect::<Vec<_>>().join("|"));
            return;
        }
        for m in ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] {
            let method = axum::http::Method::from_bytes(m.as_bytes()).unwrap();
            for route in &routes {
                match resolve_permission(&method, route) {
                    Some(p) => println!("{m}|{route}|{}|{}", p.resource, p.action),
                    None => println!("{m}|{route}|-|-"),
                }
            }
        }
    }
}
