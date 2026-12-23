//! Sprig: a treasury account whose spending keys form a tree.
//!
//! The owner grants a budget to an agent key. That agent can carve a smaller
//! budget out of its own for a sub-agent key, without asking the owner, and so
//! on down to `MAX_DEPTH`. Funds never move when a budget is created: every key
//! spends directly from this account, and `__check_auth` charges the payment to
//! the signing key *and every ancestor above it*.
//!
//! Because all rules are re-checked at every level on every payment, a child can
//! never do more than its parent, whatever terms it was created with. Revoking a
//! key disables its whole subtree in a single write.
//!
//! `__check_auth` deliberately emits no events: x402 facilitators reject a
//! payment whose simulation contains any event other than the token transfer.
#![no_std]

use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, token, Address, BytesN, Env, MuxedAddress, Symbol, TryFromVal, Vec,
};

/// Longest allowed chain of keys, counting the one the owner granted.
pub const MAX_DEPTH: u32 = 4;
/// Longest allowed payee list on a single budget.
pub const MAX_PAYEES: u32 = 10;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 29 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

/// An ed25519 public key.
pub type Key = BytesN<32>;

/// What a key is allowed to do.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    /// Most the key and all its descendants may spend per period.
    pub limit: i128,
    /// Most a single payment may be.
    pub max_payment: i128,
    /// Budget window in seconds. 0 means the limit never resets.
    pub period: u64,
    /// Unix time in seconds from which the key stops working.
    pub expires_at: u64,
    /// Addresses the key may pay. Empty means this level adds no restriction.
    pub payees: Vec<Address>,
}

/// A key's budget and its position in the tree.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Budget {
    /// `None` when granted directly by the owner.
    pub parent: Option<Key>,
    /// 1 for a key granted by the owner, parent depth + 1 otherwise.
    pub depth: u32,
    pub terms: Terms,
    /// Spent in the window starting at `window_start`, descendants included.
    pub spent: i128,
    pub window_start: u64,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Token,
    Budget(Key),
}

/// Same shape as a classic Stellar account signature, so stock ed25519 signers
/// (including `@x402/stellar`) work unchanged. Exactly one is expected.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeySignature {
    pub public_key: Key,
    pub signature: BytesN<64>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The key has no budget on this account.
    UnknownKey = 1,
    /// The key already has a budget; keys are never reused.
    KeyExists = 2,
    /// Exactly one signature must be supplied.
    OneSignatureRequired = 3,
    /// The key, or a key above it, was revoked.
    Revoked = 4,
    /// The key, or a key above it, expired.
    Expired = 5,
    /// The payment exceeds the remaining budget of the key or a key above it.
    OverBudget = 6,
    /// The payment exceeds the per-payment cap of the key or a key above it.
    PaymentTooLarge = 7,
    /// The payee is not on the list of the key or a key above it.
    PayeeNotAllowed = 8,
    /// Keys may only transfer the treasury token and manage their own subtree.
    ActionNotAllowed = 9,
    /// The tree would become deeper than `MAX_DEPTH`.
    TooDeep = 10,
    /// The terms are malformed.
    InvalidTerms = 11,
    /// The target key is not below the caller in the tree.
    NotDescendant = 12,
    /// The payment amount must be positive.
    InvalidAmount = 13,
}

/// Emitted when a key receives a budget.
#[contractevent(topics = ["budget_created"])]
pub struct BudgetCreated {
    #[topic]
    pub key: Key,
    pub parent: Option<Key>,
    pub limit: i128,
}

/// Emitted when a key, and with it its subtree, is disabled.
#[contractevent(topics = ["budget_revoked"])]
pub struct BudgetRevoked {
    #[topic]
    pub key: Key,
}

#[contract]
pub struct SprigAccount;

#[contractimpl]
impl SprigAccount {
    /// `owner` controls the treasury; `token` is the only asset keys can spend.
    pub fn __constructor(env: Env, owner: Address, token: Address) {
        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::Token, &token);
    }

    /// Owner: give `key` a top-level budget.
    pub fn grant(env: Env, key: Key, terms: Terms) -> Result<(), Error> {
        owner(&env).require_auth();
        create_budget(&env, None, key, terms)
    }

    /// Agent: give `child` a budget underneath `parent`. Signed by `parent`.
    pub fn delegate(env: Env, parent: Key, child: Key, terms: Terms) -> Result<(), Error> {
        // Runs `__check_auth`, which requires the signer to be `parent`.
        env.current_contract_address().require_auth();
        create_budget(&env, Some(parent), child, terms)
    }

    /// Owner: disable `key` and everything below it.
    pub fn revoke(env: Env, key: Key) -> Result<(), Error> {
        owner(&env).require_auth();
        disable(&env, key)
    }

    /// Agent: disable `target`, which must be below `ancestor`. Signed by `ancestor`.
    pub fn prune(env: Env, ancestor: Key, target: Key) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        let mut cursor = load(&env, &target)?.parent;
        while let Some(key) = cursor {
            if key == ancestor {
                return disable(&env, target);
            }
            cursor = load(&env, &key)?.parent;
        }
        Err(Error::NotDescendant)
    }

    /// Owner: move treasury funds out.
    pub fn withdraw(env: Env, to: Address, amount: i128) {
        owner(&env).require_auth();
        token::Client::new(&env, &token(&env)).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
    }

    /// Anyone: extend the storage lifetime of the account and `key`'s ancestry.
    ///
    /// Payments do not do this themselves, because the occasional rent charge
    /// could push one past a facilitator's fee ceiling.
    pub fn keep_alive(env: Env, key: Key) -> Result<(), Error> {
        extend_ttl(&env, key)
    }

    pub fn owner(env: Env) -> Address {
        owner(&env)
    }

    pub fn token(env: Env) -> Address {
        token(&env)
    }

    pub fn budget(env: Env, key: Key) -> Result<Budget, Error> {
        load(&env, &key)
    }

    /// The most `key` could spend right now under the budgets on its path, or 0
    /// if it is disabled. Ignores the per-payment cap and the treasury balance.
    pub fn available(env: Env, key: Key) -> Result<i128, Error> {
        let now = env.ledger().timestamp();
        let mut lowest = i128::MAX;
        let mut cursor = Some(key);
        while let Some(key) = cursor {
            let budget = load(&env, &key)?;
            if check_live(&budget, now).is_err() {
                return Ok(0);
            }
            lowest = lowest.min(budget.terms.limit - current_window(&budget, now).1);
            cursor = budget.parent;
        }
        Ok(lowest)
    }
}

#[contractimpl(contracttrait)]
impl CustomAccountInterface for SprigAccount {
    type Signature = Vec<KeySignature>;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: Vec<KeySignature>,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        if signatures.len() != 1 {
            return Err(Error::OneSignatureRequired);
        }
        let KeySignature {
            public_key: signer,
            signature,
        } = signatures.get_unchecked(0);
        env.crypto()
            .ed25519_verify(&signer, &signature_payload.into(), &signature);

        let token = token(&env);
        let this = env.current_contract_address();
        for context in auth_contexts.iter() {
            // Contract deployments from this account are never allowed.
            let Context::Contract(call) = context else {
                return Err(Error::ActionNotAllowed);
            };
            if call.contract == token {
                authorize_payment(&env, &signer, &call)?;
            } else if call.contract == this {
                authorize_management(&env, &signer, &call)?;
            } else {
                return Err(Error::ActionNotAllowed);
            }
        }
        Ok(())
    }
}

/// Allows `transfer(from, to, amount)` and charges it to the signer's path.
fn authorize_payment(env: &Env, signer: &Key, call: &ContractContext) -> Result<(), Error> {
    if call.fn_name != symbol_short!("transfer") {
        return Err(Error::ActionNotAllowed);
    }
    let to: MuxedAddress = arg(env, call, 1)?;
    let amount: i128 = arg(env, call, 2)?;
    charge(env, signer, &to.address(), amount)
}

/// Allows a live key to act on its own behalf: argument 0 must be the signer.
fn authorize_management(env: &Env, signer: &Key, call: &ContractContext) -> Result<(), Error> {
    let allowed =
        call.fn_name == Symbol::new(env, "delegate") || call.fn_name == Symbol::new(env, "prune");
    if !allowed || arg::<Key>(env, call, 0)? != *signer {
        return Err(Error::ActionNotAllowed);
    }
    require_live_path(env, signer)
}

fn arg<T: TryFromVal<Env, soroban_sdk::Val>>(
    env: &Env,
    call: &ContractContext,
    index: u32,
) -> Result<T, Error> {
    let value = call.args.get(index).ok_or(Error::ActionNotAllowed)?;
    T::try_from_val(env, &value).map_err(|_| Error::ActionNotAllowed)
}

/// Checks a payment against every budget from `key` up to the root and records
/// it on each. An error rolls back the whole authorization.
fn charge(env: &Env, key: &Key, to: &Address, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    let now = env.ledger().timestamp();
    let mut cursor = Some(key.clone());
    while let Some(key) = cursor {
        let mut budget = load(env, &key)?;
        check_live(&budget, now)?;
        if amount > budget.terms.max_payment {
            return Err(Error::PaymentTooLarge);
        }
        if !budget.terms.payees.is_empty() && !budget.terms.payees.contains(to) {
            return Err(Error::PayeeNotAllowed);
        }
        let (window_start, spent) = current_window(&budget, now);
        if amount > budget.terms.limit - spent {
            return Err(Error::OverBudget);
        }
        budget.window_start = window_start;
        budget.spent = spent + amount;
        save(env, &key, &budget);
        cursor = budget.parent;
    }
    Ok(())
}

/// Start of the window containing `now`, and what was spent in it so far.
fn current_window(budget: &Budget, now: u64) -> (u64, i128) {
    let period = budget.terms.period;
    let elapsed = now.saturating_sub(budget.window_start);
    if period == 0 || elapsed < period {
        (budget.window_start, budget.spent)
    } else {
        (now - elapsed % period, 0)
    }
}

fn check_live(budget: &Budget, now: u64) -> Result<(), Error> {
    if budget.revoked {
        Err(Error::Revoked)
    } else if now >= budget.terms.expires_at {
        Err(Error::Expired)
    } else {
        Ok(())
    }
}

fn require_live_path(env: &Env, key: &Key) -> Result<(), Error> {
    let now = env.ledger().timestamp();
    let mut cursor = Some(key.clone());
    while let Some(key) = cursor {
        let budget = load(env, &key)?;
        check_live(&budget, now)?;
        cursor = budget.parent;
    }
    Ok(())
}

fn create_budget(env: &Env, parent: Option<Key>, key: Key, terms: Terms) -> Result<(), Error> {
    let now = env.ledger().timestamp();
    if terms.limit <= 0
        || terms.max_payment <= 0
        || terms.expires_at <= now
        || terms.payees.len() > MAX_PAYEES
    {
        return Err(Error::InvalidTerms);
    }
    if env
        .storage()
        .persistent()
        .has(&DataKey::Budget(key.clone()))
    {
        return Err(Error::KeyExists);
    }
    let depth = match &parent {
        Some(parent) => load(env, parent)?.depth + 1,
        None => 1,
    };
    if depth > MAX_DEPTH {
        return Err(Error::TooDeep);
    }
    let limit = terms.limit;
    let budget = Budget {
        parent: parent.clone(),
        depth,
        terms,
        spent: 0,
        window_start: now,
        revoked: false,
    };
    save(env, &key, &budget);
    extend_ttl(env, key.clone())?;
    BudgetCreated { key, parent, limit }.publish(env);
    Ok(())
}

fn disable(env: &Env, key: Key) -> Result<(), Error> {
    let mut budget = load(env, &key)?;
    budget.revoked = true;
    save(env, &key, &budget);
    BudgetRevoked { key }.publish(env);
    Ok(())
}

fn extend_ttl(env: &Env, key: Key) -> Result<(), Error> {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    let mut cursor = Some(key);
    while let Some(key) = cursor {
        cursor = load(env, &key)?.parent;
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Budget(key), TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    Ok(())
}

fn load(env: &Env, key: &Key) -> Result<Budget, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Budget(key.clone()))
        .ok_or(Error::UnknownKey)
}

fn save(env: &Env, key: &Key, budget: &Budget) {
    env.storage()
        .persistent()
        .set(&DataKey::Budget(key.clone()), budget);
}

fn owner(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Owner).unwrap()
}

fn token(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Token).unwrap()
}

#[cfg(test)]
mod test;
