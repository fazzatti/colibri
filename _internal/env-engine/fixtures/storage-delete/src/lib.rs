#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, panic_with_error, symbol_short, Bytes, Env,
};

#[contract]
pub struct StorageDelete;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Fault {
    Deliberate = 1,
}

#[contractimpl]
impl StorageDelete {
    pub fn put(env: Env, value: u32) {
        env.storage().persistent().set(&symbol_short!("n"), &value);
        env.events().publish((symbol_short!("put"),), value);
    }

    pub fn get(env: Env) -> Option<u32> {
        env.storage().persistent().get(&symbol_short!("n"))
    }

    pub fn remove(env: Env) -> bool {
        let present = env.storage().persistent().has(&symbol_short!("n"));
        env.storage().persistent().remove(&symbol_short!("n"));
        env.events().publish((symbol_short!("remove"),), present);
        present
    }

    pub fn write_remove_fail(env: Env, value: u32) {
        Self::put(env.clone(), value);
        Self::remove(env.clone());
        panic_with_error!(&env, Fault::Deliberate);
    }

    pub fn emit(env: Env, value: Bytes) {
        env.events().publish((symbol_short!("bytes"),), value);
    }
}
