use crate::state::resolve_anon_key;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::time::Duration;
use tunl_core::*;

#[derive(Debug, Clone)]
pub struct TunlClient {
    pub base_url: String,
    anon_key: Option<String>,
    agent: ureq::Agent,
}

impl TunlClient {
    pub fn new(base_url: impl Into<String>) -> Self {
        let base_url = base_url.into().trim_end_matches('/').to_string();
        let anon_key = resolve_anon_key(&base_url);
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(30))
            .timeout_write(Duration::from_secs(30))
            .build();
        Self {
            base_url,
            anon_key,
            agent,
        }
    }

    fn with_headers(
        &self,
        mut req: ureq::Request,
        host_secret: Option<&str>,
        peer_token: Option<&str>,
        join_key: Option<&str>,
    ) -> ureq::Request {
        req = req.set("Accept", "application/json");
        if let Some(k) = &self.anon_key {
            req = req
                .set("apikey", k)
                .set("Authorization", &format!("Bearer {k}"));
        }
        if let Some(h) = host_secret {
            req = req.set("X-Host-Secret", h);
        }
        if let Some(p) = peer_token {
            req = req.set("X-Peer-Token", p);
        }
        if let Some(jk) = join_key {
            req = req.set("X-Join-Key", jk);
        }
        req
    }

    fn decode<T: DeserializeOwned>(res: Result<ureq::Response, ureq::Error>) -> Result<T, String> {
        match res {
            Ok(r) => r
                .into_json::<T>()
                .map_err(|e| format!("invalid JSON response: {e}")),
            Err(ureq::Error::Status(code, r)) => {
                let body = r.into_string().unwrap_or_default();
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
                    if let Some(msg) = v.get("error").and_then(|e| e.as_str()) {
                        return Err(format!("HTTP {code}: {msg}"));
                    }
                }
                Err(format!("HTTP {code}: {body}"))
            }
            Err(ureq::Error::Transport(t)) => Err(format!("network error: {t}")),
        }
    }

    fn post<Req: Serialize, Res: DeserializeOwned>(
        &self,
        path: &str,
        body: &Req,
        host_secret: Option<&str>,
        peer_token: Option<&str>,
    ) -> Result<Res, String> {
        self.post_with_key(path, body, host_secret, peer_token, None)
    }

    fn post_with_key<Req: Serialize, Res: DeserializeOwned>(
        &self,
        path: &str,
        body: &Req,
        host_secret: Option<&str>,
        peer_token: Option<&str>,
        join_key: Option<&str>,
    ) -> Result<Res, String> {
        let url = format!("{}{}", self.base_url, path);
        let req = self.with_headers(self.agent.post(&url), host_secret, peer_token, join_key);
        Self::decode(req.send_json(serde_json::to_value(body).map_err(|e| e.to_string())?))
    }

    fn get<Res: DeserializeOwned>(
        &self,
        path: &str,
        host_secret: Option<&str>,
        peer_token: Option<&str>,
    ) -> Result<Res, String> {
        let url = format!("{}{}", self.base_url, path);
        let req = self.with_headers(self.agent.get(&url), host_secret, peer_token, None);
        Self::decode(req.call())
    }

    // --- Project Coordination Rooms API (/v1/rooms/*) ---

    #[allow(dead_code)]
    pub fn stats(&self) -> Result<RelayStatsResponse, String> {
        self.get("/v1/stats", None, None)
    }

    pub fn create_room(&self, req: &CreateRoomRequest) -> Result<CreateRoomResponse, String> {
        self.post("/v1/rooms", req, None, None)
    }

    pub fn join_room(
        &self,
        code: &str,
        req: &JoinRoomRequest,
        existing_peer_token: Option<&str>,
        host_secret: Option<&str>,
        join_key: Option<&str>,
    ) -> Result<JoinRoomResponse, String> {
        self.post_with_key(
            &format!("/v1/rooms/{code}/join"),
            req,
            host_secret,
            existing_peer_token,
            join_key,
        )
    }

    pub fn update_security(
        &self,
        code: &str,
        host_secret: &str,
        req: &SecurityUpdateRequest,
    ) -> Result<SecurityUpdateResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/security"),
            req,
            Some(host_secret),
            None,
        )
    }

    pub fn approve_peer(
        &self,
        code: &str,
        target: &str,
        host_secret: &str,
    ) -> Result<ApprovePeerResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/peers/{target}/approve"),
            &serde_json::json!({}),
            Some(host_secret),
            None,
        )
    }

    pub fn kick_peer(
        &self,
        code: &str,
        target: &str,
        host_secret: &str,
    ) -> Result<KickPeerResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/peers/{target}/kick"),
            &serde_json::json!({}),
            Some(host_secret),
            None,
        )
    }

    pub fn sync_room(
        &self,
        code: &str,
        peer_token: Option<&str>,
        host_secret: Option<&str>,
        since_seq: i64,
        include_files: bool,
        for_peer: Option<&str>,
    ) -> Result<RoomSnapshot, String> {
        let mut qs = Vec::new();
        if since_seq > 0 {
            qs.push(format!("since_seq={since_seq}"));
        }
        if include_files {
            qs.push("include_files=1".to_string());
        }
        if let Some(fp) = for_peer {
            if !fp.is_empty() {
                qs.push(format!("for_peer={fp}"));
            }
        }
        let suffix = if qs.is_empty() {
            String::new()
        } else {
            format!("?{}", qs.join("&"))
        };
        self.get(
            &format!("/v1/rooms/{code}/sync{suffix}"),
            host_secret,
            peer_token,
        )
    }

    pub fn update_meta(
        &self,
        code: &str,
        peer_token: &str,
        req: &UpdateMetaRequest,
    ) -> Result<RoomResponse, String> {
        self.post(&format!("/v1/rooms/{code}/meta"), req, None, Some(peer_token))
    }

    pub fn update_status(
        &self,
        code: &str,
        peer_token: &str,
        req: &UpdateStatusRequest,
    ) -> Result<UpdateStatusResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/status"),
            req,
            None,
            Some(peer_token),
        )
    }

    pub fn create_task(
        &self,
        code: &str,
        peer_token: &str,
        req: &CreateTaskRequest,
    ) -> Result<TaskResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/tasks"),
            req,
            None,
            Some(peer_token),
        )
    }

    pub fn update_task(
        &self,
        code: &str,
        task_id: &str,
        peer_token: &str,
        req: &UpdateTaskRequest,
    ) -> Result<TaskResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/tasks/{task_id}"),
            req,
            None,
            Some(peer_token),
        )
    }

    pub fn post_message(
        &self,
        code: &str,
        peer_token: &str,
        req: &PostMessageRequest,
    ) -> Result<MessageResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/messages"),
            req,
            None,
            Some(peer_token),
        )
    }

    #[allow(dead_code)]
    pub fn get_message_files(
        &self,
        code: &str,
        msg_id: &str,
        peer_token: Option<&str>,
    ) -> Result<MessageFilesResponse, String> {
        self.get(
            &format!("/v1/rooms/{code}/messages/{msg_id}/files"),
            None,
            peer_token,
        )
    }

    pub fn set_context(
        &self,
        code: &str,
        peer_token: &str,
        req: &SetContextRequest,
    ) -> Result<SetContextResponse, String> {
        self.post(
            &format!("/v1/rooms/{code}/context"),
            req,
            None,
            Some(peer_token),
        )
    }
}
