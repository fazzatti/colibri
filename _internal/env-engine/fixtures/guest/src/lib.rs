#![no_std]
use soroban_sdk::{
    auth::Context, contract, contracterror, contractimpl, panic_with_error, symbol_short, Address,
    BytesN, Env, Vec,
};
#[contract]
pub struct Fixture;
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Fault {
    Deliberate = 1,
    NotAdmin = 2,
    BadProof = 3,
}
#[contractimpl]
impl Fixture {
    pub fn put(env: Env, value: u32) -> u32 {
        env.storage().persistent().set(&symbol_short!("n"), &value);
        env.events().publish((symbol_short!("put"),), value);
        value
    }
    pub fn write_fail(env: Env, value: u32) {
        Self::put(env.clone(), value);
        panic_with_error!(&env, Fault::Deliberate)
    }
    pub fn get(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&symbol_short!("n"))
            .unwrap_or(0)
    }
    pub fn auth_put(env: Env, owner: Address, value: u32) -> u32 {
        owner.require_auth();
        Self::put(env, value)
    }
    pub fn init_admin(env: Env, owner: Address) {
        if env.storage().instance().has(&symbol_short!("admin")) {
            panic_with_error!(&env, Fault::NotAdmin)
        }
        env.storage()
            .instance()
            .set(&symbol_short!("admin"), &owner);
    }
    pub fn admin_put(env: Env, owner: Address, value: u32) -> u32 {
        owner.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("admin"))
            .unwrap();
        if admin != owner {
            panic_with_error!(&env, Fault::NotAdmin)
        }
        Self::put(env, value)
    }
    pub fn seq(env: Env) -> u32 {
        env.ledger().sequence()
    }
    pub fn time(env: Env) -> u64 {
        env.ledger().timestamp()
    }
    pub fn random(env: Env) -> u64 {
        env.prng().gen()
    }
    pub fn temp_put(env: Env, value: u32) {
        env.storage()
            .temporary()
            .set(&symbol_short!("temp"), &value);
    }
    pub fn temp_get(env: Env) -> u32 {
        env.storage()
            .temporary()
            .get(&symbol_short!("temp"))
            .unwrap_or(0)
    }
    pub fn __check_auth(
        _env: Env,
        _payload: BytesN<32>,
        proof: u32,
        _contexts: Vec<Context>,
    ) -> Result<(), Fault> {
        if proof == 42 {
            Ok(())
        } else {
            Err(Fault::BadProof)
        }
    }
}
