#![no_std]
use soroban_sdk::{contract, contractimpl, symbol_short, Address, Env};
#[contract]
pub struct Lifecycle;
#[contractimpl]
impl Lifecycle {
    pub fn put(env: Env, value: u32, temporary: bool) {
        let key = symbol_short!("value");
        if temporary {
            env.storage().temporary().set(&key, &value);
        } else {
            env.storage().persistent().set(&key, &value);
        }
    }
    pub fn get(env: Env, temporary: bool) -> u32 {
        let key = symbol_short!("value");
        if temporary {
            env.storage().temporary().get(&key).unwrap_or(0)
        } else {
            env.storage().persistent().get(&key).unwrap_or(0)
        }
    }
    pub fn extend(env: Env, temporary: bool, threshold: u32, extend_to: u32) {
        let key = symbol_short!("value");
        if temporary {
            env.storage()
                .temporary()
                .extend_ttl(&key, threshold, extend_to);
        } else {
            env.storage()
                .persistent()
                .extend_ttl(&key, threshold, extend_to);
        }
    }
    pub fn instance_ttl(env: Env, threshold: u32, extend_to: u32) {
        env.storage().instance().extend_ttl(threshold, extend_to);
    }
    pub fn extend_fail(env: Env, temporary: bool, threshold: u32, extend_to: u32) {
        Self::extend(env, temporary, threshold, extend_to);
        panic!("rollback fixture")
    }
    pub fn remove(env: Env, temporary: bool) {
        let key = symbol_short!("value");
        if temporary {
            env.storage().temporary().remove(&key);
        } else {
            env.storage().persistent().remove(&key);
        }
    }
    pub fn auth_put(env: Env, owner: Address, value: u32) {
        owner.require_auth();
        Self::put(env, value, false);
    }
}
