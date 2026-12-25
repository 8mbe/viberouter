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
fn denied() -> Failure {
    fail(
        Code::UNAUTHORIZED,
        "Sign-in failed. Check your password or passkey.",
    )
}
fn internal() -> Failure {
    fail(
        Code::INTERNAL_SERVER_ERROR,
        "Could not update login settings.",
    )
}
fn key_error(message: impl Into<Cow<'static, str>>) -> Failure {
    fail(Code::BAD_REQUEST, message)
}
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
            return Err(fail(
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
    .map_err(|_| internal())?;
    if !valid {
        return Err(denied());
    }
    s.access.lock().unwrap().attempts.clear();
    Ok(())
}
pub async fn handle(
    State(s): State<App>,
    h: HeaderMap,
    CleanJson(input): CleanJson<Input>,
) -> Result<Response, Failure> {
    management(&h)?;
    if input.password.len() > 1024 {
        return Err(fail(
            Code::BAD_REQUEST,
            "Password must be 1024 characters or fewer.",
        ));
    }
    if input.new_password.len() > 1024 {
        return Err(fail(
            Code::BAD_REQUEST,
            "New password must be 1024 characters or fewer.",
        ));
    }
    let authorized = allowed(&s, &h);
    let id = cookie(&h, s.port);
    match input.action.as_str() {
        "logout" => {
            s.access.lock().unwrap().sessions.remove(id);
            return Ok(session(&s, false));
        }
        "login" => {
            let hash = s
                .config
                .lock()
                .unwrap()
                .login
                .hash
                .clone()
                .ok_or_else(denied)?;
            verify(&s, hash.clone(), input.password).await?;
            if s.config.lock().unwrap().login.hash.as_deref() != Some(hash.as_str()) {
                return Err(denied());
            }
            return Ok(session(&s, true));
        }
        "password" | "disable" if authorized => {
            let old_hash = s.config.lock().unwrap().login.hash.clone();
            if let Some(hash) = &old_hash {
                verify(&s, hash.clone(), input.password).await?;
            }
            let enable = input.action == "password";
            let new_hash = if enable {
                if input.new_password.chars().count() < 12 {
                    return Err(fail(Code::BAD_REQUEST, "Use at least 12 characters."));
                }
                let new_password = input.new_password;
                Some(
                    tokio::task::spawn_blocking(move || {
                        let salt =
                            SaltString::encode_b64(&bytes::<16>()).map_err(|_| internal())?;
                        Argon2::default()
                            .hash_password(new_password.as_bytes(), &salt)
                            .map(|p| p.to_string())
                            .map_err(|_| internal())
                    })
                    .await
                    .map_err(|_| internal())??,
                )
            } else {
                None
            };
            let _guard = s.edit.lock().await;
            let current = s.config.lock().unwrap().clone();
            if current.login.hash != old_hash {
                return Err(fail(
                    Code::CONFLICT,
                    "Login settings changed while verifying. Refresh the page and try again.",
                ));
            }
            let mut cfg = Config::clone(&current);
            if enable {
                cfg.login.hash = new_hash;
            } else {
                cfg.login = Login::default();
            }
            save(&s, Arc::new(cfg)).await?;
            *s.access.lock().unwrap() = Access::default();
            return Ok(session(&s, enable));
        }
        "remove" if authorized => {
            let old_hash = s.config.lock().unwrap().login.hash.clone();
            let Some(hash) = old_hash.clone() else {
                return Err(denied());
            };
            verify(&s, hash, input.password).await?;
            let _guard = s.edit.lock().await;
            let current = s.config.lock().unwrap().clone();
            if current.login.hash != old_hash {
                return Err(fail(
                    Code::CONFLICT,
                    "Login settings changed while verifying. Refresh the page and try again.",
                ));
            }
            let mut cfg = Config::clone(&current);
            cfg.login.key = None;
            save(&s, Arc::new(cfg)).await?;
            *s.access.lock().unwrap() = Access::default();
            return Ok(session(&s, true));
        }
        _ => {}
    }
    let current = s.config.lock().unwrap().clone();
    if !current.login.enabled() {
        return Err(denied());
    }
    if !matches!(
        input.action.as_str(),
        "register" | "enroll" | "challenge" | "authenticate"
    ) {
        return Err(fail(
            Code::BAD_REQUEST,
            "Unknown authentication action. Refresh the page and try again.",
        ));
    }
    let expected_host = format!("localhost:{}", s.port);
    let origin = Url::parse(&format!("http://{expected_host}"))
        .map_err(|_| key_error("Could not configure passkey origin for localhost."))?;
    if h.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(expected_host.as_str()) {
        return Err(key_error(format!(
            "Passkeys require http://{expected_host}. Reopen VibeRouter at http://{expected_host} instead of 127.0.0.1 and try again."
        )));
    }
    let web = WebauthnBuilder::new("localhost", &origin)
        .map_err(|_| key_error("Could not initialize passkey verification on localhost."))?
        .rp_name("VibeRouter")
        .build()
        .map_err(|_| key_error("Could not initialize passkey verification on localhost."))?;
    match input.action.as_str() {
        "register" if authorized && current.login.key.is_none() => {
            let old_hash = current.login.hash.clone().ok_or_else(denied)?;
            verify(&s, old_hash.clone(), input.password).await?;
            let _guard = s.edit.lock().await;
            let latest = s.config.lock().unwrap().clone();
            if latest.login.hash.as_deref() != Some(old_hash.as_str()) || latest.login.key.is_some()
            {
                return Err(fail(
                    Code::CONFLICT,
                    "Login settings changed while verifying. Refresh the page and try again.",
                ));
            }
            let (options, state) = web
                .start_passkey_registration(Uuid::from_bytes(bytes()), "admin", "VibeRouter", None)
                .map_err(|_| key_error("Could not start passkey registration. Try again."))?;
            s.access.lock().unwrap().registration = Some((id.into(), now() + 120000, state));
            Ok(Json(options).into_response())
        }
        "enroll" if authorized && current.login.key.is_none() => {
            let _guard = s.edit.lock().await;
            let latest = s.config.lock().unwrap().clone();
            if !latest.login.enabled() || latest.login.key.is_some() {
                return Err(fail(
                    Code::CONFLICT,
                    "Passkey registration state changed. Refresh the page and try again.",
                ));
            }
            let (_, _, state) = s
                .access
                .lock()
                .unwrap()
                .registration
                .take()
                .filter(|(owner, until, _)| owner == id && *until > now())
                .ok_or_else(|| {
                    key_error("Passkey registration expired. Start passkey setup again.")
                })?;
            let credential = serde_json::from_value(input.credential).map_err(|_| {
                key_error("Invalid passkey credential payload. Try registering again.")
            })?;
            let mut cfg = Config::clone(&latest);
            cfg.login.key = Some(
                web.finish_passkey_registration(&credential, &state)
                    .map_err(|_| {
                        key_error("Passkey registration verification failed. Try again on localhost.")
                    })?,
            );
            save(&s, Arc::new(cfg)).await?;
            Ok(Json(json!({})).into_response())
        }
        "challenge" => {
            let passkey = current.login.key.as_ref().ok_or_else(|| {
                key_error(
                    "No passkey is registered for this dashboard. Sign in with your password instead.",
                )
            })?;
            let (options, state) = web
                .start_passkey_authentication(std::slice::from_ref(passkey))
                .map_err(|_| {
                    key_error("Could not start passkey sign-in. Try again or use your password.")
                })?;
            let challenge = random();
            let mut a = s.access.lock().unwrap();
            a.challenges.retain(|_, (until, _)| *until > now());
            if a.challenges.len() >= 32 {
                return Err(fail(
                    Code::TOO_MANY_REQUESTS,
                    "Try again in two minutes.",
                ));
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
                .ok_or_else(|| {
                    key_error(
                        "Passkey challenge expired. Click Sign in with passkey to try again.",
                    )
                })?;
            let credential = serde_json::from_value(input.credential).map_err(|_| {
                key_error("Invalid passkey response. Try signing in again.")
            })?;
            let result = web
                .finish_passkey_authentication(&credential, &state)
                .map_err(|_| {
                    key_error("Passkey verification failed. Try again or sign in with your password.")
                })?;
            let _guard = s.edit.lock().await;
            let mut cfg = Config::clone(&s.config.lock().unwrap());
            let updated = cfg
                .login
                .key
                .as_mut()
                .ok_or_else(|| {
                    key_error(
                        "No passkey is registered for this dashboard. Sign in with your password instead.",
                    )
                })?
                .update_credential(&result)
                .ok_or_else(|| {
                    key_error(
                        "Passkey credential could not be updated. Try again or sign in with your password.",
                    )
                })?;
            if updated {
                save(&s, Arc::new(cfg)).await?;
            }
            Ok(session(&s, true))
        }
        _ => Err(denied()),
    }
}
