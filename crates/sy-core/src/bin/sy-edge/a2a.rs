//! A2A (Agent-to-Agent) manager — peer discovery, heartbeat, delegation.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;

#[derive(Debug, Clone, Serialize)]
pub struct PeerInfo {
    pub id: String,
    pub url: String,
    pub last_seen: String,
    pub online: bool,
}

pub struct A2AManager {
    peers: Mutex<HashMap<String, PeerState>>,
}

struct PeerState {
    id: String,
    url: String,
    last_seen: Instant,
}

impl A2AManager {
    pub fn new() -> Self {
        Self {
            peers: Mutex::new(HashMap::new()),
        }
    }

    pub fn handle_message(&self, msg: &serde_json::Value) {
        if let (Some(msg_type), Some(from)) = (
            msg.get("type").and_then(|v| v.as_str()),
            msg.get("fromPeerId").and_then(|v| v.as_str()),
        ) && msg_type == "heartbeat"
        {
            let url = msg
                .get("url")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut peers = self.peers.lock().unwrap();
            peers.insert(
                from.to_string(),
                PeerState {
                    id: from.to_string(),
                    url,
                    last_seen: Instant::now(),
                },
            );
        }
    }

    #[allow(dead_code)]
    pub fn handle_heartbeat(&self, from: &str, url: &str) {
        let mut peers = self.peers.lock().unwrap();
        peers.insert(
            from.to_string(),
            PeerState {
                id: from.to_string(),
                url: url.to_string(),
                last_seen: Instant::now(),
            },
        );
    }

    pub fn list_peers(&self) -> Vec<PeerInfo> {
        let peers = self.peers.lock().unwrap();
        let offline_threshold = std::time::Duration::from_secs(180);

        peers
            .values()
            .map(|p| {
                let elapsed = p.last_seen.elapsed();
                PeerInfo {
                    id: p.id.clone(),
                    url: p.url.clone(),
                    last_seen: format!("{}s ago", elapsed.as_secs()),
                    online: elapsed < offline_threshold,
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_a2a() -> A2AManager {
        A2AManager::new()
    }

    #[test]
    fn new_has_no_peers() {
        let mgr = test_a2a();
        assert!(mgr.list_peers().is_empty());
    }

    #[test]
    fn handle_heartbeat_message() {
        let mgr = test_a2a();
        let msg = serde_json::json!({
            "type": "heartbeat",
            "fromPeerId": "peer-1",
            "url": "http://10.0.0.1:18891"
        });
        mgr.handle_message(&msg);
        let peers = mgr.list_peers();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].id, "peer-1");
        assert!(peers[0].online);
    }

    #[test]
    fn handle_heartbeat_via_method() {
        let mgr = test_a2a();
        mgr.handle_heartbeat("peer-2", "http://10.0.0.2:18891");
        let peers = mgr.list_peers();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].id, "peer-2");
    }

    #[test]
    fn multiple_peers() {
        let mgr = test_a2a();
        mgr.handle_heartbeat("peer-1", "http://10.0.0.1:18891");
        mgr.handle_heartbeat("peer-2", "http://10.0.0.2:18891");
        assert_eq!(mgr.list_peers().len(), 2);
    }

    #[test]
    fn heartbeat_updates_existing_peer() {
        let mgr = test_a2a();
        mgr.handle_heartbeat("peer-1", "http://old:18891");
        mgr.handle_heartbeat("peer-1", "http://new:18891");
        let peers = mgr.list_peers();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].url, "http://new:18891");
    }

    #[test]
    fn non_heartbeat_message_ignored() {
        let mgr = test_a2a();
        let msg = serde_json::json!({
            "type": "capability-query",
            "fromPeerId": "peer-1"
        });
        mgr.handle_message(&msg);
        // Only heartbeats add peers
        assert!(mgr.list_peers().is_empty());
    }

    #[test]
    fn peer_info_serialization() {
        let info = PeerInfo {
            id: "test".into(),
            url: "http://localhost:18891".into(),
            last_seen: "5s ago".into(),
            online: true,
        };
        let json = serde_json::to_string(&info).unwrap();
        assert!(json.contains("\"id\":\"test\""));
        assert!(json.contains("\"online\":true"));
    }
}
