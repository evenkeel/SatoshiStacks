//! scruple-teller: the only program that touches the SatoshiStacks Scruple hot wallet.
//!
//! The official `scruple send` command signs and broadcasts in one step, and
//! rolls its wallet back when the broadcast call reports an error. A broadcast
//! whose reply is lost would then be rolled back although the network has the
//! transaction, which a payments service must never mistake for "not sent".
//!
//! This helper splits the two steps. `prepare` builds and signs a withdrawal,
//! locks its inputs, and records the transaction in the wallet file under a
//! caller-chosen reference BEFORE anything is broadcast. It never broadcasts.
//! The caller stores the returned transaction and submits it to the node itself;
//! submitting the same transaction twice is harmless. Calling `prepare` again
//! with the same reference returns the transaction already signed for it, so a
//! crash at any point can never produce a second, different payment.
//!
//! Every command prints exactly one JSON object on stdout:
//!   {"ok":true, ...}   or   {"ok":false,"code":"...","error":"..."}
//! The wallet passphrase is read only from $SCRUPLE_PASSPHRASE.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use scruple::crypto::{format_address, format_address_bech32m, parse_address_for_network, Hash32};
use scruple::params::{Network, ADDR_VERSION_SQISIGN_L1, DUST_FLOOR, MIN_RELAY_FEE_PER_BYTE};
use scruple::rpc::{
    call_rpc_with_timeout, read_rpc_cookie_file, ChainInfo, SpendableUtxo, MAX_ADDR_HASH_FILTER,
};
use scruple::types::{OutPoint, Utxo};
use scruple::wallet::{Wallet, WalletError, WalletFileLock};
use serde::Deserialize;
use serde_json::{json, Value};
use zeroize::Zeroizing;

const PASSPHRASE_ENV: &str = "SCRUPLE_PASSPHRASE";
const REF_LABEL_PREFIX: &str = "teller-ref:";
/// Coins (`<txid>:<out index>`, comma separated) spent by the transaction of a reference.
const INPUTS_LABEL_PREFIX: &str = "teller-in:";
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const LOCK_WAIT: Duration = Duration::from_secs(20);

struct Failure {
    code: &'static str,
    error: String,
}

fn fail<T>(code: &'static str, error: impl Into<String>) -> Result<T, Failure> {
    Err(Failure { code, error: error.into() })
}

struct Common {
    wallet: PathBuf,
    rpc: String,
    cookie_file: PathBuf,
    network: Network,
}

fn parse_network(s: &str) -> Result<Network, Failure> {
    match s {
        "mainnet" => Ok(Network::Mainnet),
        "testnet" => Ok(Network::Testnet),
        "devnet" => Ok(Network::Devnet),
        other => fail("BAD_REQUEST", format!("unknown network {other:?}")),
    }
}

/// Minimal flag parser: `--name value` pairs after the command word.
fn parse_flags(args: &[String]) -> Result<HashMap<String, String>, Failure> {
    let mut out = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let key = &args[i];
        let Some(name) = key.strip_prefix("--") else {
            return fail("BAD_REQUEST", format!("unexpected argument {key:?}"));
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

fn common(flags: &HashMap<String, String>) -> Result<Common, Failure> {
    Ok(Common {
        wallet: PathBuf::from(required(flags, "wallet")?),
        rpc: required(flags, "rpc")?.to_string(),
        cookie_file: PathBuf::from(required(flags, "cookie-file")?),
        network: parse_network(required(flags, "network")?)?,
    })
}

fn passphrase() -> Option<Zeroizing<String>> {
    std::env::var(PASSPHRASE_ENV)
        .ok()
        .filter(|p| !p.is_empty())
        .map(Zeroizing::new)
}

fn load_wallet(path: &Path, pass: &Option<Zeroizing<String>>) -> Result<Wallet, Failure> {
    if !path.exists() {
        return fail("WALLET", format!("wallet file {} does not exist", path.display()));
    }
    let encrypted = Wallet::is_encrypted_file(path)
        .map_err(|e| Failure { code: "WALLET", error: e.to_string() })?;
    if encrypted && pass.is_none() {
        return fail("WALLET", format!("wallet is encrypted; set ${PASSPHRASE_ENV}"));
    }
    // An unencrypted wallet must never be silently encrypted (or the reverse) by
    // a stray environment variable: the passphrase is only used when the file needs it.
    let use_pass = if encrypted { pass.as_ref().map(|p| p.as_str()) } else { None };
    Wallet::load(path, use_pass).map_err(|e| Failure { code: "WALLET", error: e.to_string() })
}

fn save_wallet(w: &Wallet, path: &Path, pass: &Option<Zeroizing<String>>) -> Result<(), Failure> {
    let encrypted = Wallet::is_encrypted_file(path)
        .map_err(|e| Failure { code: "WALLET", error: e.to_string() })?;
    let use_pass = if encrypted { pass.as_ref().map(|p| p.as_str()) } else { None };
    w.save_with_passphrase(path, use_pass)
        .map_err(|e| Failure { code: "WALLET", error: format!("could not save wallet: {e}") })
}

fn lock_wallet(path: &Path) -> Result<WalletFileLock, Failure> {
    let start = Instant::now();
    loop {
        match WalletFileLock::acquire(path) {
            Ok(lock) => return Ok(lock),
            Err(WalletError::WalletLocked(_)) if start.elapsed() < LOCK_WAIT => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(WalletError::WalletLocked(m)) => return fail("WALLET_LOCKED", m),
            Err(e) => return fail("WALLET", e.to_string()),
        }
    }
}

struct Node {
    rpc: String,
    cookie: String,
}

impl Node {
    fn connect(c: &Common) -> Result<Self, Failure> {
        let cookie = read_rpc_cookie_file(&c.cookie_file)
            .map_err(|e| Failure { code: "RPC", error: e })?;
        Ok(Self { rpc: c.rpc.clone(), cookie })
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, Failure> {
        call_rpc_with_timeout(&self.rpc, method, params, Some(&self.cookie), Some(RPC_TIMEOUT))
            .map_err(|e| Failure { code: "RPC", error: format!("{method}: {e}") })
    }

    fn info(&self) -> Result<ChainInfo, Failure> {
        serde_json::from_value(self.call("info", json!({}))?)
            .map_err(|e| Failure { code: "RPC", error: format!("info: {e}") })
    }

    /// The node must be on the network the caller expects; a wallet pointed at
    /// the wrong chain would sign against the wrong coins.
    fn require_network(&self, expected: Network) -> Result<ChainInfo, Failure> {
        let info = self.info()?;
        let want = format!("{expected:?}").to_lowercase();
        if info.network.to_lowercase() != want {
            return fail("RPC", format!("node is on {:?}, expected {want:?}", info.network));
        }
        Ok(info)
    }

    fn utxos(&self, hashes: &[String]) -> Result<Vec<SpendableUtxo>, Failure> {
        let mut out = Vec::new();
        let mut seen: HashSet<OutPoint> = HashSet::new();
        for chunk in hashes.chunks(MAX_ADDR_HASH_FILTER) {
            let val = self.call("utxos", json!({ "addr_hashes": chunk }))?;
            let list: Vec<SpendableUtxo> = serde_json::from_value(val)
                .map_err(|e| Failure { code: "RPC", error: format!("utxos: {e}") })?;
            for item in list {
                if seen.insert(item.outpoint) {
                    out.push(item);
                }
            }
        }
        Ok(out)
    }

    /// Whether an address was ever used on chain or in the mempool. Any doubt
    /// counts as "used": a fresh address is cheap, a reused one is not private.
    fn is_addr_used(&self, hash: &Hash32) -> bool {
        match self.call("seen_addresses", json!({ "addr_hashes": [hex::encode(hash)] })) {
            Ok(val) => serde_json::from_value::<Vec<String>>(val)
                .map(|list| !list.is_empty())
                .unwrap_or(true),
            Err(_) => true,
        }
    }
}

fn utxo_key(u: &Utxo, op: &OutPoint) -> String {
    format!("{}:{}", hex::encode(u.txid), op.out_index)
}

// ---------------------------------------------------------------- commands

fn cmd_address(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = common(flags)?;
    let pass = passphrase();
    let node = Node::connect(&c)?;
    node.require_network(c.network)?;
    let _lock = lock_wallet(&c.wallet)?;
    let mut w = load_wallet(&c.wallet, &pass)?;
    if !w.is_hd() {
        return fail("WALLET", "the hot wallet must be an HD (24-word) wallet");
    }
    let rec = w
        .try_next_unused_receive_address(|h| node.is_addr_used(h))
        .map_err(|e| Failure { code: "WALLET", error: e.to_string() })?;
    let hash = rec.addr_hash().map_err(|e| Failure { code: "WALLET", error: e.to_string() })?;
    let index = rec.index;
    let addr_hash_hex = rec.addr_hash_hex.clone();
    drop(rec);
    // The address is only handed out once the wallet that can spend from it is on disk.
    save_wallet(&w, &c.wallet, &pass)?;
    Ok(json!({
        "ok": true,
        "index": index,
        "addr_hash": addr_hash_hex,
        "address": format_address_bech32m(c.network, ADDR_VERSION_SQISIGN_L1, &hash),
    }))
}

fn cmd_addresses(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let wallet = PathBuf::from(required(flags, "wallet")?);
    let network = parse_network(required(flags, "network")?)?;
    let pass = passphrase();
    let w = load_wallet(&wallet, &pass)?;
    let mut keys = Vec::with_capacity(w.keys.len());
    for k in &w.keys {
        let hash = k.addr_hash().map_err(|e| Failure { code: "WALLET", error: e.to_string() })?;
        keys.push(json!({
            "index": k.index,
            "change": k.is_change(),
            "addr_hash": k.addr_hash_hex,
            "address": format_address_bech32m(network, ADDR_VERSION_SQISIGN_L1, &hash),
        }));
    }
    Ok(json!({ "ok": true, "hd": w.is_hd(), "keys": keys }))
}

fn cmd_parse(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let network = parse_network(required(flags, "network")?)?;
    let address = required(flags, "address")?;
    let (version, hash, legacy) = parse_address_for_network(address, network)
        .map_err(|e| Failure { code: "BAD_ADDRESS", error: e })?;
    Ok(json!({
        "ok": true,
        "version": version,
        "addr_hash": hex::encode(hash),
        "address": format_address_bech32m(network, version, &hash),
        "legacy": legacy,
    }))
}

#[derive(Deserialize)]
struct PrepareRequest {
    /// Caller's unique reference for this withdrawal (its ledger row id).
    reference: String,
    to: String,
    amount: u64,
    #[serde(default)]
    fee_rate: Option<u64>,
    /// When present, only these coins (`<txid hex>:<out index>`) may be spent.
    /// The caller lists every wallet coin that is NOT a deposit still waiting
    /// to be credited, so a withdrawal can never consume an uncredited deposit.
    #[serde(default)]
    allowed: Option<Vec<String>>,
    /// What the caller collected from the player to cover the miner fee. When
    /// the leftover of the chosen coins is too small to exist as change, the
    /// network keeps it as extra fee. While the total fee stays within this
    /// figure that is fine; above it, another coin is added so the leftover
    /// becomes real change instead of being lost.
    #[serde(default)]
    max_fee: Option<u64>,
    /// The most this transaction may cost in miner fee, whatever the reason
    /// (many small coins, or a leftover that could not be turned into change).
    /// Above it nothing is signed (FEE_TOO_HIGH / DUST_CHANGE) and the caller
    /// may try again later. Defaults to `max_fee`.
    #[serde(default)]
    fee_ceiling: Option<u64>,
}

fn history_reply(w: &Wallet, txid_hex: &str, req: &PrepareRequest, to_label: &str) -> Result<Value, Failure> {
    let Some(entry) = w.tx_history.iter().find(|e| e.txid_hex == txid_hex) else {
        return fail("REF_MISMATCH", format!("reference {} points at unknown transaction {txid_hex}", req.reference));
    };
    if entry.amount != req.amount || entry.recipient_address != to_label {
        return fail(
            "REF_MISMATCH",
            format!("reference {} was already used for a different payment", req.reference),
        );
    }
    let status = w.tx_statuses.get(txid_hex).cloned();
    Ok(json!({
        "ok": true,
        "reused": true,
        "txid": txid_hex,
        // Absent once the wallet has seen the transaction confirm (or drop).
        "tx_hex": w.pending_tx_raw.get(txid_hex),
        "fee": entry.fee,
        "send_amount": entry.amount,
        "wallet_status": status.unwrap_or_else(|| if entry.confirmed { "confirmed".into() } else { "pending".into() }),
        "inputs": w
            .get_label(&format!("{INPUTS_LABEL_PREFIX}{}", req.reference))
            .unwrap_or("")
            .split(',')
            .filter(|k| !k.is_empty())
            .map(|k| json!({ "key": k }))
            .collect::<Vec<_>>(),
    }))
}

fn classify_build_error(e: &WalletError) -> &'static str {
    let m = e.to_string().to_lowercase();
    if m.contains("below dust") {
        "BELOW_DUST"
    } else if m.contains("unsupported recipient") {
        "BAD_ADDRESS"
    } else if m.contains("insufficient") || m.contains("no spendable") || m.contains("not enough") {
        "INSUFFICIENT_FUNDS"
    } else {
        // Anything else leaves the wallet untouched and is safe to try again.
        "BUILD_FAILED"
    }
}

fn cmd_prepare(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = common(flags)?;
    let mut raw = String::new();
    std::io::stdin()
        .read_to_string(&mut raw)
        .map_err(|e| Failure { code: "BAD_REQUEST", error: format!("could not read request: {e}") })?;
    let req: PrepareRequest = serde_json::from_str(&raw)
        .map_err(|e| Failure { code: "BAD_REQUEST", error: format!("invalid request JSON: {e}") })?;
    if req.reference.is_empty() || req.reference.len() > 64
        || !req.reference.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return fail("BAD_REQUEST", "reference must be 1-64 letters, digits, '-' or '_'");
    }
    if req.amount < DUST_FLOOR {
        return fail("BELOW_DUST", format!("amount {} is below the dust floor {DUST_FLOOR}", req.amount));
    }
    let fee_rate = req.fee_rate.unwrap_or(MIN_RELAY_FEE_PER_BYTE).max(MIN_RELAY_FEE_PER_BYTE);
    let (to_version, to_hash, _legacy) = parse_address_for_network(&req.to, c.network)
        .map_err(|e| Failure { code: "BAD_ADDRESS", error: e })?;
    let to_label = format_address(to_version, &to_hash);

    let pass = passphrase();
    let _lock = lock_wallet(&c.wallet)?;
    let mut w = load_wallet(&c.wallet, &pass)?;
    let ref_key = format!("{REF_LABEL_PREFIX}{}", req.reference);

    // Same reference again: hand back the transaction already signed for it.
    // No node access is needed, and nothing new is ever signed.
    if let Some(txid_hex) = w.get_label(&ref_key).map(str::to_string) {
        return history_reply(&w, &txid_hex, &req, &to_label);
    }

    if w.keys.iter().any(|k| k.addr_hash_hex == hex::encode(to_hash)) {
        return fail("BAD_ADDRESS", "recipient is one of this wallet's own addresses");
    }

    let node = Node::connect(&c)?;
    node.require_network(c.network)?;
    let hashes: Vec<String> = w.keys.iter().map(|k| k.addr_hash_hex.clone()).collect();
    let list = node.utxos(&hashes)?;
    let live: HashMap<OutPoint, Utxo> = list.iter().map(|u| (u.outpoint, u.utxo.clone())).collect();
    // Same bookkeeping the official CLI performs before every send: release
    // locks of transactions that confirmed, keep locks of those still pending.
    w.reconcile_with_utxos(&live);

    let allowed: Option<HashSet<&str>> =
        req.allowed.as_ref().map(|list| list.iter().map(String::as_str).collect());
    let candidates: Vec<(OutPoint, Utxo)> = list
        .into_iter()
        .filter(|u| u.mature)
        .filter(|u| match &allowed {
            Some(set) => set.contains(utxo_key(&u.utxo, &u.outpoint).as_str()),
            None => true,
        })
        .map(|u| (u.outpoint, u.utxo))
        .collect();

    let (mut picked, selection) = w
        .select_coins_for_fee_rate(&candidates, to_version, to_hash, Some(req.amount), fee_rate, None)
        .map_err(|e| Failure { code: classify_build_error(&e), error: e.to_string() })?;
    let soft = req.max_fee;
    let hard = req.fee_ceiling.or(req.max_fee);
    // A signature can come out a byte or two longer than the estimate, so a
    // plan with real change must clear the limit with a little room. (When the
    // leftover is absorbed, the fee is exact: inputs minus the payment.)
    let room = |p: &scruple::wallet::TxBuildPreview, inputs: usize| -> u64 {
        if p.change_absorbed_as_fee > 0 { p.fee } else { p.fee.saturating_add(4 * inputs as u64) }
    };
    let mut planned = selection;
    if planned.change_absorbed_as_fee > 0 && soft.map_or(true, |m| planned.fee > m) {
        let chosen: HashSet<OutPoint> = picked.iter().map(|(op, _)| *op).collect();
        let mut spare: Vec<&(OutPoint, Utxo)> = candidates
            .iter()
            .filter(|(op, u)| {
                !chosen.contains(op)
                    && !w.pending_spent.contains(op)
                    && !w.is_frozen(op)
                    && u.output.addr_version == ADDR_VERSION_SQISIGN_L1
            })
            .collect();
        spare.sort_by(|a, b| b.1.output.amount.cmp(&a.1.output.amount).then_with(|| a.0.cmp(&b.0)));
        let mut fixed = false;
        for extra in spare {
            let mut trial = picked.clone();
            trial.push(extra.clone());
            if let Ok(p) = w.preview_coin_control_tx(&trial, to_version, to_hash, Some(req.amount), fee_rate, None) {
                if p.change_absorbed_as_fee == 0 && hard.map_or(true, |h| room(&p, trial.len()) <= h) {
                    picked = trial;
                    planned = p;
                    fixed = true;
                    break;
                }
            }
        }
        // With no fee limits given at all, a lost leftover is never accepted.
        if !fixed && hard.is_none() {
            return fail("DUST_CHANGE", format!(
                "paying {} would leave {} grains too small to keep as change and no other coin can absorb it",
                req.amount, planned.change_absorbed_as_fee));
        }
    }
    if let Some(limit) = hard {
        if room(&planned, picked.len()) > limit {
            return if planned.change_absorbed_as_fee > 0 {
                fail("DUST_CHANGE", format!(
                    "paying {} would leave {} grains too small to keep as change (fee {} against a limit of {limit}) and no other coin can absorb it",
                    req.amount, planned.change_absorbed_as_fee, planned.fee))
            } else {
                fail("FEE_TOO_HIGH", format!(
                    "the network fee would be {} grains, above the limit of {limit}", planned.fee))
            };
        }
    }
    let (tx, preview) = w
        .build_and_sign_tx_coin_control(
            &picked,
            to_version,
            to_hash,
            Some(req.amount),
            fee_rate,
            None,
            |candidate: &Hash32| node.is_addr_used(candidate),
        )
        .map_err(|e| Failure { code: classify_build_error(&e), error: e.to_string() })?;
    if preview.send_amount != req.amount {
        return fail("BUILD_FAILED", format!(
            "built transaction pays {} instead of the requested {}", preview.send_amount, req.amount));
    }
    // The signed transaction must cost what was planned. Nothing is saved yet,
    // so refusing here leaves the wallet file exactly as it was.
    if let Some(limit) = hard {
        if preview.fee > limit {
            return fail("BUILD_FAILED", format!(
                "built transaction costs {} grains in fee, above the limit of {limit}", preview.fee));
        }
    }

    let txid_hex = hex::encode(tx.txid());
    let tx_hex = hex::encode(tx.to_bytes());
    // Lock the inputs and bind the reference to this exact transaction on disk
    // before the caller ever sees it. If this save fails nothing was handed out.
    let by_op: HashMap<OutPoint, &Utxo> = picked.iter().map(|(op, u)| (*op, u)).collect();
    let mut input_keys: Vec<String> = Vec::with_capacity(tx.inputs.len());
    for op in &tx.inputs {
        let Some(u) = by_op.get(op) else {
            return fail("BUILD_FAILED", "built transaction spends a coin that was not selected");
        };
        input_keys.push(utxo_key(u, op));
    }
    w.record_pending_tx_with_label(&tx, to_label, preview.send_amount, preview.fee);
    w.set_label(ref_key, txid_hex.clone());
    w.set_label(format!("{INPUTS_LABEL_PREFIX}{}", req.reference), input_keys.join(","));
    save_wallet(&w, &c.wallet, &pass)?;

    let inputs: Vec<Value> = tx
        .inputs
        .iter()
        .map(|op| {
            let u = by_op.get(op);
            json!({
                "key": u.map(|u| utxo_key(u, op)),
                "amount": u.map(|u| u.output.amount),
                "height": op.height, "tx_index": op.tx_index, "out_index": op.out_index,
            })
        })
        .collect();
    Ok(json!({
        "ok": true,
        "reused": false,
        "txid": txid_hex,
        "tx_hex": tx_hex,
        "fee": preview.fee,
        "bytes": preview.exact_bytes,
        "send_amount": preview.send_amount,
        "change_amount": preview.change_amount,
        "change_absorbed_as_fee": preview.change_absorbed_as_fee,
        "wallet_status": "pending",
        "inputs": inputs,
    }))
}

fn cmd_balance(flags: &HashMap<String, String>) -> Result<Value, Failure> {
    let c = common(flags)?;
    let pass = passphrase();
    let w = load_wallet(&c.wallet, &pass)?;
    let node = Node::connect(&c)?;
    let info = node.require_network(c.network)?;
    let hashes: Vec<String> = w.keys.iter().map(|k| k.addr_hash_hex.clone()).collect();
    let list = node.utxos(&hashes)?;
    let (mut total, mut spendable, mut immature, mut locked) = (0u64, 0u64, 0u64, 0u64);
    for item in &list {
        let amount = item.utxo.output.amount;
        total = total.saturating_add(amount);
        if w.pending_spent.contains(&item.outpoint) {
            locked = locked.saturating_add(amount);
        } else if item.mature {
            spendable = spendable.saturating_add(amount);
        } else {
            immature = immature.saturating_add(amount);
        }
    }
    Ok(json!({
        "ok": true,
        "height": info.height,
        "total": total,
        "spendable": spendable,
        "immature": immature,
        "locked_in_pending": locked,
        "utxo_count": list.len(),
        "addresses": w.keys.len(),
    }))
}

fn run() -> Result<Value, Failure> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(command) = args.first() else {
        return fail("BAD_REQUEST", "usage: scruple-teller <address|addresses|parse|prepare|balance|version> [--flags]");
    };
    let flags = parse_flags(&args[1..])?;
    match command.as_str() {
        "address" => cmd_address(&flags),
        "addresses" => cmd_addresses(&flags),
        "parse" => cmd_parse(&flags),
        "prepare" => cmd_prepare(&flags),
        "balance" => cmd_balance(&flags),
        "version" => Ok(json!({
            "ok": true,
            "teller": env!("CARGO_PKG_VERSION"),
            "dust_floor": DUST_FLOOR,
            "min_fee_rate": MIN_RELAY_FEE_PER_BYTE,
        })),
        other => fail("BAD_REQUEST", format!("unknown command {other:?}")),
    }
}

fn main() {
    match run() {
        Ok(value) => println!("{value}"),
        Err(f) => {
            println!("{}", json!({ "ok": false, "code": f.code, "error": f.error }));
            std::process::exit(1);
        }
    }
}
