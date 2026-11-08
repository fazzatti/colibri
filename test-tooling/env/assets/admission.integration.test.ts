import { assert, assertEquals } from "@std/assert";
import { currentEngine, Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { host28Engine } from "@colibri/test-ledger-engines";
import {
  hash,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of [currentEngine, host28Engine]) {
  describe(`Signed SAC malformed-asset admission on protocol ${profile.protocol}`, () => {
    it("rejects legacy creation before inclusion and settles a V2 host failure", async () => {
      await Env.use(
        { profile, seed: "sac-malformed-admission" },
        async (env) => {
          const model = new RpcModel(env);
          const payer = await env.accounts.create({
            name: "payer",
            balanceStroops: 1_000_000_000n,
          });
          const issuer = Keypair.fromRawEd25519Seed(
            new Uint8Array(32).fill(191),
          );
          const asset = xdr.Asset.assetTypeCreditAlphanum4(
            new xdr.AlphaNum4({
              assetCode: new Uint8Array([65, 0, 66, 0]),
              issuer: issuer.xdrAccountId(),
            }),
          );
          const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAsset(
            asset,
          );
          const contractId = hash(
            xdr.HashIdPreimage.envelopeTypeContractId(
              new xdr.HashIdPreimageContractId({
                networkId: hash(
                  new TextEncoder().encode(env.networkPassphrase),
                ),
                contractIdPreimage: preimage,
              }),
            ).toXdr(),
          );
          const key = xdr.LedgerKey.contractData(
            new xdr.LedgerKeyContractData({
              contract: xdr.ScAddress.scAddressTypeContract(
                new xdr.ContractId(contractId),
              ),
              key: xdr.ScVal.scvLedgerKeyContractInstance(),
              durability: xdr.ContractDataDurability.persistent,
            }),
          );
          const before = await env.accounts.get(payer.address);
          assert(before?.data.type === "account");
          const storage = await env.storage.inspect([key]);
          for (const v2 of [false, true]) {
            const func = v2
              ? xdr.HostFunction.hostFunctionTypeCreateContractV2(
                new xdr.CreateContractArgsV2({
                  contractIdPreimage: preimage,
                  executable: xdr.ContractExecutable
                    .contractExecutableStellarAsset(),
                  constructorArgs: [],
                }),
              )
              : xdr.HostFunction.hostFunctionTypeCreateContract(
                new xdr.CreateContractArgs({
                  contractIdPreimage: preimage,
                  executable: xdr.ContractExecutable
                    .contractExecutableStellarAsset(),
                }),
              );
            const data = new SorobanDataBuilder().setReadWrite([key])
              .setResources(2_500_000, 1000, 1000).setResourceFee(1_000_000n)
              .build();
            const tx = new TransactionBuilder(
              await model.server.getAccount(payer.address),
              { networkPassphrase: env.networkPassphrase, fee: "1000100" },
            )
              .addOperation(Operation.invokeHostFunction({ func, auth: [] }))
              .setSorobanData(data).setTimeout(0).build();
            tx.sign(payer.keypair);
            const submitted = await model.server.sendTransaction(tx);
            if (!v2) {
              assertEquals(submitted.status, "ERROR");
              assert(submitted.errorResult);
              const result = submitted.errorResult.toXdrObject();
              assert(result.result.code === -1);
              const op = result.result.results[0];
              assert(op.code === 0 && op.tr.type === 24);
              assertEquals(op.tr.invokeHostFunctionResult, {
                code: 0,
                success: new Uint8Array(32),
              });
              assertEquals(await env.accounts.get(payer.address), before);
              assertEquals(await env.storage.inspect([key]), storage);
            } else {
              assertEquals(submitted.status, "PENDING");
              await model.close();
              const included = await model.server.getTransaction(
                submitted.hash,
              );
              assert(included.status === "FAILED");
              const after = await env.accounts.get(payer.address);
              assert(after?.data.type === "account");
              assertEquals(
                after.data.account.seqNum,
                before.data.account.seqNum + 1n,
              );
              assertEquals(
                before.data.account.balance - after.data.account.balance,
                included.resultXdr.feeCharged,
              );
              assert(included.resultXdr.feeCharged > 0n);
              assertEquals(await env.storage.inspect([key]), storage);
            }
          }
        },
      );
    });
  });
}
