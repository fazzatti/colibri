#![no_std]
use soroban_sdk::{contract, contractimpl, symbol_short, vec, Bytes, Env, IntoVal, Val};

#[contract]
pub struct ResourceStress;

fn marker(env: &Env, value: u32) {
    env.storage()
        .persistent()
        .set(&symbol_short!("marker"), &value);
}

fn payload(env: &Env, length: u32) -> Bytes {
    // Bounded fixture input, independent of the configured host entry/event
    // limits. No guest heap or new allocator dependency is needed.
    let buffer = [7u8; 131_072];
    Bytes::from_slice(env, &buffer[..length as usize])
}

#[contractimpl]
impl ResourceStress {
    pub fn burn(env: Env, iterations: u32) -> u64 {
        marker(&env, iterations);
        let mut accumulator = 1u64;
        for index in 0..iterations {
            accumulator =
                core::hint::black_box(accumulator.rotate_left(5).wrapping_add(index as u64));
        }
        accumulator
    }

    pub fn grow(env: Env, pages: u32) -> u32 {
        marker(&env, pages);
        let previous = core::arch::wasm32::memory_grow::<0>(pages as usize);
        assert!(
            previous != usize::MAX,
            "guest linear memory growth rejected"
        );
        previous as u32
    }

    pub fn output(env: Env, event_bytes: u32, return_bytes: u32) -> Bytes {
        marker(&env, event_bytes);
        if event_bytes != 0 {
            env.events()
                .publish((symbol_short!("output"),), payload(&env, event_bytes));
        }
        payload(&env, return_bytes)
    }

    pub fn store(env: Env, length: u32, temporary: bool) {
        marker(&env, length);
        let value = payload(&env, length);
        if temporary {
            env.storage()
                .temporary()
                .set(&symbol_short!("data"), &value);
        } else {
            env.storage()
                .persistent()
                .set(&symbol_short!("data"), &value);
        }
    }

    pub fn deep(env: Env, depth: u32) -> Val {
        marker(&env, depth);
        let mut value: Val = ().into_val(&env);
        for _ in 0..depth {
            value = vec![&env, value].into_val(&env);
        }
        value
    }
}
