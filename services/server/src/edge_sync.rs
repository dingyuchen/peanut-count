use std::{
    collections::HashSet,
    fmt,
    fs::{File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Method, Response, StatusCode, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::store::{Conflict, OutgoingOp, RemoteOp, Store};

const INITIAL_PUSH_OPS: usize = 100;
const MAX_PUSH_BYTES: usize = 2 * 1024 * 1024;
const PULL_LIMIT: &str = "100";

#[derive(Serialize, Deserialize)]
struct Session {
    access_token: String,
    refresh_token: String,
    device_id: String,
    user_id: String,
}

#[derive(Serialize, Deserialize)]
struct Credentials {
    origin: String,
    session: Session,
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    device_id: String,
}

#[derive(Deserialize)]
struct Me {
    user_id: String,
}

#[derive(Deserialize)]
struct Pull {
    ops: Vec<RemoteOp>,
    head: i64,
    more: bool,
}

#[derive(Serialize)]
struct Push<'a> {
    device_id: &'a str,
    base_seq: i64,
    ops: &'a [OutgoingOp],
}

#[derive(Deserialize)]
struct Accepted {
    seq: i64,
    op_id: String,
    annotated_body: serde_json::Value,
}

#[derive(Deserialize)]
struct Rejected {
    op_id: String,
    code: String,
    reason: String,
}

#[derive(Deserialize)]
struct PushResult {
    accepted: Vec<Accepted>,
    rejected: Vec<Rejected>,
    head: i64,
}

#[derive(Deserialize)]
struct ApiError {
    error: ErrorDetails,
}

#[derive(Deserialize)]
struct ErrorDetails {
    code: String,
    message: String,
}

#[derive(Debug)]
struct HttpError {
    status: StatusCode,
    details: Option<String>,
}

impl fmt::Display for HttpError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "HTTP {}", self.status)?;
        if let Some(details) = &self.details {
            write!(formatter, ": {details}")?;
        }
        Ok(())
    }
}

impl std::error::Error for HttpError {}

fn retryable_push_error(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<HttpError>()
        .is_some_and(|err| err.status.is_server_error())
        || error
            .downcast_ref::<reqwest::Error>()
            .is_some_and(reqwest::Error::is_timeout)
}

struct Edge {
    client: Client,
    url: Url,
    origin: String,
}

impl Edge {
    fn new(value: &str) -> Result<Self> {
        let url = Url::parse(value).context("invalid edge URL")?;
        ensure!(
            (url.scheme() == "https"
                || (url.scheme() == "http"
                    && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none(),
            "use an HTTPS edge origin or an HTTP loopback origin for local development"
        );
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(60));
        if url.scheme() == "http" {
            builder = builder.no_proxy();
        }
        let client = builder.build()?;
        let origin = url.origin().ascii_serialization();
        Ok(Self {
            client,
            url,
            origin,
        })
    }

    fn request(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        token: Option<&str>,
        body: Option<Vec<u8>>,
    ) -> reqwest::RequestBuilder {
        let mut url = self.url.clone();
        url.set_path(path);
        let mut request = self
            .client
            .request(method, url)
            .header(
                "X-Peanut-Client",
                concat!("cli/", env!("CARGO_PKG_VERSION")),
            )
            .query(query);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request
                .header("Content-Type", "application/json")
                .body(body);
        }
        request
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        token: Option<&str>,
        body: Option<Vec<u8>>,
    ) -> Result<Response> {
        self.request(method, path, query, token, body)
            .send()
            .await
            .with_context(|| format!("request {path}"))
    }

    async fn post(&self, path: &str, body: serde_json::Value) -> Result<Response> {
        self.send(
            Method::POST,
            path,
            &[],
            None,
            Some(serde_json::to_vec(&body)?),
        )
        .await
    }
}

struct AuthenticatedEdge {
    edge: Edge,
    session: Session,
    credentials_path: Option<PathBuf>,
}

impl AuthenticatedEdge {
    fn from_saved(path: &Path, edge: Option<Edge>) -> Result<Self> {
        let credentials_path = sidecar(path, ".sync.json");
        let credentials = load_credentials(&credentials_path)?
            .context("run peanut-count login to save edge credentials")?;
        let edge = match edge {
            Some(edge) => edge,
            None => Edge::new(&credentials.origin)?,
        };
        ensure!(
            credentials.origin == edge.origin,
            "saved credentials belong to a different edge origin"
        );
        Ok(Self {
            edge,
            session: credentials.session,
            credentials_path: Some(credentials_path),
        })
    }

    async fn request<T: DeserializeOwned>(
        &mut self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Vec<u8>>,
    ) -> Result<T> {
        decode(self.send(method, path, query, body).await?)
            .await
            .with_context(|| format!("edge {path}"))
    }

    async fn send(
        &mut self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Vec<u8>>,
    ) -> Result<Response> {
        let mut response = self
            .edge
            .send(
                method.clone(),
                path,
                query,
                Some(&self.session.access_token),
                body.clone(),
            )
            .await?;
        if response.status() == StatusCode::UNAUTHORIZED {
            let Some(credentials_path) = &self.credentials_path else {
                anyhow::bail!("PEANUT_SYNC_TOKEN was rejected; provide a fresh access token");
            };
            let refreshed = self
                .edge
                .post(
                    "/v1/auth/refresh",
                    json!({
                        "refresh_token": self.session.refresh_token
                    }),
                )
                .await?;
            ensure!(
                refreshed.status() != StatusCode::UNAUTHORIZED,
                "edge session expired or was revoked; run peanut-count login again"
            );
            let session: Session = decode(refreshed).await?;
            ensure!(
                session.user_id == self.session.user_id
                    && session.device_id == self.session.device_id,
                "refresh returned a different edge account or device"
            );
            save_credentials(credentials_path, &self.edge.origin, &session)?;
            self.session = session;
            response = self
                .edge
                .send(method, path, query, Some(&self.session.access_token), body)
                .await?;
        }
        Ok(response)
    }

    async fn pull(&mut self, store: &mut Store) -> Result<()> {
        loop {
            let cursor = store.cursor()?;
            let page: Pull = self
                .request(
                    Method::GET,
                    "/v1/sync",
                    &[("since", &cursor.to_string()), ("limit", PULL_LIMIT)],
                    None,
                )
                .await?;
            let mut last = cursor;
            for op in &page.ops {
                ensure!(op.seq > last, "edge returned out-of-order operations");
                last = op.seq;
            }
            ensure!(
                if page.more {
                    last > cursor && last < page.head
                } else {
                    last == page.head
                },
                "edge returned inconsistent pull pagination at sequence {cursor}"
            );
            store.apply_page(&page.ops)?;
            if !page.more {
                return Ok(());
            }
        }
    }

    async fn push(&mut self, store: &mut Store, mut outbox: &[OutgoingOp]) -> Result<()> {
        let base_seq = store.cursor()?;
        let mut batch_limit = INITIAL_PUSH_OPS;
        // One fixed outbox per run. Concurrent local writes wait for the next sync.
        while !outbox.is_empty() {
            let request = Push {
                base_seq,
                device_id: &self.session.device_id,
                ops: &[],
            };
            let mut bytes = serde_json::to_vec(&request)?.len();
            let mut count = 0;
            for op in outbox.iter().take(batch_limit) {
                bytes += serde_json::to_vec(op)?.len() + usize::from(count != 0);
                if bytes > MAX_PUSH_BYTES {
                    break;
                }
                count += 1;
            }
            ensure!(
                count > 0,
                "operation {} exceeds the edge request size limit",
                outbox[0].op_id
            );
            let (batch, rest) = outbox.split_at(count);
            let body = serde_json::to_vec(&Push {
                ops: batch,
                ..request
            })?;
            let result: PushResult = match self
                .request(Method::POST, "/v1/sync", &[], Some(body))
                .await
            {
                Ok(result) => result,
                Err(error) if count > 1 && retryable_push_error(&error) => {
                    // The edge may already have committed part of this batch. Retry
                    // its prefix with the same IDs and keep the smaller limit.
                    batch_limit = count.div_ceil(2);
                    continue;
                }
                Err(error) => return Err(error),
            };
            let mut outstanding: HashSet<&str> = batch.iter().map(|op| op.op_id.as_str()).collect();
            let mut accepted = Vec::new();
            for op in result.accepted {
                ensure!(
                    outstanding.remove(op.op_id.as_str())
                        && op.seq > base_seq
                        && op.seq <= result.head,
                    "edge returned an invalid push acknowledgment"
                );
                accepted.push(RemoteOp {
                    seq: op.seq,
                    op_id: op.op_id,
                    body: op.annotated_body,
                });
            }
            let mut rejected = Vec::new();
            for op in result.rejected {
                ensure!(
                    outstanding.remove(op.op_id.as_str()),
                    "edge rejected an unexpected operation"
                );
                rejected.push((
                    op.op_id,
                    Conflict {
                        code: op.code,
                        reason: op.reason,
                    },
                ));
            }
            ensure!(
                outstanding.is_empty() && result.head >= base_seq,
                "edge returned an incomplete push result"
            );
            store.record_push(&accepted, &rejected)?;
            outbox = rest;
        }
        Ok(())
    }
}

pub async fn export(path: &Path, out: &mut impl Write) -> Result<()> {
    let path = path
        .canonicalize()
        .context("locate the ledger used for login")?;
    let credentials_lock = lock(&path)?;
    let mut client = AuthenticatedEdge::from_saved(&path, None)?;
    let response = client
        .send(Method::GET, "/v1/export.beancount", &[], None)
        .await?;
    let response = checked(response).await.context("edge Beancount export")?;
    ensure!(
        response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("text/plain")),
        "edge Beancount export returned an unexpected content type"
    );
    let body = response
        .bytes()
        .await
        .context("read edge Beancount export")?;
    drop(credentials_lock);
    out.write_all(&body)?;
    Ok(())
}

pub async fn sync(path: &Path, url: &str, token: Option<String>) -> Result<()> {
    let edge = Edge::new(url)?;
    let mut store = Store::open(path)?;
    let path = path.canonicalize()?;
    let _lock = lock(&path)?;
    let mut client = match token {
        Some(access_token) => {
            let claims = claims(&access_token)?;
            AuthenticatedEdge {
                edge,
                session: Session {
                    access_token,
                    refresh_token: String::new(),
                    user_id: claims.sub,
                    device_id: claims.device_id,
                },
                credentials_path: None,
            }
        }
        None => AuthenticatedEdge::from_saved(&path, Some(edge))?,
    };
    let me: Me = client.request(Method::GET, "/v1/me", &[], None).await?;
    ensure!(
        me.user_id == client.session.user_id,
        "edge returned a different account"
    );
    store.bind_peer(&format!("{}/{}", client.edge.origin, me.user_id))?;
    client.pull(&mut store).await?;
    let outbox = store.outbox()?;
    client.push(&mut store, &outbox).await?;
    client.pull(&mut store).await?;

    let cursor = store.cursor()?;
    let conflicts = store.conflicts()?;
    if !conflicts.is_empty() {
        let reasons = conflicts
            .into_iter()
            .map(|(id, conflict)| format!("{id}: {}: {}", conflict.code, conflict.reason))
            .collect::<Vec<_>>()
            .join("\n");
        anyhow::bail!(
            "sync reached sequence {cursor}; conflicts remain. Run peanut-count status.\n{reasons}"
        );
    }
    println!("Synced through sequence {cursor}");
    Ok(())
}

pub async fn login(path: &Path, url: &str, email: &str) -> Result<()> {
    let edge = Edge::new(url)?;
    let store = Store::open(path)?;
    let path = path.canonicalize()?;
    let _lock = lock(&path)?;
    let credentials_path = sidecar(&path, ".sync.json");
    let previous = match load_credentials(&credentials_path) {
        Ok(credentials) => credentials,
        Err(error) => {
            eprintln!(
                "Could not load saved edge credentials ({error:#}). Signing in again will replace them."
            );
            None
        }
    };
    let device_id = previous
        .filter(|credentials| credentials.origin == edge.origin)
        .map_or_else(
            || Uuid::now_v7().to_string(),
            |credentials| credentials.session.device_id,
        );
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let _: serde_json::Value = decode(
        edge.post(
            "/v1/auth/magic/request",
            json!({
                "email": email,
                "code_challenge": challenge,
            }),
        )
        .await?,
    )
    .await?;
    eprint!("Check your email. Paste the sign-in link or its token, then press Enter: ");
    io::stderr().flush()?;
    let mut input = String::new();
    io::stdin().read_line(&mut input)?;
    let input = input.trim();
    let token = input
        .rsplit_once("#token=")
        .map_or(input, |(_, token)| token);
    ensure!(!token.is_empty(), "no magic-link token entered");
    let verified = edge
        .post(
            "/v1/auth/magic/verify",
            json!({
                "token": token,
                "verifier": verifier,
                "device_id": device_id,
            }),
        )
        .await?;
    let session: Session = decode(verified).await?;
    ensure!(
        session.device_id == device_id,
        "edge returned a different device"
    );
    store.bind_peer(&format!("{}/{}", edge.origin, session.user_id))?;
    save_credentials(&credentials_path, &edge.origin, &session)?;
    println!("Signed in. Run peanut-count sync to exchange entries.");
    Ok(())
}

async fn decode<T: DeserializeOwned>(response: Response) -> Result<T> {
    let bytes = checked(response).await?.bytes().await?;
    serde_json::from_slice(&bytes).context("invalid edge JSON response")
}

async fn checked(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let bytes = response.bytes().await?;
    let details = if status == StatusCode::UPGRADE_REQUIRED {
        #[derive(Deserialize)]
        struct UpgradeRequired {
            min_client_version: String,
        }
        Some(match serde_json::from_slice::<UpgradeRequired>(&bytes) {
            Ok(error) => format!(
                "Update peanut-count to version {} or later to sync",
                error.min_client_version
            ),
            Err(_) => "Update peanut-count to sync".to_string(),
        })
    } else {
        serde_json::from_slice::<ApiError>(&bytes)
            .ok()
            .map(|error| format!("{}: {}", error.error.code, error.error.message))
    };
    Err(HttpError { status, details }.into())
}

// These claims only supply request parameters. The edge verifies the signature and device.
fn claims(token: &str) -> Result<Claims> {
    let mut parts = token.split('.');
    let (Some(_), Some(payload), Some(_), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        anyhow::bail!("PEANUT_SYNC_TOKEN must be an edge access JWT");
    };
    let bytes = URL_SAFE_NO_PAD
        .decode(payload)
        .context("decode edge access JWT")?;
    serde_json::from_slice(&bytes).context("read edge access JWT claims")
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

pub fn lock(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(sidecar(path, ".sync.lock"))?;
    file.try_lock()
        .context("another login or sync operation is using this database")?;
    Ok(file)
}

fn load_credentials(path: &Path) -> Result<Option<Credentials>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("open edge credentials"),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            file.metadata()?.permissions().mode() & 0o777 == 0o600,
            "edge credentials must have permissions 0600 ({})",
            path.display()
        );
    }
    Ok(Some(
        serde_json::from_reader(file).context("read edge credentials")?,
    ))
}

fn save_credentials(path: &Path, origin: &str, session: &Session) -> Result<()> {
    #[derive(Serialize)]
    struct Saved<'a> {
        origin: &'a str,
        session: &'a Session,
    }
    let mut file = tempfile::Builder::new()
        .prefix(".peanut-sync-")
        .suffix(".tmp")
        .tempfile_in(path.parent().context("credential directory")?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    serde_json::to_writer(&mut file, &Saved { origin, session })?;
    file.as_file().sync_all()?;
    file.persist(path)
        .map_err(|err| err.error)
        .context("save edge credentials")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sets_the_cli_version_on_requests() {
        let edge = Edge::new("https://edge.test").unwrap();
        let request = edge
            .request(Method::GET, "/v1/sync", &[], None, None)
            .build()
            .unwrap();
        assert_eq!(
            request.headers()["x-peanut-client"],
            concat!("cli/", env!("CARGO_PKG_VERSION"))
        );
    }

    #[tokio::test]
    async fn reports_the_required_version_without_retrying() {
        let response = axum::http::Response::builder()
            .status(StatusCode::UPGRADE_REQUIRED)
            .body(json!({"code": "client_too_old", "min_client_version": "2.3.4"}).to_string())
            .unwrap()
            .into();
        let error = checked(response).await.unwrap_err();
        assert!(
            error
                .to_string()
                .contains("Update peanut-count to version 2.3.4 or later")
        );
        assert!(!retryable_push_error(&error));
    }
}
