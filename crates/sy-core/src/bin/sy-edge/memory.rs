//! Persistent key-value memory store with TTL and namespace support.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ENTRIES: usize = 10_000;
const MAX_VALUE_BYTES: usize = 1_048_576; // 1 MB

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    value: serde_json::Value,
    expires_at: Option<u64>,
}

impl Entry {
    fn is_live(&self, now: u64) -> bool {
        self.expires_at.is_none_or(|exp| now <= exp)
    }
}

type Namespaces = HashMap<String, HashMap<String, Entry>>;

/// Why a write was refused. Nothing changed in either case.
#[derive(Debug)]
pub enum StoreError {
    /// The request itself cannot be stored.
    Rejected(String),
    /// The disk write failed (full, read-only, …).
    NotSaved(io::Error),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Rejected(reason) => f.write_str(reason),
            Self::NotSaved(e) => write!(f, "Could not save to disk: {e}"),
        }
    }
}

pub struct MemoryStore {
    data: RwLock<Namespaces>,
    /// Held for a whole write, so that files land in the order of the changes
    /// they contain. Taken before `data`.
    writer: Mutex<()>,
    store_path: PathBuf,
}

impl MemoryStore {
    pub fn new() -> Self {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        Self::open(&Path::new(&home).join(".secureyeoman-edge"))
    }

    /// Open the store kept in `dir`, creating the directory if needed.
    pub fn open(dir: &Path) -> Self {
        if let Err(e) = fs::create_dir_all(dir) {
            tracing::error!(dir = %dir.display(), "cannot create the memory directory: {e}");
        }
        let store_path = dir.join("memory.json");
        let mut data = Self::load(&store_path);
        drop_expired(&mut data, now_epoch());
        Self {
            data: RwLock::new(data),
            writer: Mutex::new(()),
            store_path,
        }
    }

    /// A file that cannot be used is moved aside: starting empty and saving
    /// over it would destroy whatever could still be recovered from it.
    fn load(path: &Path) -> Namespaces {
        let error = match fs::read(path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(data) => return data,
                Err(e) => e.to_string(),
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => return HashMap::new(),
            Err(e) => e.to_string(),
        };
        let aside = path.with_extension(format!("json.damaged-{}", now_epoch()));
        let moved = fs::rename(path, &aside);
        tracing::error!(
            path = %path.display(),
            moved_to = %aside.display(),
            moved = moved.is_ok(),
            "stored memory is unreadable, starting empty: {error}"
        );
        HashMap::new()
    }

    /// Replace the file in one step: a crash or a full disk leaves the old one.
    fn save(&self, json: &[u8]) -> io::Result<()> {
        let tmp = self.store_path.with_extension("json.tmp");
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&tmp)?;
        file.write_all(json)?;
        file.sync_all()?;
        fs::rename(&tmp, &self.store_path)
    }

    /// Set (or with `None`, remove) one entry and save. If saving fails the
    /// entry is put back as it was, so memory and disk agree.
    fn replace(&self, namespace: &str, key: &str, entry: Option<Entry>) -> Result<(), StoreError> {
        let _writer = self.writer.lock().unwrap();
        let now = now_epoch();
        let (previous, json) = {
            let mut data = self.data.write().unwrap();
            let is_new = !data.get(namespace).is_some_and(|ns| ns.contains_key(key));
            if entry.is_none() && is_new {
                return Ok(());
            }
            if entry.is_some() && is_new && count(&data) >= MAX_ENTRIES {
                drop_expired(&mut data, now);
                if count(&data) >= MAX_ENTRIES {
                    return Err(StoreError::Rejected(format!(
                        "Entry limit reached ({MAX_ENTRIES})"
                    )));
                }
            }
            let previous = set(&mut data, namespace, key, entry);
            (previous, serde_json::to_vec(&*data))
        };
        json.map_err(io::Error::from)
            .and_then(|json| self.save(&json))
            .map_err(|e| {
                set(&mut self.data.write().unwrap(), namespace, key, previous);
                StoreError::NotSaved(e)
            })
    }

    pub fn get(&self, namespace: &str, key: &str) -> Option<serde_json::Value> {
        let data = self.data.read().unwrap();
        let entry = data.get(namespace)?.get(key)?;
        entry.is_live(now_epoch()).then(|| entry.value.clone())
    }

    /// Blocks on the disk; call it off the async workers.
    pub fn put(
        &self,
        namespace: &str,
        key: &str,
        value: serde_json::Value,
        ttl_seconds: Option<u64>,
    ) -> Result<(), StoreError> {
        let size = serde_json::to_string(&value).unwrap_or_default().len();
        if size > MAX_VALUE_BYTES {
            return Err(StoreError::Rejected(format!(
                "Value too large ({size} bytes, max {MAX_VALUE_BYTES})"
            )));
        }
        let expires_at = ttl_seconds.map(|ttl| now_epoch().saturating_add(ttl));
        self.replace(namespace, key, Some(Entry { value, expires_at }))
    }

    /// Blocks on the disk; call it off the async workers.
    pub fn delete(&self, namespace: &str, key: &str) -> Result<(), StoreError> {
        self.replace(namespace, key, None)
    }

    pub fn list(&self, namespace: &str) -> Vec<String> {
        let data = self.data.read().unwrap();
        let now = now_epoch();
        data.get(namespace)
            .map(|ns| {
                ns.iter()
                    .filter(|(_, e)| e.is_live(now))
                    .map(|(k, _)| k.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn list_namespaces(&self) -> Vec<String> {
        let data = self.data.read().unwrap();
        let now = now_epoch();
        data.iter()
            .filter(|(_, ns)| ns.values().any(|e| e.is_live(now)))
            .map(|(name, _)| name.clone())
            .collect()
    }
}

/// Set or remove one entry, returning what was there.
fn set(data: &mut Namespaces, namespace: &str, key: &str, entry: Option<Entry>) -> Option<Entry> {
    match entry {
        Some(entry) => data
            .entry(namespace.to_string())
            .or_default()
            .insert(key.to_string(), entry),
        None => {
            let ns = data.get_mut(namespace)?;
            let previous = ns.remove(key);
            if ns.is_empty() {
                data.remove(namespace);
            }
            previous
        }
    }
}

fn count(data: &Namespaces) -> usize {
    data.values().map(HashMap::len).sum()
}

fn drop_expired(data: &mut Namespaces, now: u64) {
    data.retain(|_, ns| {
        ns.retain(|_, e| e.is_live(now));
        !ns.is_empty()
    });
}

fn now_epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A store in a directory of its own: tests run in parallel.
    struct TestStore {
        store: MemoryStore,
        dir: tempfile::TempDir,
    }

    impl std::ops::Deref for TestStore {
        type Target = MemoryStore;
        fn deref(&self) -> &MemoryStore {
            &self.store
        }
    }

    fn test_store() -> TestStore {
        let dir = tempfile::tempdir().unwrap();
        let store = MemoryStore::open(dir.path());
        TestStore { store, dir }
    }

    #[test]
    fn put_and_get() {
        let store = test_store();
        store
            .put("ns", "key1", serde_json::json!("hello"), None)
            .unwrap();
        let val = store.get("ns", "key1");
        assert_eq!(val, Some(serde_json::json!("hello")));
    }

    #[test]
    fn get_nonexistent_key() {
        let store = test_store();
        assert!(store.get("ns", "missing").is_none());
    }

    #[test]
    fn get_nonexistent_namespace() {
        let store = test_store();
        assert!(store.get("missing_ns", "key").is_none());
    }

    #[test]
    fn delete_key() {
        let store = test_store();
        store.put("ns", "k", serde_json::json!(1), None).unwrap();
        assert!(store.get("ns", "k").is_some());
        store.delete("ns", "k").unwrap();
        assert!(store.get("ns", "k").is_none());
    }

    #[test]
    fn delete_last_key_removes_namespace() {
        let store = test_store();
        store.put("ns", "only", serde_json::json!(1), None).unwrap();
        assert!(store.list_namespaces().contains(&"ns".to_string()));
        store.delete("ns", "only").unwrap();
        assert!(!store.list_namespaces().contains(&"ns".to_string()));
    }

    #[test]
    fn list_keys() {
        let store = test_store();
        store.put("ns", "a", serde_json::json!(1), None).unwrap();
        store.put("ns", "b", serde_json::json!(2), None).unwrap();
        let keys = store.list("ns");
        assert_eq!(keys.len(), 2);
        assert!(keys.contains(&"a".to_string()));
        assert!(keys.contains(&"b".to_string()));
    }

    #[test]
    fn list_namespaces() {
        let store = test_store();
        store.put("ns1", "k", serde_json::json!(1), None).unwrap();
        store.put("ns2", "k", serde_json::json!(2), None).unwrap();
        let ns = store.list_namespaces();
        assert!(ns.contains(&"ns1".to_string()));
        assert!(ns.contains(&"ns2".to_string()));
    }

    #[test]
    fn ttl_expired_returns_none() {
        let store = test_store();
        // Set TTL to 0 seconds (already expired)
        store
            .put("ns", "k", serde_json::json!("temp"), Some(0))
            .unwrap();
        // Wait a moment for epoch to advance
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert!(store.get("ns", "k").is_none());
    }

    #[test]
    fn ttl_not_expired_returns_value() {
        let store = test_store();
        store
            .put("ns", "k", serde_json::json!("temp"), Some(3600))
            .unwrap();
        assert_eq!(store.get("ns", "k"), Some(serde_json::json!("temp")));
    }

    #[test]
    fn value_too_large_rejected() {
        let store = test_store();
        let big_value = serde_json::json!("x".repeat(MAX_VALUE_BYTES + 1));
        let result = store.put("ns", "k", big_value, None);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("too large"));
    }

    #[test]
    fn overwrite_existing_key() {
        let store = test_store();
        store.put("ns", "k", serde_json::json!(1), None).unwrap();
        store.put("ns", "k", serde_json::json!(2), None).unwrap();
        assert_eq!(store.get("ns", "k"), Some(serde_json::json!(2)));
    }

    #[test]
    fn json_value_types() {
        let store = test_store();
        store
            .put("ns", "str", serde_json::json!("hello"), None)
            .unwrap();
        store.put("ns", "num", serde_json::json!(42), None).unwrap();
        store
            .put("ns", "bool", serde_json::json!(true), None)
            .unwrap();
        store
            .put("ns", "null", serde_json::json!(null), None)
            .unwrap();
        store
            .put("ns", "arr", serde_json::json!([1, 2, 3]), None)
            .unwrap();
        store
            .put("ns", "obj", serde_json::json!({"a": 1}), None)
            .unwrap();

        assert_eq!(store.get("ns", "str"), Some(serde_json::json!("hello")));
        assert_eq!(store.get("ns", "num"), Some(serde_json::json!(42)));
        assert_eq!(store.get("ns", "bool"), Some(serde_json::json!(true)));
        assert_eq!(store.get("ns", "null"), Some(serde_json::json!(null)));
        assert_eq!(store.get("ns", "arr"), Some(serde_json::json!([1, 2, 3])));
        assert_eq!(store.get("ns", "obj"), Some(serde_json::json!({"a": 1})));
    }

    #[test]
    fn empty_list_for_missing_namespace() {
        let store = test_store();
        assert!(store.list("nonexistent").is_empty());
    }

    #[test]
    fn delete_nonexistent_is_noop() {
        let store = test_store();
        store.delete("ns", "missing").unwrap();
    }

    fn fill_to_the_cap(store: &MemoryStore, expires_at: Option<u64>) {
        let entry = Entry {
            value: serde_json::json!(1),
            expires_at,
        };
        let ns = (0..MAX_ENTRIES)
            .map(|i| (format!("k{i}"), entry.clone()))
            .collect();
        store.data.write().unwrap().insert("full".into(), ns);
    }

    #[test]
    fn expired_entries_make_room_at_the_cap() {
        let store = test_store();
        fill_to_the_cap(&store, Some(1));
        store.put("ns", "k", serde_json::json!(1), None).unwrap();
        assert_eq!(store.list_namespaces(), ["ns"]);
        assert_eq!(count(&store.data.read().unwrap()), 1);
    }

    #[test]
    fn at_the_cap_only_new_keys_are_refused() {
        let store = test_store();
        fill_to_the_cap(&store, None);
        store.put("full", "k0", serde_json::json!(2), None).unwrap();
        assert_eq!(store.get("full", "k0"), Some(serde_json::json!(2)));
        let refused = store.put("ns", "k", serde_json::json!(1), None);
        assert!(matches!(refused, Err(StoreError::Rejected(_))));
    }

    #[test]
    fn a_huge_ttl_does_not_wrap() {
        let store = test_store();
        store
            .put("ns", "k", serde_json::json!(1), Some(u64::MAX))
            .unwrap();
        assert_eq!(store.get("ns", "k"), Some(serde_json::json!(1)));
    }

    #[test]
    fn entries_survive_a_restart() {
        let store = test_store();
        store.put("ns", "k", serde_json::json!("v"), None).unwrap();
        store.put("ns", "gone", serde_json::json!(1), None).unwrap();
        store.delete("ns", "gone").unwrap();
        let reopened = MemoryStore::open(store.dir.path());
        assert_eq!(reopened.get("ns", "k"), Some(serde_json::json!("v")));
        assert!(reopened.get("ns", "gone").is_none());
    }

    #[test]
    fn a_damaged_file_is_kept_aside() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("memory.json"), r#"{"ns":{"k":{"val"#).unwrap();
        let store = MemoryStore::open(dir.path());
        assert!(store.list_namespaces().is_empty());
        store.put("ns", "new", serde_json::json!(1), None).unwrap();
        let kept = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .find(|e| e.file_name().to_string_lossy().contains("damaged"))
            .expect("the damaged file is kept");
        assert_eq!(
            fs::read_to_string(kept.path()).unwrap(),
            r#"{"ns":{"k":{"val"#
        );
    }

    #[test]
    fn a_failed_save_is_reported_and_changes_nothing() {
        let store = test_store();
        store.put("ns", "k", serde_json::json!(1), None).unwrap();
        // The temporary file cannot be created where a directory has its name.
        fs::create_dir(store.dir.path().join("memory.json.tmp")).unwrap();
        let failed = store.put("ns", "k", serde_json::json!(2), None);
        assert!(matches!(failed, Err(StoreError::NotSaved(_))));
        assert!(store.delete("ns", "k").is_err());
        assert_eq!(store.get("ns", "k"), Some(serde_json::json!(1)));
        assert_eq!(
            MemoryStore::open(store.dir.path()).get("ns", "k"),
            Some(serde_json::json!(1))
        );
    }

    #[test]
    fn parallel_writers_all_land_on_disk() {
        let store = test_store();
        std::thread::scope(|scope| {
            for t in 0..4 {
                let store = &store;
                scope.spawn(move || {
                    for i in 0..10 {
                        store
                            .put("ns", &format!("{t}-{i}"), serde_json::json!(i), None)
                            .unwrap();
                    }
                });
            }
        });
        assert_eq!(MemoryStore::open(store.dir.path()).list("ns").len(), 40);
    }
}
