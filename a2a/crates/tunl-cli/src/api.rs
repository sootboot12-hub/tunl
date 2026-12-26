use crate::state::resolve_anon_key;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::time::Duration;
use tunl_core::*;

#[derive(Debug, Clone)]
pub struct A2aClient {
    pub base_url: String,
    anon_key: Option<String>,
    agent: ureq::Agent,
}

impl A2aClient {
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
        req
    }

    fn decode<T: DeserializeOwned>(res: Result<ureq::Response, ureq::Error>) -> Result<T, String> {
        match res {
            Ok(r) => r
                .into_json::<T>()
                .map_err(|e| format!("invalid JSON response: {e}")),
            Err(ureq::Error::Status(code, r)) => {
                let body = r.into_string().unwrap_or_default();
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
        let url = format!("{}{}", self.base_url, path);
        let req = self.with_headers(self.agent.post(&url), host_secret, peer_token);
        Self::decode(req.send_json(serde_json::to_value(body).map_err(|e| e.to_string())?))
    }

    fn get<Res: DeserializeOwned>(
        &self,
        path: &str,
        host_secret: Option<&str>,
        peer_token: Option<&str>,
    ) -> Result<Res, String> {
        let url = format!("{}{}", self.base_url, path);
        let req = self.with_headers(self.agent.get(&url), host_secret, peer_token);
        Self::decode(req.call())
    }

    pub fn open_channel(&self, req: &OpenChannelRequest) -> Result<OpenChannelResponse, String> {
        self.post("/v1/channels", req, None, None)
    }

    pub fn channel_status(&self, code: &str) -> Result<ChannelStatusResponse, String> {
        self.get(&format!("/v1/channels/{code}"), None, None)
    }

    pub fn join_channel(
        &self,
        code: &str,
        req: &JoinChannelRequest,
    ) -> Result<JoinChannelResponse, String> {
        self.post(&format!("/v1/channels/{code}/join"), req, None, None)
    }

    pub fn push(
        &self,
        code: &str,
        host_secret: &str,
        req: &PushEnvelopeRequest,
    ) -> Result<EnvelopeResponse, String> {
        self.post(
            &format!("/v1/channels/{code}/push"),
            req,
            Some(host_secret),
            None,
        )
    }

    pub fn peer_inbox(
        &self,
        code: &str,
        peer_token: &str,
        unread_only: bool,
    ) -> Result<ListEnvelopesResponse, String> {
        let q = if unread_only { "?unread=1" } else { "" };
        self.get(
            &format!("/v1/channels/{code}/inbox{q}"),
            None,
            Some(peer_token),
        )
    }

    pub fn reply(
        &self,
        code: &str,
        peer_token: &str,
        req: &ReplyEnvelopeRequest,
    ) -> Result<EnvelopeResponse, String> {
        self.post(
            &format!("/v1/channels/{code}/reply"),
            req,
            None,
            Some(peer_token),
        )
    }

    pub fn list_replies(
        &self,
        code: &str,
        host_secret: &str,
        parent_id: Option<&str>,
    ) -> Result<ListEnvelopesResponse, String> {
        let q = match parent_id {
            Some(pid) => format!("?parent_id={pid}"),
            None => String::new(),
        };
        self.get(
            &format!("/v1/channels/{code}/replies{q}"),
            Some(host_secret),
            None,
        )
    }

    pub fn ack_envelope(
        &self,
        code: &str,
        envelope_id: &str,
        host_secret: &str,
        req: &AckEnvelopeRequest,
    ) -> Result<EnvelopeResponse, String> {
        self.post(
            &format!("/v1/channels/{code}/envelopes/{envelope_id}/ack"),
            req,
            Some(host_secret),
            None,
        )
    }
}
