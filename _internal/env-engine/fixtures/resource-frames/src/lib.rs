#![no_std]
use soroban_sdk::{contract, contractimpl, symbol_short, vec, Address, Env, IntoVal};

#[contract]
pub struct ResourceFrames;

#[contractimpl]
impl ResourceFrames {
    pub fn __constructor(env: Env, next: Option<Address>) {
        env.storage().instance().set(&symbol_short!("next"), &next);
    }

    pub fn frames(env: Env, remaining: u32) {
        env.storage()
            .persistent()
            .set(&symbol_short!("marker"), &remaining);
        if remaining != 0 {
            let next: Option<Address> = env
                .storage()
                .instance()
                .get(&symbol_short!("next"))
                .unwrap();
            env.invoke_contract::<()>(
                &next.unwrap(),
                &symbol_short!("frames"),
                vec![&env, (remaining - 1).into_val(&env)],
            );
        }
    }
}
