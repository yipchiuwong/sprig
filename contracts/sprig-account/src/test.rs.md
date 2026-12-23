extern crate std;

use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    auth::{Context, ContractContext},
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

use crate::{Error, Key, KeySignature, SprigAccount, SprigAccountClient, Terms};

const NOW: u64 = 1_800_000_000;
const DAY: u64 = 86_400;

struct Setup {
    env: Env,
    account: SprigAccountClient<'static>,
    token: Address,
    shop: Address,
}

/// A deterministic agent key, identified by a number.
struct Agent(SigningKey);

impl Agent {
    fn new(seed: u8) -> Self {
        Agent(SigningKey::from_bytes(&[seed; 32]))
    }

    fn key(&self, env: &Env) -> Key {
        BytesN::from_array(env, &self.0.verifying_key().to_bytes())
    }

    fn sign(&self, env: &Env, payload: &BytesN<32>) -> KeySignature {
        KeySignature {
            public_key: self.key(env),
            signature: BytesN::from_array(env, &self.0.sign(&payload.to_array()).to_bytes()),
        }
    }
}

impl Setup {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        let owner = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(owner.clone())
            .address();
        let id = env.register(SprigAccount, (owner, token.clone()));
        StellarAssetClient::new(&env, &token).mint(&id, &10_000);
        Setup {
            account: SprigAccountClient::new(&env, &id),
            shop: Address::generate(&env),
            token,
            env,
        }
    }

    fn terms(&self, limit: i128) -> Terms {
        Terms {
            limit,
            max_payment: limit,
            period: 0,
            expires_at: NOW + 10 * DAY,
            payees: Vec::new(&self.env),
        }
    }

    /// Runs `__check_auth` the way the host does, signed by `agent`.
    fn authorize(&self, agent: &Agent, contexts: Vec<Context>) -> Result<(), Error> {
        let payload = BytesN::from_array(&self.env, &[7; 32]);
        let signatures = vec![&self.env, agent.sign(&self.env, &payload)];
        self.check(&payload, signatures, contexts)
    }

    fn check(
        &self,
        payload: &BytesN<32>,
        signatures: Vec<KeySignature>,
        contexts: Vec<Context>,
    ) -> Result<(), Error> {
        self.env
            .try_invoke_contract_check_auth::<Error>(
                &self.account.address,
                payload,
                signatures.into_val(&self.env),
                &contexts,
            )
            .map_err(|e| e.expect("contract error"))
    }

    fn call(&self, contract: &Address, name: &str, args: Vec<Val>) -> Context {
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&self.env, name),
            args,
        })
    }

    fn transfer(&self, to: &Address, amount: i128) -> Context {
        let args = (self.account.address.clone(), to.clone(), amount).into_val(&self.env);
        self.call(&self.token, "transfer", args)
    }

    fn pay(&self, agent: &Agent, amount: i128) -> Result<(), Error> {
        self.authorize(agent, vec![&self.env, self.transfer(&self.shop, amount)])
    }

    fn grant(&self, agent: &Agent, terms: &Terms) {
        self.account.grant(&agent.key(&self.env), terms);
    }

    fn delegate(&self, parent: &Agent, child: &Agent, terms: &Terms) {
        self.account
            .delegate(&parent.key(&self.env), &child.key(&self.env), terms);
    }

    fn spent(&self, agent: &Agent) -> i128 {
        self.account.budget(&agent.key(&self.env)).spent
    }

    fn available(&self, agent: &Agent) -> i128 {
        self.account.available(&agent.key(&self.env))
    }
}

#[test]
fn payment_is_charged_to_every_ancestor() {
    let s = Setup::new();
    let (a, b, c) = (Agent::new(1), Agent::new(2), Agent::new(3));
    s.grant(&a, &s.terms(100));
    s.delegate(&a, &b, &s.terms(50));
    s.delegate(&b, &c, &s.terms(20));

    s.pay(&c, 15).unwrap();
    s.pay(&b, 5).unwrap();

    assert_eq!((s.spent(&a), s.spent(&b), s.spent(&c)), (20, 20, 15));
    assert_eq!(
        (s.available(&a), s.available(&b), s.available(&c)),
        (80, 30, 5)
    );
}

#[test]
fn child_with_generous_terms_is_still_bound_by_parent() {
    let s = Setup::new();
    let (a, b) = (Agent::new(1), Agent::new(2));
    s.grant(
        &a,
        &Terms {
            max_payment: 40,
            ..s.terms(100)
        },
    );
    s.delegate(&a, &b, &s.terms(1_000_000));

    assert_eq!(s.available(&b), 100);
    assert_eq!(s.pay(&b, 41), Err(Error::PaymentTooLarge));
    s.pay(&b, 40).unwrap();
    s.pay(&b, 40).unwrap();
    assert_eq!(s.pay(&b, 21), Err(Error::OverBudget));
    s.pay(&b, 20).unwrap();
}

#[test]
fn siblings_share_the_parent_budget() {
    let s = Setup::new();
    let (a, b, c) = (Agent::new(1), Agent::new(2), Agent::new(3));
    s.grant(&a, &s.terms(100));
    s.delegate(&a, &b, &s.terms(80));
    s.delegate(&a, &c, &s.terms(80));

    s.pay(&b, 80).unwrap();
    assert_eq!(s.available(&c), 20);
    assert_eq!(s.pay(&c, 21), Err(Error::OverBudget));
}

#[test]
fn rejected_payment_leaves_no_trace() {
    let s = Setup::new();
    let (a, b) = (Agent::new(1), Agent::new(2));
    s.grant(
        &a,
        &Terms {
            max_payment: 50,
            ..s.terms(10)
        },
    );
    s.delegate(&a, &b, &s.terms(50));

    // Passes the child's own check, fails at the parent.
    assert_eq!(s.pay(&b, 11), Err(Error::OverBudget));
    assert_eq!((s.spent(&a), s.spent(&b)), (0, 0));
}

#[test]
fn several_transfers_in_one_authorization_add_up() {
    let s = Setup::new();
    let a = Agent::new(1);
    s.grant(&a, &s.terms(100));
    let twice = vec![&s.env, s.transfer(&s.shop, 60), s.transfer(&s.shop, 60)];
    assert_eq!(s.authorize(&a, twice), Err(Error::OverBudget));
}

#[test]
fn revoking_a_key_disables_its_subtree_only() {
    let s = Setup::new();
    let (a, b, c, d) = (Agent::new(1), Agent::new(2), Agent::new(3), Agent::new(4));
    s.grant(&a, &s.terms(100));
    s.delegate(&a, &b, &s.terms(50));
    s.delegate(&b, &c, &s.terms(50));
    s.delegate(&a, &d, &s.terms(50));

    s.account.revoke(&b.key(&s.env));

    assert_eq!(s.pay(&b, 1), Err(Error::Revoked));
    assert_eq!(s.pay(&c, 1), Err(Error::Revoked));
    assert_eq!(s.available(&c), 0);
    s.pay(&d, 1).unwrap();
    s.pay(&a, 1).unwrap();
}

#[test]
fn ancestor_can_prune_descendants_but_nothing_else() {
    let s = Setup::new();
    let (a, b, c, other) = (Agent::new(1), Agent::new(2), Agent::new(3), Agent::new(4));
    s.grant(&a, &s.terms(100));
    s.grant(&other, &s.terms(100));
    s.delegate(&a, &b, &s.terms(50));
    s.delegate(&b, &c, &s.terms(50));
    let key = |agent: &Agent| agent.key(&s.env);

    let prune = |by: &Agent, target: &Agent| s.account.try_prune(&key(by), &key(target));
    assert_eq!(prune(&other, &b), Err(Ok(Error::NotDescendant)));
    assert_eq!(prune(&c, &b), Err(Ok(Error::NotDescendant)));
    assert_eq!(prune(&a, &a), Err(Ok(Error::NotDescendant)));

    s.account.prune(&key(&a), &key(&c));
    assert_eq!(s.pay(&c, 1), Err(Error::Revoked));
    s.pay(&b, 1).unwrap();
}

#[test]
fn budget_resets_each_period_on_a_fixed_grid() {
    let s = Setup::new();
    let a = Agent::new(1);
    s.grant(
        &a,
        &Terms {
            period: DAY,
            ..s.terms(100)
        },
    );

    s.pay(&a, 100).unwrap();
    s.env.ledger().set_timestamp(NOW + DAY - 1);
    assert_eq!(s.pay(&a, 1), Err(Error::OverBudget));

    // 2.5 days in: the window started at day 2, not at the time of payment.
    s.env.ledger().set_timestamp(NOW + 2 * DAY + DAY / 2);
    assert_eq!(s.available(&a), 100);
    s.pay(&a, 100).unwrap();
    s.env.ledger().set_timestamp(NOW + 3 * DAY);
    s.pay(&a, 100).unwrap();
}

#[test]
fn expiry_of_a_parent_stops_the_child() {
    let s = Setup::new();
    let (a, b) = (Agent::new(1), Agent::new(2));
    s.grant(
        &a,
        &Terms {
            expires_at: NOW + 60,
            ..s.terms(100)
        },
    );
    s.delegate(&a, &b, &s.terms(50));

    s.env.ledger().set_timestamp(NOW + 59);
    s.pay(&b, 1).unwrap();
    s.env.ledger().set_timestamp(NOW + 60);
    assert_eq!(s.pay(&b, 1), Err(Error::Expired));
}

#[test]
fn payee_lists_of_all_levels_apply() {
    let s = Setup::new();
    let (a, b) = (Agent::new(1), Agent::new(2));
    let elsewhere = Address::generate(&s.env);
    s.grant(
        &a,
        &Terms {
            payees: vec![&s.env, s.shop.clone()],
            ..s.terms(100)
        },
    );
    s.delegate(
        &a,
        &b,
        &Terms {
            payees: vec![&s.env, elsewhere.clone()],
            ..s.terms(50)
        },
    );

    // The child's list cannot widen the parent's, so nothing satisfies both.
    let to_elsewhere = vec![&s.env, s.transfer(&elsewhere, 1)];
    assert_eq!(s.authorize(&b, to_elsewhere), Err(Error::PayeeNotAllowed));
    assert_eq!(s.pay(&b, 1), Err(Error::PayeeNotAllowed));
    s.pay(&a, 1).unwrap();
}

#[test]
fn keys_can_only_transfer_and_manage_their_own_subtree() {
    let s = Setup::new();
    let (a, b) = (Agent::new(1), Agent::new(2));
    s.grant(&a, &s.terms(100));
    s.grant(&b, &s.terms(100));
    let env = &s.env;
    let this = &s.account.address;
    let try_one = |context| s.authorize(&a, vec![env, context]);
    let denied = Err(Error::ActionNotAllowed);

    // `approve` would bypass the budget; `burn` would destroy funds.
    let args = (this.clone(), s.shop.clone(), 1i128, 100u32).into_val(env);
    assert_eq!(try_one(s.call(&s.token, "approve", args)), denied);
    let args = (this.clone(), 1i128).into_val(env);
    assert_eq!(try_one(s.call(&s.token, "burn", args)), denied);
    // Another token, or any other contract.
    let args = (this.clone(), s.shop.clone(), 1i128).into_val(env);
    assert_eq!(try_one(s.call(&s.shop, "transfer", args)), denied);
    // Acting as a different key.
    let delegate = |parent: &Agent| {
        let child = Agent::new(9).key(env);
        s.call(
            this,
            "delegate",
            (parent.key(env), child, s.terms(1)).into_val(env),
        )
    };
    assert_eq!(try_one(delegate(&b)), denied);
    try_one(delegate(&a)).unwrap();
    // A revoked key can no longer hand out budgets.
    s.account.revoke(&a.key(env));
    assert_eq!(try_one(delegate(&a)), Err(Error::Revoked));
}

#[test]
fn zero_and_negative_amounts_are_rejected() {
    let s = Setup::new();
    let a = Agent::new(1);
    s.grant(&a, &s.terms(100));
    assert_eq!(s.pay(&a, 0), Err(Error::InvalidAmount));
    assert_eq!(s.pay(&a, -5), Err(Error::InvalidAmount));
}

#[test]
fn signatures_are_required_and_verified() {
    let s = Setup::new();
    let (a, stranger) = (Agent::new(1), Agent::new(2));
    s.grant(&a, &s.terms(100));
    let env = &s.env;
    let payload = BytesN::from_array(env, &[7; 32]);
    let contexts = vec![env, s.transfer(&s.shop, 1)];

    assert_eq!(s.pay(&stranger, 1), Err(Error::UnknownKey));
    assert_eq!(
        s.check(&payload, vec![env], contexts.clone()),
        Err(Error::OneSignatureRequired)
    );
    // Signature over a different payload: the host traps, so there is no contract error.
    let wrong = a.sign(env, &BytesN::from_array(env, &[8; 32]));
    let result = env.try_invoke_contract_check_auth::<Error>(
        &s.account.address,
        &payload,
        vec![env, wrong].into_val(env),
        &contexts,
    );
    assert!(matches!(result, Err(Err(_))));
    assert_eq!(s.spent(&a), 0);
}

#[test]
fn creation_rules() {
    let s = Setup::new();
    let agents: std::vec::Vec<Agent> = (1..=5).map(Agent::new).collect();
    let key = |i: usize| agents[i].key(&s.env);
    s.grant(&agents[0], &s.terms(100));

    let duplicate = s.account.try_grant(&key(0), &s.terms(1));
    assert_eq!(duplicate, Err(Ok(Error::KeyExists)));
    let orphan = s.account.try_delegate(&key(3), &key(4), &s.terms(1));
    assert_eq!(orphan, Err(Ok(Error::UnknownKey)));

    for i in 1..4 {
        s.delegate(&agents[i - 1], &agents[i], &s.terms(100));
    }
    let too_deep = s.account.try_delegate(&key(3), &key(4), &s.terms(1));
    assert_eq!(too_deep, Err(Ok(Error::TooDeep)));

    for terms in [
        s.terms(0),
        Terms {
            max_payment: 0,
            ..s.terms(1)
        },
        Terms {
            expires_at: NOW,
            ..s.terms(1)
        },
        Terms {
            payees: Vec::from_iter(&s.env, (0..11).map(|_| s.shop.clone())),
            ..s.terms(1)
        },
    ] {
        assert_eq!(
            s.account.try_grant(&key(4), &terms),
            Err(Ok(Error::InvalidTerms))
        );
    }
}

#[test]
fn owner_functions_require_the_owner() {
    let s = Setup::new();
    let owner = s.account.owner();
    let a = Agent::new(1);

    s.grant(&a, &s.terms(100));
    assert_eq!(s.env.auths()[0].0, owner);
    s.account.withdraw(&s.shop, &400);
    assert_eq!(s.env.auths()[0].0, owner);
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&s.shop), 400);
    s.account.revoke(&a.key(&s.env));
    assert_eq!(s.env.auths()[0].0, owner);

    s.env.set_auths(&[]);
    assert!(s
        .account
        .try_grant(&Agent::new(2).key(&s.env), &s.terms(1))
        .is_err());
    assert!(s.account.try_withdraw(&s.shop, &1).is_err());
    assert!(s.account.try_revoke(&a.key(&s.env)).is_err());
    let (parent, child) = (a.key(&s.env), Agent::new(3).key(&s.env));
    assert!(s
        .account
        .try_delegate(&parent, &child, &s.terms(1))
        .is_err());
    assert!(s.account.try_prune(&parent, &child).is_err());
}
