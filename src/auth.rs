use super::*;
use argon2::{password_hash::SaltString, Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use webauthn_rs::prelude::*;

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Login {
    hash: Option<String>,
    pub key: Option<Passkey>,
}
impl Login {
    pub fn enabled(&self) -> bool {
        self.hash.is_some()
    }
}

#[derive(Default)]
pub struct Access {
    sessions: HashMap<String, u64>,
    attempts: VecDeque<u64>,
    registration: Option<(String, u64, PasskeyRegistration)>,
    challenges: HashMap<String, (u64, PasskeyAuthentication)>,
}
const DENIED: Failure = (
    Code::UNAUTHORIZED,
    "Sign-in failed. Check your password or passkey.",
);
const INTERNAL: Failure = (
    Code::INTERNAL_SERVER_ERROR,
    "Could not update login settings.",
);
const KEY: Failure = (
    Code::BAD_REQUEST,
    "Passkey verification failed. Try again on localhost.",
);
fn bytes<const N: usize>() -> [u8; N] {
    let mut buffer = [0; N];
    getrandom::fill(&mut buffer).expect("Random source unavailable");
    buffer
}
fn random() -> String {
    let bytes: [u8; 32] = bytes();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn cookie(h: &HeaderMap, port: u16) -> &str {
    let prefix = format!("vr_{port}=");
    h.get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.split(';')
                .find_map(|part| part.trim().strip_prefix(&prefix))
        })
        .unwrap_or("")
}
pub fn allowed(s: &App, h: &HeaderMap) -> bool {
    !s.config.lock().unwrap().login.enabled()
        || s.access
            .lock()
            .unwrap()
            .sessions
            .get(cookie(h, s.port))
            .is_some_and(|until| *until > now())
}
fn session(s: &App, enable: bool) -> Response {
    let mut access = s.access.lock().unwrap();
    let token = if enable {
        access.sessions.retain(|_, until| *until > now());
        let id = random();
        access.sessions.insert(id.clone(), now() + 43_200_000);
        id
    } else {
        String::new()
    };
    let age = if enable { 43200 } else { 0 };
    (
        [(
            header::SET_COOKIE,
            format!(
                "vr_{}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={age}",
                s.port
            ),
        )],
        Json(json!({})),
    )
        .into_response()
}
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Input {
    action: String,
    password: String,
    new_password: String,
    credential: Value,
    challenge: String,
}
async fn verify(s: &App, hash: String, password: String) -> Result<(), Failure> {
    {
        let mut a = s.access.lock().unwrap();
        a.attempts.retain(|ts| *ts + 60000 > now());
        if a.attempts.len() >= 8 {
            return Err((
                Code::TOO_MANY_REQUESTS,
                "Too many attempts. Try again in a minute.",
            ));
        }
        a.attempts.push_back(now());
    }
    let valid = tokio::task::spawn_blocking(move || {
        PasswordHash::new(&hash).is_ok_and(|hash| {
            Argon2::default()
                .verify_password(password.as_bytes(), &hash)
                .is_ok()
        })
    })
    .await
    .map_err(|_| INTERNAL)?;
    if !valid {
        return Err(DENIED);
    }
    s.access.lock().unwrap().attempts.clear();
    Ok(())
}
pub async fn handle(
    State(s): State<App>,
    h: HeaderMap,
    Json(input): Json<Input>,
) -> Result<Response, Failure> {
    management(&h)?;
    if input.password.len() > 1024 || input.new_password.len() > 1024 {
        return Err(BAD);
    }
    let _guard = s.edit.lock().await;
    let current = s.config.lock().unwrap().clone();
    let login = &current.login;
    let authorized = allowed(&s, &h);
    let id = cookie(&h, s.port);
    match input.action.as_str() {
        "logout" => {
            s.access.lock().unwrap().sessions.remove(id);
            return Ok(session(&s, false));
        }
        "login" => {
            verify(&s, login.hash.clone().ok_or(DENIED)?, input.password).await?;
            return Ok(session(&s, true));
        }
        "password" | "disable" if authorized => {
            if let Some(hash) = &login.hash {
                verify(&s, hash.clone(), input.password).await?;
            }
            let mut cfg = Config::clone(&current);
            let enable = input.action == "password";
            if enable {
                if input.new_password.chars().count() < 12 {
                    return Err((Code::BAD_REQUEST, "Use at least 12 characters."));
                }
                cfg.login.hash = Some(
                    tokio::task::spawn_blocking(move || {
                        let salt = SaltString::encode_b64(&bytes::<16>()).map_err(|_| INTERNAL)?;
                        Argon2::default()
                            .hash_password(input.new_password.as_bytes(), &salt)
                            .map(|p| p.to_string())
                            .map_err(|_| INTERNAL)
                    })
                    .await
                    .map_err(|_| INTERNAL)??,
                );
            } else {
                cfg.login = Login::default();
            }
            save(&s, Arc::new(cfg)).await?;
            *s.access.lock().unwrap() = Access::default();
            return Ok(session(&s, enable));
        }
        "remove" if authorized && login.enabled() => {
            verify(&s, login.hash.clone().unwrap(), input.password).await?;
            let mut cfg = Config::clone(&current);
            cfg.login.key = None;
            save(&s, Arc::new(cfg)).await?;
            *s.access.lock().unwrap() = Access::default();
            return Ok(session(&s, true));
        }
        _ => {}
    }
    if !login.enabled() {
        return Err(DENIED);
    }
    let origin = Url::parse(&format!("http://localhost:{}", s.port)).map_err(|_| KEY)?;
    if h.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(&format!("localhost:{}", s.port)) {
        return Err(KEY);
    }
    let web = WebauthnBuilder::new("localhost", &origin)
        .map_err(|_| KEY)?
        .rp_name("VibeRouter")
        .build()
        .map_err(|_| KEY)?;
    match input.action.as_str() {
        "register" if authorized && login.key.is_none() => {
            verify(&s, login.hash.clone().unwrap(), input.password).await?;
            let (options, state) = web
                .start_passkey_registration(Uuid::from_bytes(bytes()), "admin", "VibeRouter", None)
                .map_err(|_| KEY)?;
            s.access.lock().unwrap().registration = Some((id.into(), now() + 120000, state));
            Ok(Json(options).into_response())
        }
        "enroll" if authorized && login.key.is_none() => {
            let (_, _, state) = s
                .access
                .lock()
                .unwrap()
                .registration
                .take()
                .filter(|(owner, until, _)| owner == id && *until > now())
                .ok_or(KEY)?;
            let credential = serde_json::from_value(input.credential).map_err(|_| KEY)?;
            let mut cfg = Config::clone(&current);
            cfg.login.key = Some(
                web.finish_passkey_registration(&credential, &state)
                    .map_err(|_| KEY)?,
            );
            save(&s, Arc::new(cfg)).await?;
            Ok(Json(json!({})).into_response())
        }
        "challenge" => {
            let (options, state) = web
                .start_passkey_authentication(std::slice::from_ref(login.key.as_ref().ok_or(KEY)?))
                .map_err(|_| KEY)?;
            let challenge = random();
            let mut a = s.access.lock().unwrap();
            a.challenges.retain(|_, (until, _)| *until > now());
            if a.challenges.len() >= 32 {
                return Err((Code::TOO_MANY_REQUESTS, "Try again in two minutes."));
            }
            a.challenges
                .insert(challenge.clone(), (now() + 120000, state));
            Ok(Json(json!({"options":options,"challenge":challenge})).into_response())
        }
        "authenticate" => {
            let (_, state) = s
                .access
                .lock()
                .unwrap()
                .challenges
                .remove(&input.challenge)
                .filter(|(until, _)| *until > now())
                .ok_or(KEY)?;
            let credential = serde_json::from_value(input.credential).map_err(|_| KEY)?;
            let result = web
                .finish_passkey_authentication(&credential, &state)
                .map_err(|_| KEY)?;
            let mut cfg = Config::clone(&current);
            if cfg
                .login
                .key
                .as_mut()
                .ok_or(KEY)?
                .update_credential(&result)
                .ok_or(KEY)?
            {
                save(&s, Arc::new(cfg)).await?;
            }
            Ok(session(&s, true))
        }
        _ => Err(DENIED),
    }
}
