#![no_std]
use soroban_sdk::{contract, contractimpl, symbol_short, vec, Env, IntoVal, Val, Vec};

#[contract]
pub struct ResourceState;

fn marker(env: &Env, value: u32) {
    env.storage()
        .persistent()
        .set(&symbol_short!("marker"), &value);
}

fn put(env: &Env, key: Val, value: Val, mode: u32) {
    match mode {
        0 => env.storage().persistent().set(&key, &value),
        1 => env.storage().temporary().set(&key, &value),
        2 => env.storage().instance().set(&key, &value),
        _ => panic!("invalid fixture storage mode"),
    }
}

#[contractimpl]
impl ResourceState {
    pub fn frames(env: Env, depth: u32) {
        marker(&env, depth);
        if depth != 0 {
            env.invoke_contract::<()>(
                &env.current_contract_address(),
                &symbol_short!("frames"),
                vec![&env, (depth - 1).into_val(&env)],
            );
        }
    }

    pub fn write(env: Env, key: Val, value: Val, mode: u32) {
        marker(&env, mode);
        put(&env, key, value, mode);
    }

    pub fn write_many(env: Env, keys: Vec<Val>, value: Val, mode: u32) {
        marker(&env, keys.len());
        for key in keys.iter() {
            put(&env, key, value, mode);
        }
    }

    pub fn read_many(env: Env, keys: Vec<Val>, mode: u32) -> u32 {
        marker(&env, keys.len());
        let mut found = 0;
        for key in keys.iter() {
            let value: Option<Val> = match mode {
                0 => env.storage().persistent().get(&key),
                1 => env.storage().temporary().get(&key),
                2 => env.storage().instance().get(&key),
                _ => panic!("invalid fixture storage mode"),
            };
            if value.is_some() {
                found += 1;
            }
        }
        found
    }

    pub fn erase(env: Env, key: Val, mode: u32) {
        marker(&env, mode);
        match mode {
            0 => env.storage().persistent().remove(&key),
            1 => env.storage().temporary().remove(&key),
            2 => env.storage().instance().remove(&key),
            _ => panic!("invalid fixture storage mode"),
        }
    }
}
