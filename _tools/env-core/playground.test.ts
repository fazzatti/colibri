// Run from the implementation workspace:
// deno test --allow-read _tools/env-core/playground.test.ts

import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { Env } from "@colibri/test-tooling/env";
import { StellarAssetContract } from "@colibri/core";

describe("Env playground", () => {
  let env: Env;

  beforeEach(async () => {
    console.log("Creating Env for test...");
    env = await Env.create({ seed: "my-env-playground" });
    console.log("Env created for test.");
  });

  afterEach(async () => {
    console.log("Disposing Env for test...");
    await env?.dispose();
    console.log("Env disposed for test.");
  });

  it("my first Env test", async () => {
    // Write your test here using `env`.
    // Make this callback async when you need to await Env operations.

    console.log("Running my first Env test...");

    const issuer = await env.accounts.create({ balanceStroops: 1000_0000000n });
    const john = await env.accounts.create({ balanceStroops: 1000_0000000n });

    const FIFO = await StellarAssetContract.deploy({
      code: "FIFO",
      issuer: issuer.address,
      networkConfig: env.networkConfig,
      config: {
        source: issuer.address,
        fee: "1000",
        signers: [issuer.signer],
        // Portable Env currently requires unbounded transaction time.
        timeout: 0,
      },
    });

    console.log("Deployed FIFO contract:", FIFO.contractId);

    console.log("adding trustline for john to FIFO contract...");

    await FIFO.trust({
      address: john.address,
      config: {
        source: john.address,
        fee: "1000",
        signers: [john.signer],
        // Portable Env currently requires unbounded transaction time.
        timeout: 30,
      },
    });

    console.log("Trustline added for john to FIFO contract.");

    console.log("Transferring 100 FIFO tokens from issuer to john...");

    const res1 = await FIFO.mint({
      to: john.address,
      amount: 100n,
      config: {
        source: issuer.address,
        fee: "1000",
        signers: [issuer.signer],
        // Portable Env currently requires unbounded transaction time.
        timeout: 30,
      },
    });

    console.log("100 FIFO tokens transferred from issuer to john.");

    const balance = await FIFO.balance({ id: john.address });
    console.log("John's FIFO balance:", balance);

    const res2 = await FIFO.transfer({
      from: john.address,
      to: issuer.address,
      amount: 50n,
      config: {
        source: john.address,
        fee: "1000",
        signers: [john.signer],
        // Portable Env currently requires unbounded transaction time.
        timeout: 30,
      },
    });

    console.log("50 FIFO tokens burned from john's account.");

    const finalBalance = await FIFO.balance({ id: john.address });
    console.log("John's final FIFO balance:", finalBalance);

    console.log("RES1: ", res1);
    console.log("RES2: ", res2);
  });
});
