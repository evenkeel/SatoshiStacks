//! scruple-ecash-teller: the only program that opens the SatoshiStacks house ecash wallet.
//!
//! It swaps a player's `scashA` note into house notes (`receive`) and makes a fresh
//! note for a player out of house notes (`send`). All cryptography is the upstream
//! `scruple-mint` code, pinned by commit in Cargo.toml and never edited.
//!
//! Two things the upstream wallet does not do are added here, both as small journal
//! files beside the wallet:
//!
//!   * `send` takes a caller-chosen `reference`. The upstream wallet picks its own
//!     random request id and forgets a finished send, so a reply lost on the way
//!     back to the caller would lose the note. The journal remembers which
//!     reference a send belongs to and keeps the finished note until the caller
//!     says it has stored it (`forget`). Asking again with the same reference
//!     returns the same note and never makes a second one.
//!   * `receive` remembers every note it has swapped in, so the caller can ask
//!     again about a note after a crash and get the same answer.
//!
//! Every command prints exactly one JSON object on stdout:
//!   {"ok":true, ...}   or   {"ok":false,"code":"...","error":"..."}
//! Requests that carry a note or an amount are read as one JSON object from stdin,
//! so a note never appears in a command line. The wallet passphrase is read only
//! from $SCRUPLE_ECASH_PASSPHRASE. Nothing here prints a seed, and a note is only
//! ever printed as the result of the `send` that made it.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use scruple_cash_core::{
    compute_commitment, compute_note_id, compute_nullifier, FederationInfo, FederationStatus,
    Hash32, MintQuoteState, Network, NullifierState, TokenV1, BEARER_LOCK_HASH,
};
use scruple_cash_wallet::{
    verify_federation_info, FederationClient, SendResult, Wallet, WalletError, WalletNoteState,
    WalletStore, WALLET_STATE_FILE,
};
use serde_json::{json, Map, Value};

const PASSPHRASE_ENV: &str = "SCRUPLE_ECASH_PASSPHRASE";
const SEND_JOURNAL: &str = "teller-sends.json";
const RECEIVE_JOURNAL: &str = "teller-receives.json";
/// The upstream wallet refuses to hold more than a "pocket change" cap by default.
/// The house wallet holds what players deposit, so the cap is lifted.
const HOUSE_BALANCE_CAP: u64 = 1 << 62;
/// Amounts cross into JavaScript as numbers.
const MAX_SAFE_AMOUNT: u64 = (1 << 53) - 1;

struct Failure {
    code: &'static str,
    error: String,
}

fn fail<T>(code: &'static str, error: impl Into<String>) -> Result<T, Failure> {
    Err(Failure { code, error: error.into() })
}

/// What an upstream error means for the caller. Anything that is not clearly
/// "the mint could not be reached" or "the wallet refused before doing anything"
/// is reported as MINT_INVALID: an answer that could not be trusted.
fn wallet_err(e: WalletError) -> Failure {
    let code = match &e {
        WalletError::Transport(_) | WalletError::Timeout(_) => "MINT_UNAVAILABLE",
        WalletError::Api { status, .. } if *status >= 500 => "MINT_UNAVAILABLE",
        WalletError::Api { .. } => "MINT_REJECTED",
        WalletError::InsufficientBalance { .. } => "INSUFFICIENT_FUNDS",
        WalletError::InvalidArgument(_) => "BAD_REQUEST",
        WalletError::UnknownFederation(_) | WalletError::InvalidFederation(_) => "FEDERATION_MISMATCH",
        WalletError::Storage(_)
        | WalletError::Crypto(_)
        | WalletError::NetworkMismatch { .. }
        | WalletError::SoftBalanceCapExceeded { .. } => "WALLET",
        _ => "MINT_INVALID",
    };
    Failure { code, error: e.to_string().chars().take(300).collect() }
}

// ------------------------------------------------------------------ arguments

fn parse_flags(args: &[String]) -> Result<HashMap<String, String>, Failure> {
    let mut out = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let Some(name) = args[i].strip_prefix("--") else {
            return fail("BAD_REQUEST", format!("unexpected argument {:?}", args[i]));
        };
        let Some(value) = args.get(i + 1) else {
            return fail("BAD_REQUEST", format!("missing value for --{name}"));
        };
        out.insert(name.to_string(), value.clone());
        i += 2;
    }
    Ok(out)
}

fn required<'a>(flags: &'a HashMap<String, String>, name: &str) -> Result<&'a str, Failure> {
    match flags.get(name) {
        Some(v) if !v.is_empty() => Ok(v.as_str()),
        _ => fail("BAD_REQUEST", format!("--{name} is required")),
    }
}

fn parse_hash(s: &str, what: &str) -> Result<Hash32, Failure> {
    let bytes = hex::decode(s).ok().filter(|b| b.len() == 32);
    match bytes {
        Some(b) => Ok(b.try_into().expect("length checked")),
        None => fail("BAD_REQUEST", format!("{what} must be 64 hex characters")),
    }
}

/// The network the caller says it is on, spelled out in full. The wallet is
/// opened for that network only and the mint must say it is on the same one, so
/// a note from one network can never be taken for another's.
fn network(flags: &HashMap<String, String>) -> Result<Network, Failure> {
    match required(flags, "network")? {
        "mainnet" => Ok(Network::Mainnet),
        "testnet" => Ok(Network::Testnet),
        "devnet" => Ok(Network::Devnet),
        other => fail("BAD_REQUEST", format!("--network must be mainnet, testnet or devnet, not {other:?}")),
    }
}

struct Ctx {
    dir: PathBuf,
    mint: String,
    fed: Hash32,
    network: Network,
}

fn ctx(flags: &HashMap<String, String>) -> Result<Ctx, Failure> {
    Ok(Ctx {
        network: network(flags)?,
        dir: PathBuf::from(required(flags, "wallet-dir")?),
        mint: required(flags, "mint")?.to_string(),
        fed: parse_hash(required(flags, "federation")?, "--federation")?,
    })
}

fn read_body() -> Result<Value, Failure> {
    let mut raw = String::new();
    std::io::stdin()
        .read_to_string(&mut raw)
        .map_err(|e| Failure { code: "BAD_REQUEST", error: format!("could not read the request: {e}") })?;
    let body: Value = serde_json::from_str(&raw)
        .map_err(|_| Failure { code: "BAD_REQUEST", error: "the request is not valid JSON".into() })?;
    if !body.is_object() {
        return fail("BAD_REQUEST", "the request must be a JSON object");
    }
    Ok(body)
}

fn body_str<'a>(body: &'a Value, name: &str) -> Result<&'a str, Failure> {
    match body.get(name).and_then(Value::as_str) {
        Some(s) if !s.is_empty() => Ok(s),
        _ => fail("BAD_REQUEST", format!("\"{name}\" is required")),
    }
}

fn body_amount(body: &Value, name: &str) -> Result<u64, Failure> {
    match body.get(name).and_then(Value::as_u64) {
        Some(n) if n > 0 && n <= MAX_SAFE_AMOUNT => Ok(n),
        _ => fail("BAD_REQUEST", format!("\"{name}\" must be a whole number of grains")),
    }
}

// --------------------------------------------------------------------- wallet

/// The passphrase is used only when the wallet file needs it, so a stray
/// environment variable can never silently encrypt a plain wallet.
fn passphrase_for(dir: &Path) -> Result<Option<String>, Failure> {
    let env = std::env::var(PASSPHRASE_ENV).ok().filter(|p| !p.is_empty());
    let path = dir.join(WALLET_STATE_FILE);
    if !path.exists() {
        return Ok(env);
    }
    let raw = fs::read(&path).map_err(|e| Failure { code: "WALLET", error: format!("could not read the wallet file: {e}") })?;
    let head: Value = serde_json::from_slice(&raw)
        .map_err(|_| Failure { code: "WALLET", error: "the wallet file is not readable".into() })?;
    if head.get("format").and_then(Value::as_str) == Some("plain") {
        return Ok(None);
    }
    if env.is_none() {
        return fail("WALLET", format!("the wallet is encrypted; set ${PASSPHRASE_ENV}"));
    }
    Ok(env)
}

fn lock(dir: &Path) -> Result<fs::File, Failure> {
    fs::create_dir_all(dir).map_err(|e| Failure { code: "WALLET", error: format!("could not create the wallet folder: {e}") })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    WalletStore::lock_wallet_dir(dir).map_err(wallet_err)
}

/// Open the house wallet for the federation the caller expects. `create` makes a
/// new wallet when none exists.
///
/// Joining a federation costs three rounds of requests to the guardians, so it is
/// done once: by `init` (every time it runs, which also refreshes the guardians'
/// addresses) or the first time a wallet meets this federation. After that the
/// wallet's own record is used. Nothing is lost by that: every send, receive and
/// balance check goes through the library's sync, which checks the network and the
/// federation id against a quorum of guardians before it does anything else. The
/// returned info is therefore as fresh as the last such sync, which `balance`
/// (run by the site on every maintenance pass) keeps recent.
async fn open(c: &Ctx, create: bool) -> Result<(Wallet, FederationInfo, bool), Failure> {
    let exists = c.dir.join(WALLET_STATE_FILE).exists();
    let pass = passphrase_for(&c.dir)?;
    let mut wallet = if exists {
        Wallet::open(&c.dir, c.network, pass).map_err(wallet_err)?
    } else if create {
        // The 24 words stay inside the wallet file. They are never printed.
        let (w, _words) = Wallet::init(&c.dir, c.network, pass, Some(HOUSE_BALANCE_CAP)).map_err(wallet_err)?;
        w
    } else {
        return fail("WALLET", "there is no house ecash wallet yet; run init first");
    };
    let known = wallet.data().federations.get(&hex::encode(c.fed)).map(|rec| rec.info.clone());
    let info = match known {
        Some(info) if !create => info,
        _ => wallet
            .join_federation(std::slice::from_ref(&c.mint), Some(HOUSE_BALANCE_CAP))
            .await
            .map_err(wallet_err)?,
    };
    if info.federation_id != c.fed {
        return fail(
            "FEDERATION_MISMATCH",
            format!("the mint is federation {}, expected {}", hex::encode(info.federation_id), hex::encode(c.fed)),
        );
    }
    if info.network != c.network {
        return fail("FEDERATION_MISMATCH", format!("the mint is on {}, expected {}", info.network, c.network));
    }
    let fed_hex = hex::encode(c.fed);
    let cap = wallet.balances().into_iter().find(|b| b.federation_id == fed_hex).map(|b| b.soft_balance_cap_grains);
    if cap != Some(HOUSE_BALANCE_CAP) {
        wallet.set_soft_balance_cap(&c.fed, HOUSE_BALANCE_CAP).map_err(wallet_err)?;
    }
    Ok((wallet, info, !exists))
}

// -------------------------------------------------------------------- journal

fn journal_load(path: &Path) -> Result<Map<String, Value>, Failure> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let raw = fs::read(path).map_err(|e| Failure { code: "WALLET", error: format!("could not read {}: {e}", path.display()) })?;
    match serde_json::from_slice::<Value>(&raw) {
        Ok(Value::Object(map)) => Ok(map),
        // A journal that cannot be read must stop everything: guessing could pay twice.
        _ => fail("WALLET", format!("{} is damaged; operator review required", path.display())),
    }
}

/// Written to a temporary file, flushed to disk, then renamed over the old one.
fn journal_save(path: &Path, map: &Map<String, Value>) -> Result<(), Failure> {
    let err = |e: std::io::Error| Failure { code: "WALLET", error: format!("could not save {}: {e}", path.display()) };
    let tmp = path.with_extension("json.tmp");
    {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(err)?;
        file.write_all(&serde_json::to_vec(map).expect("journal serializes")).map_err(err)?;
        file.sync_all().map_err(err)?;
    }
    fs::rename(&tmp, path).map_err(err)?;
    if let Some(parent) = path.parent() {
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------- notes

struct Parsed {
    amount: u64,
    tree_id: u32,
    nullifiers: Vec<Hash32>,
    /// What identifies this note for good: a hash of its nullifiers. Unlike a hash
    /// of the text, it is the same however the note was re-encoded.
    key: String,
}

/// Check a pasted note without talking to anyone: checksum and format, that it
/// belongs to our federation, and that it is a plain bearer note.
fn parse_token(text: &str, fed: &Hash32) -> Result<Parsed, Failure> {
    let bad = || Failure { code: "BAD_TOKEN", error: "that is not a valid ecash note".into() };
    let token = TokenV1::decode_string(text).map_err(|_| bad())?;
    token.validate().map_err(|_| bad())?;
    if token.fed_id != *fed {
        return fail("WRONG_FEDERATION", "that note is from a different mint");
    }
    if token.notes.is_empty() {
        return Err(bad());
    }
    if token.notes.iter().any(|n| n.lock_desc.is_some()) {
        return fail("LOCKED_NOTE", "that note is locked to a key and cannot be deposited");
    }
    let tree_id = token.notes[0].tree_id;
    if token.notes.iter().any(|n| n.tree_id != tree_id) {
        return Err(bad());
    }
    let mut amount = 0u64;
    let mut nullifiers = Vec::with_capacity(token.notes.len());
    let mut hasher = blake3::Hasher::new();
    for n in &token.notes {
        amount = amount.checked_add(n.amount).filter(|a| *a <= MAX_SAFE_AMOUNT).ok_or_else(bad)?;
        let cm = compute_commitment(fed, tree_id, n.amount, &BEARER_LOCK_HASH, &compute_note_id(&n.secret)).map_err(|_| bad())?;
        let nf = compute_nullifier(fed, tree_id, &cm, &n.secret);
        hasher.update(&nf);
        nullifiers.push(nf);
    }
    Ok(Parsed { amount, tree_id, nullifiers, key: hasher.finalize().to_hex().to_string() })
}

fn state_name(s: NullifierState) -> &'static str {
    match s {
        NullifierState::Unspent => "UNSPENT",
        NullifierState::Pending => "PENDING",
        NullifierState::Spent => "SPENT",
        NullifierState::Pruned => "PRUNED",
    }
}

// ------------------------------------------------------------------- commands

async fn cmd_info(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let mint = required(flags, "mint")?.to_string();
    let client = FederationClient::new(vec![mint]).map_err(wallet_err)?;
    let info = client.info().await.map_err(wallet_err)?;
    // Recomputes the federation id from the guardian keys and checks the quorum rule (3M > 2N).
    verify_federation_info(&info).map_err(wallet_err)?;
    Ok(json!({
        "federation_id": hex::encode(info.federation_id),
        "network": info.network.to_string(),
        "status": match info.status { FederationStatus::Active => "ACTIVE", FederationStatus::Migrating => "MIGRATING" },
        "threshold": info.custody.threshold,
        "guardians_total": info.custody.guardians_total,
        "swap_fee_grains": info.fees.swap_fee_grains,
        "min_mint_grains": info.limits.min_mint_grains,
        "max_mint_grains": info.limits.max_mint_grains,
    }))
}

async fn cmd_init(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let _lock = lock(&c.dir)?;
    let (_, info, created) = open(&c, true).await?;
    Ok(json!({ "created": created, "federation_id": hex::encode(info.federation_id), "network": info.network.to_string() }))
}

fn cmd_decode(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    network(flags)?;
    let fed = parse_hash(required(flags, "federation")?, "--federation")?;
    let body = read_body()?;
    let p = parse_token(body_str(&body, "token")?, &fed)?;
    Ok(json!({ "note_key": p.key, "amount": p.amount, "notes": p.nullifiers.len() }))
}

fn received_reply(key: &str, entry: &Value, reused: bool) -> Value {
    json!({ "note_key": key, "amount": entry["amount"], "received": entry["received"], "fee": entry["fee"], "reused": reused })
}

/// Swap a note into the house wallet and record that it was done.
async fn receive_and_record(
    c: &Ctx, wallet: &mut Wallet, journal: &mut Map<String, Value>, text: &str, p: &Parsed,
) -> Result<Value, Failure> {
    match wallet.receive(text).await {
        Ok((note, _)) => {
            let entry = json!({ "amount": p.amount, "received": note.amount, "fee": p.amount.saturating_sub(note.amount) });
            journal.insert(p.key.clone(), entry.clone());
            journal_save(&c.dir.join(RECEIVE_JOURNAL), journal)?;
            Ok(received_reply(&p.key, &entry, false))
        }
        Err(e) => {
            // Why did it fail? If the mint says the note is spent, that is the answer
            // for good; anything else may be worth another try.
            let spent = wallet
                .checkstate_private(&c.fed, p.tree_id, &p.nullifiers)
                .await
                .map(|states| states.iter().any(|s| matches!(s, NullifierState::Spent | NullifierState::Pruned)))
                .unwrap_or(false);
            if spent {
                return fail("ALREADY_SPENT", "that note has already been used");
            }
            Err(wallet_err(e))
        }
    }
}

async fn cmd_receive(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let body = read_body()?;
    let text = body_str(&body, "token")?;
    let p = parse_token(text, &c.fed)?;
    let _lock = lock(&c.dir)?;
    let mut journal = journal_load(&c.dir.join(RECEIVE_JOURNAL))?;
    if let Some(entry) = journal.get(&p.key) {
        return Ok(received_reply(&p.key, entry, true));
    }
    let (mut wallet, info, _) = open(&c, false).await?;
    if info.status != FederationStatus::Active {
        return fail("MINT_MIGRATING", "the mint is not accepting swaps right now");
    }
    receive_and_record(&c, &mut wallet, &mut journal, text, &p).await
}

/// After a crash the caller may know a note only by its key. Answer from the
/// journal, or finish a receive the wallet had started; NOT_FOUND means the note
/// never reached the wallet, so nothing was taken.
async fn cmd_receive_status(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let body = read_body()?;
    let key = body_str(&body, "note_key")?.to_string();
    let _lock = lock(&c.dir)?;
    let mut journal = journal_load(&c.dir.join(RECEIVE_JOURNAL))?;
    if let Some(entry) = journal.get(&key) {
        return Ok(received_reply(&key, entry, true));
    }
    let (mut wallet, _, _) = open(&c, false).await?;
    let started: Vec<String> = wallet.data().pending_receives.values().map(|r| r.token_str.clone()).collect();
    for text in started {
        let Ok(p) = parse_token(&text, &c.fed) else { continue };
        if p.key == key {
            return receive_and_record(&c, &mut wallet, &mut journal, &text, &p).await;
        }
    }
    fail("NOT_FOUND", "that note never reached the wallet")
}

fn send_reply(reference: &str, entry: &Value, reused: bool) -> Value {
    json!({
        "reference": reference, "reused": reused, "token": entry["token"], "amount": entry["amount"],
        "fee": entry["fee"], "tree_id": entry["tree_id"], "nullifier": entry["nullifier"],
    })
}

fn done_entry(c: &Ctx, res: &SendResult) -> Result<Value, Failure> {
    let p = parse_token(&res.token, &c.fed)
        .map_err(|f| Failure { code: "MINT_INVALID", error: format!("the note just made does not read back: {}", f.error) })?;
    Ok(json!({
        "state": "done", "amount": res.amount_grains, "fee": res.fee_grains, "token": res.token,
        "tree_id": p.tree_id, "nullifier": hex::encode(p.nullifiers[0]),
    }))
}

fn string_list(entry: &Value, name: &str) -> Vec<String> {
    entry[name].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default()
}

/// Settle every send that was started and never answered. Sends run strictly one
/// at a time under the wallet lock, so a send the wallet has on record that was
/// not there when a reference started can only belong to that reference.
///   - on record: finish it (the wallet reuses the same request id and secret);
///   - not on record and the house notes it could have spent are untouched: it
///     never began, so the reference is free to start again;
///   - not on record and those notes are gone: the swap finished but its note was
///     lost between the wallet and this journal. Marked `lost` for the operator.
async fn settle_started(c: &Ctx, wallet: &mut Wallet, journal: &mut Map<String, Value>) -> Result<Option<Failure>, Failure> {
    let path = c.dir.join(SEND_JOURNAL);
    let started: Vec<(String, Value)> = journal
        .iter()
        .filter(|(_, e)| e["state"] == "started")
        .map(|(k, e)| (k.clone(), e.clone()))
        .collect();
    let mut blocked = None;
    for (reference, entry) in started {
        let before = string_list(&entry, "pending_before");
        let on_record = wallet.data().pending_sends.keys().find(|k| !before.contains(k)).cloned();
        if let Some(request_id) = on_record {
            match wallet.resume_pending_send(&request_id).await {
                Ok(res) => {
                    journal.insert(reference, done_entry(c, &res)?);
                    journal_save(&path, journal)?;
                }
                Err(e) => blocked = Some(wallet_err(e)),
            }
            continue;
        }
        let untouched = string_list(&entry, "unspent_before").iter().all(|id| {
            wallet.data().notes.iter().any(|n| &n.id == id && n.state == WalletNoteState::Unspent)
        });
        if untouched {
            journal.remove(&reference);
        } else {
            let mut lost = entry.clone();
            lost["state"] = json!("lost");
            journal.insert(reference, lost);
        }
        journal_save(&path, journal)?;
    }
    Ok(blocked)
}

async fn cmd_send(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let body = read_body()?;
    let reference = body_str(&body, "reference")?.to_string();
    let amount = body_amount(&body, "amount")?;
    if reference.len() > 100 || !reference.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_') {
        return fail("BAD_REQUEST", "\"reference\" must be letters, digits, - or _");
    }
    let _lock = lock(&c.dir)?;
    let path = c.dir.join(SEND_JOURNAL);
    let mut journal = journal_load(&path)?;

    // What is already known about this reference?
    let known = |journal: &Map<String, Value>| -> Result<Option<Value>, Failure> {
        let Some(entry) = journal.get(&reference) else { return Ok(None) };
        if entry["amount"].as_u64() != Some(amount) {
            return fail("CONFLICT", "this reference was used for a different amount");
        }
        match entry["state"].as_str() {
            Some("done") => Ok(Some(send_reply(&reference, entry, true))),
            Some("lost") => fail("SEND_LOST", "the swap for this reference finished but its note was not kept; operator review required"),
            _ => Ok(None),
        }
    };
    if let Some(reply) = known(&journal)? {
        return Ok(reply);
    }

    let (mut wallet, info, _) = open(&c, false).await?;
    let blocked = settle_started(&c, &mut wallet, &mut journal).await?;
    if let Some(reply) = known(&journal)? {
        return Ok(reply);
    }
    if let Some(failure) = blocked {
        // An earlier send (this reference or another) is still waiting on the mint.
        // Nothing new is started until it is settled.
        return fail("SEND_PENDING", format!("an earlier send is still waiting on the mint: {}", failure.error));
    }
    if info.status != FederationStatus::Active {
        return fail("MINT_MIGRATING", "the mint is not accepting swaps right now");
    }

    let pending_before: Vec<String> = wallet.data().pending_sends.keys().cloned().collect();
    let unspent_before: Vec<String> = wallet.unspent_notes(&c.fed).into_iter().map(|n| n.id).collect();
    journal.insert(reference.clone(), json!({
        "state": "started", "amount": amount, "pending_before": pending_before, "unspent_before": unspent_before,
    }));
    journal_save(&path, &journal)?;

    match wallet.send(&c.fed, amount, "").await {
        Ok(res) => {
            let entry = done_entry(&c, &res)?;
            journal.insert(reference.clone(), entry.clone());
            journal_save(&path, &journal)?;
            Ok(send_reply(&reference, &entry, false))
        }
        Err(e) => {
            let on_record = wallet.data().pending_sends.keys().any(|k| !pending_before.contains(k));
            if on_record {
                // The wallet wrote the send down before the failure, so the mint may
                // have it. The same reference finishes it later.
                return fail("SEND_PENDING", format!("the send was started and its outcome is not known yet: {}", wallet_err(e).error));
            }
            // It failed before the wallet committed to anything: nothing was sent.
            journal.remove(&reference);
            journal_save(&path, &journal)?;
            Err(wallet_err(e))
        }
    }
}

/// The caller has stored the note; drop our copy of it. The rest of the entry
/// stays so the reference can never be used for a second note.
fn cmd_forget(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    network(flags)?;
    let dir = PathBuf::from(required(flags, "wallet-dir")?);
    let body = read_body()?;
    let reference = body_str(&body, "reference")?;
    let _lock = lock(&dir)?;
    let path = dir.join(SEND_JOURNAL);
    let mut journal = journal_load(&path)?;
    let mut forgotten = false;
    if let Some(entry) = journal.get_mut(reference) {
        if entry["state"] == "done" && !entry["token"].is_null() {
            entry["token"] = Value::Null;
            forgotten = true;
        }
    }
    if forgotten {
        journal_save(&path, &journal)?;
    }
    Ok(json!({ "forgotten": forgotten }))
}

async fn cmd_checkstate(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let body = read_body()?;
    let Some(list) = body.get("notes").and_then(Value::as_array) else {
        return fail("BAD_REQUEST", "\"notes\" must be a list");
    };
    if list.len() > 1024 {
        return fail("BAD_REQUEST", "at most 1024 notes at a time");
    }
    let mut by_tree: BTreeMap<u32, Vec<Hash32>> = BTreeMap::new();
    for item in list {
        let tree = item.get("tree_id").and_then(Value::as_u64).and_then(|t| u32::try_from(t).ok());
        let Some(tree) = tree else { return fail("BAD_REQUEST", "each note needs a tree_id") };
        let nf = parse_hash(item.get("nullifier").and_then(Value::as_str).unwrap_or(""), "nullifier")?;
        by_tree.entry(tree).or_default().push(nf);
    }
    let _lock = lock(&c.dir)?;
    let (wallet, _, _) = open(&c, false).await?;
    let mut states = Vec::new();
    for (tree, nullifiers) in &by_tree {
        // Padded with decoys and agreed by a quorum of guardians (upstream).
        let answers = wallet.checkstate_private(&c.fed, *tree, nullifiers).await.map_err(wallet_err)?;
        for (nf, state) in nullifiers.iter().zip(answers) {
            states.push(json!({ "tree_id": tree, "nullifier": hex::encode(nf), "state": state_name(state) }));
        }
    }
    Ok(json!({ "states": states }))
}

async fn cmd_balance(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let _lock = lock(&c.dir)?;
    let (mut wallet, _, _) = open(&c, false).await?;
    // A fresh, quorum-checked look at the federation: its status and swap fee are
    // reported below, and it is what the next send's status check will read.
    let info = wallet.sync_federation(&c.fed).await.map_err(wallet_err)?;
    wallet.sync_note_states(&c.fed).await.map_err(wallet_err)?;
    let fed_hex = hex::encode(c.fed);
    let b = wallet.balances().into_iter().find(|b| b.federation_id == fed_hex);
    let lost = journal_load(&c.dir.join(SEND_JOURNAL))?.values().filter(|e| e["state"] == "lost").count();
    Ok(json!({
        "balance": wallet.balance_for_federation(&c.fed),
        "pending_send": b.as_ref().map(|b| b.pending_send_grains).unwrap_or(0),
        "notes": b.as_ref().map(|b| b.unspent_note_count).unwrap_or(0),
        "swap_fee_grains": info.fees.swap_fee_grains,
        "status": match info.status { FederationStatus::Active => "ACTIVE", FederationStatus::Migrating => "MIGRATING" },
        "lost_sends": lost,
    }))
}

/// Stocking the house wallet: ask the mint for an on-chain address to pay.
async fn cmd_fund_address(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let amount = body_amount(&read_body()?, "amount")?;
    let _lock = lock(&c.dir)?;
    let (mut wallet, _, _) = open(&c, false).await?;
    let q = wallet.mint_quote(&c.fed, amount).await.map_err(wallet_err)?;
    Ok(json!({
        "quote_id": q.quote_id, "address": q.address, "amount": q.amount_grains,
        "required_confirmations": q.required_confirmations, "expiry_unix": q.expiry_unix,
    }))
}

/// Stocking the house wallet: turn a confirmed payment into house notes.
async fn cmd_fund_claim(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = ctx(flags)?;
    let body = read_body()?;
    let quote_id = body_str(&body, "quote_id")?;
    let _lock = lock(&c.dir)?;
    let (mut wallet, _, _) = open(&c, false).await?;
    let q = wallet.poll_mint_quote(&c.fed, quote_id).await.map_err(wallet_err)?;
    let mut minted = 0u64;
    if matches!(q.state, MintQuoteState::Paid | MintQuoteState::Issued) {
        let before = wallet.balance_for_federation(&c.fed);
        wallet.mint(&c.fed, quote_id).await.map_err(wallet_err)?;
        minted = wallet.balance_for_federation(&c.fed).saturating_sub(before);
    }
    Ok(json!({
        "state": format!("{:?}", q.state), "confirmations": q.confirmations,
        "required_confirmations": q.required_confirmations, "credited": q.credited_grains,
        "minted": minted, "balance": wallet.balance_for_federation(&c.fed),
    }))
}

async fn run(args: &[String]) -> Result<Value, Failure> {
    let Some(command) = args.first() else {
        return fail("BAD_REQUEST", "usage: scruple-ecash-teller <info|init|decode|receive|receive-status|send|forget|checkstate|balance|fund-address|fund-claim> --flags");
    };
    let flags = parse_flags(&args[1..])?;
    match command.as_str() {
        "info" => cmd_info(&flags).await,
        "init" => cmd_init(&flags).await,
        "decode" => cmd_decode(&flags),
        "receive" => cmd_receive(&flags).await,
        "receive-status" => cmd_receive_status(&flags).await,
        "send" => cmd_send(&flags).await,
        "forget" => cmd_forget(&flags),
        "checkstate" => cmd_checkstate(&flags).await,
        "balance" => cmd_balance(&flags).await,
        "fund-address" => cmd_fund_address(&flags).await,
        "fund-claim" => cmd_fund_claim(&flags).await,
        other => fail("BAD_REQUEST", format!("unknown command {other:?}")),
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (reply, code) = match run(&args).await {
        Ok(Value::Object(mut map)) => {
            map.insert("ok".into(), Value::Bool(true));
            (Value::Object(map), 0)
        }
        Ok(other) => (json!({ "ok": true, "result": other }), 0),
        Err(f) => (json!({ "ok": false, "code": f.code, "error": f.error }), 1),
    };
    println!("{reply}");
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use scruple_cash_core::{CompactNote, SUITE_PQ_STARK_BLAKE3, TOKEN_VERSION_V1};

    const FED: Hash32 = [7u8; 32];

    fn token(fed: Hash32, notes: Vec<CompactNote>) -> String {
        TokenV1 { version: TOKEN_VERSION_V1, suite_id: SUITE_PQ_STARK_BLAKE3, fed_id: fed, gateway_url: "https://mint.example".into(), memo: String::new(), notes }
            .encode_string()
            .unwrap()
    }
    fn note(amount: u64, secret: u8) -> CompactNote {
        CompactNote { tree_id: 0, leaf_index: 5, amount, secret: [secret; 32], lock_desc: None }
    }

    #[test]
    fn a_plain_note_reads_and_its_key_ignores_the_memo() {
        let a = parse_token(&token(FED, vec![note(10_000, 1)]), &FED).ok().unwrap();
        assert_eq!(a.amount, 10_000);
        assert_eq!(a.nullifiers.len(), 1);
        let with_memo = TokenV1 { version: TOKEN_VERSION_V1, suite_id: SUITE_PQ_STARK_BLAKE3, fed_id: FED, gateway_url: "https://other.example".into(), memo: "hi".into(), notes: vec![note(10_000, 1)] }
            .encode_string()
            .unwrap();
        assert_eq!(parse_token(&with_memo, &FED).ok().unwrap().key, a.key, "the same note re-encoded is the same note");
        assert_ne!(parse_token(&token(FED, vec![note(10_000, 2)]), &FED).ok().unwrap().key, a.key);
    }

    #[test]
    fn several_notes_add_up() {
        let p = parse_token(&token(FED, vec![note(10_000, 1), note(2_500, 2)]), &FED).ok().unwrap();
        assert_eq!((p.amount, p.nullifiers.len()), (12_500, 2));
    }

    #[test]
    fn bad_notes_are_refused_with_the_right_reason() {
        let code = |text: &str| parse_token(text, &FED).err().map(|f| f.code);
        assert_eq!(code("hello"), Some("BAD_TOKEN"));
        let good = token(FED, vec![note(10_000, 1)]);
        let mut damaged = good.clone().into_bytes();
        let last = damaged.len() - 1;
        damaged[last] = if damaged[last] == b'A' { b'B' } else { b'A' };
        assert_eq!(code(std::str::from_utf8(&damaged).unwrap()), Some("BAD_TOKEN"), "checksum");
        assert_eq!(code(&token([8u8; 32], vec![note(10_000, 1)])), Some("WRONG_FEDERATION"));
        let mut locked = note(10_000, 1);
        locked.lock_desc = Some(vec![1, 2, 3]);
        let locked = TokenV1 { version: TOKEN_VERSION_V1, suite_id: SUITE_PQ_STARK_BLAKE3, fed_id: FED, gateway_url: String::new(), memo: String::new(), notes: vec![locked] }.encode_string();
        if let Ok(text) = locked {
            assert!(matches!(code(&text), Some("LOCKED_NOTE") | Some("BAD_TOKEN")));
        }
    }

    #[test]
    fn the_network_must_be_named_in_full() {
        let flags = |n: &str| HashMap::from([("network".to_string(), n.to_string())]);
        assert!(matches!(network(&flags("mainnet")), Ok(Network::Mainnet)));
        assert!(matches!(network(&flags("testnet")), Ok(Network::Testnet)));
        assert_eq!(network(&flags("main")).err().map(|f| f.code), Some("BAD_REQUEST"));
        assert_eq!(network(&flags("")).err().map(|f| f.code), Some("BAD_REQUEST"));
        assert!(network(&HashMap::new()).is_err());
    }

    #[test]
    fn journals_survive_a_round_trip_and_a_damaged_one_stops_everything() {
        let dir = std::env::temp_dir().join(format!("ecash-teller-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("j.json");
        assert!(journal_load(&path).ok().unwrap().is_empty());
        let mut map = Map::new();
        map.insert("r1".into(), json!({ "state": "started", "amount": 5 }));
        journal_save(&path, &map).ok().unwrap();
        assert_eq!(journal_load(&path).ok().unwrap()["r1"]["amount"], 5);
        fs::write(&path, b"{not json").unwrap();
        assert_eq!(journal_load(&path).err().map(|f| f.code), Some("WALLET"));
        let _ = fs::remove_dir_all(&dir);
    }
}
