/** Actual Core operations independently test Rust balance-query boundaries.
 * Native-produced partial captures qualify read helpers, not portable Classic
 * execution, complete-ledger invariants or sponsorship operation support.
 */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { Asset, hash, Keypair, Operation, xdr } from "stellar-sdk";
import {
  pack,
  type Packet,
  unpack,
} from "../../test-tooling/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const owner = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(82));
const issuer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(81));
const sponsor = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(83));
const extraSigner = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(84));
const destination = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(85));
const asset = new Asset("FIFO", issuer.publicKey());

function key(account: Keypair): xdr.LedgerKey {
  return xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({
      accountId: account.xdrAccountId(),
    }),
  );
}
function amount(stroops: bigint): string {
  assert(stroops >= 0n);
  return `${stroops / 1_0000000n}.${
    String(stroops % 1_0000000n).padStart(7, "0")
  }`;
}

/** Framed native bridge client, owned and disposed by this test only. */
class NativeQuery {
  readonly child: Deno.ChildProcess;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;
  readonly stderr: Promise<string>;
  private pending: Uint8Array = new Uint8Array();
  constructor(binary: string) {
    this.child = new Deno.Command(binary, {
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    this.writer = this.child.stdin.getWriter();
    this.reader = this.child.stdout.getReader();
    this.stderr = new Response(this.child.stderr).text();
  }
  private async read(length: number): Promise<Uint8Array> {
    assert(length <= 16 * 1024 * 1024);
    const result = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (this.pending.length === 0) {
        const next = await this.reader.read();
        assert(!next.done, "Native bridge ended before a complete response");
        this.pending = next.value;
      }
      const count = Math.min(length - offset, this.pending.length);
      result.set(this.pending.subarray(0, count), offset);
      this.pending = this.pending.subarray(count);
      offset += count;
    }
    return result;
  }
  async request(
    meta: Record<string, unknown>,
    blobs: Uint8Array[] = [],
  ): Promise<Packet> {
    const request = pack(meta, blobs);
    const frame = new Uint8Array(4 + request.length);
    new DataView(frame.buffer).setUint32(0, request.length, true);
    frame.set(request, 4);
    await this.writer.write(frame);
    const length = new DataView((await this.read(4)).buffer).getUint32(0, true);
    const response = unpack(await this.read(length));
    assertEquals(response.meta.ok, true, JSON.stringify(response.meta));
    return response;
  }
  async dispose(): Promise<void> {
    try {
      await this.writer.close();
    } finally {
      await this.reader.cancel();
      const status = await this.child.status;
      assert(status.success, await this.stderr);
    }
  }
}

async function apply(
  core: CoreEnv,
  signer: Keypair,
  operations: xdr.Operation[],
  extra: Keypair[] = [],
) {
  const tx = core.build(signer, operations);
  for (const keypair of extra) tx.sign(keypair);
  const submitted = await core.submit(tx);
  assertEquals(submitted.status, "PENDING");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  const result = core.transaction(submitted.hash);
  assert(result.status !== "NOT_FOUND");
  return result;
}

describe("Native reserve queries against actual Core operation boundaries", () => {
  for (const protocol of [28, 29]) {
    it(`P${protocol} observes native liabilities/sponsorship and exact funding/receiving boundaries`, async () => {
      const binary = Deno.env.get("COLIBRI_CORE_BINARY");
      const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
      const nativeBinary = Deno.env.get(`COLIBRI_ENV_NATIVE_P${protocol}`);
      assert(
        binary && manifestPath && nativeBinary,
        "Exact Core and both private native binaries required; no missing-profile skip",
      );
      const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
      assert(
        manifest.protocols.includes(28) && manifest.protocols.includes(29),
      );
      const options = { binary, manifest };
      const core = await CoreEnv.create({
        ...options,
        protocolVersion: protocol,
        testingHighLimits: false,
        networkPassphrase:
          "Colibri reserve comparison; synthetic isolated ledger only",
      });
      let native: NativeQuery | undefined;
      let sourceDisposed = false;
      try {
        native = new NativeQuery(nativeBinary);
        assertEquals(
          (await native.request({ op: "metadata" })).meta.protocol,
          protocol,
        );
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        for (const account of [owner, issuer, sponsor]) {
          await core.createAccount(account, "100");
        }
        assertEquals(
          (await apply(core, owner, [
            Operation.setOptions({
              signer: { ed25519PublicKey: extraSigner.publicKey(), weight: 1 },
            }),
          ])).status,
          "SUCCESS",
        );
        assertEquals(
          (await apply(core, sponsor, [
            Operation.beginSponsoringFutureReserves({
              sponsoredId: owner.publicKey(),
            }),
            Operation.changeTrust({
              asset,
              limit: "1000",
              source: owner.publicKey(),
            }),
            Operation.endSponsoringFutureReserves({
              source: owner.publicKey(),
            }),
          ], [owner])).status,
          "SUCCESS",
        );
        assertEquals(
          (await apply(core, issuer, [
            Operation.payment({
              destination: owner.publicKey(),
              asset,
              amount: "100",
            }),
          ])).status,
          "SUCCESS",
        );
        // Excluded portable operations only establish actual native starting
        // state. They do not qualify an Env offer/exchange implementation.
        assertEquals(
          (await apply(core, owner, [
            Operation.manageSellOffer({
              selling: Asset.native(),
              buying: asset,
              amount: "10",
              price: "2",
            }),
            Operation.manageSellOffer({
              selling: asset,
              buying: Asset.native(),
              amount: "5",
              price: "1",
            }),
          ])).status,
          "SUCCESS",
        );

        const trustline = xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: owner.xdrAccountId(),
            asset: asset.toTrustLineXDRObject(),
          }),
        );
        const keys = [key(owner), key(sponsor), trustline];
        const captured = await core.readLedgerEntries(keys);
        const entries = captured.entries.map((entry) => {
          assert(entry);
          return entry;
        });
        const header = xdr.LedgerHeader.fromXDR(
          captured.ledger.headerXdr,
          "base64",
        );
        assertEquals(header.baseReserve, 5_000_000);
        assert(
          entries[0].data.type === "account" &&
            entries[1].data.type === "account" &&
            entries[2].data.type === "trustline",
        );
        assertEquals(
          entries[0].data.value.numSubEntries,
          4,
          "signer, sponsored line and both native offers",
        );
        assert(
          entries[0].data.value.ext.type === "v1" &&
            entries[0].data.value.ext.value.ext.type === "v2",
        );
        assertEquals(entries[0].data.value.ext.value.ext.value.numSponsored, 1);
        assertEquals(
          entries[0].data.value.ext.value.liabilities.selling,
          10_0000000n,
        );
        assertEquals(
          entries[0].data.value.ext.value.liabilities.buying,
          5_0000000n,
        );

        const initial = await native.request({ op: "export" });
        const config = {
          ...(initial.meta.config as Record<string, unknown>),
          sequence: captured.ledger.sequence,
          timestamp: captured.ledger.closeTime,
          network: Array.from(hash(core.networkPassphrase)),
        };
        const blobs = entries.flatMap((
          entry,
          index,
        ) => [keys[index].toXDR(), entry.toXDR()]);
        await native.request({
          ...initial.meta,
          op: "import",
          config,
          entries: entries.map((_, index) => ({
            key: index * 2,
            value: index * 2 + 1,
            ttl: null,
          })),
          archive: [],
          networkConfiguration: null,
        }, blobs);
        const before = await native.request({ op: "export" });
        const queries: Packet[] = [];
        for (const [index, key] of keys.entries()) {
          const query = await native.request({ op: "reserve_state" }, [
            key.toXDR(),
          ]);
          assertEquals(
            query.blobs,
            [entries[index].toXDR()],
            "Exact native witness must survive the query",
          );
          assertEquals(query.meta.baseReserve, "5000000");
          queries.push(query);
        }
        assertEquals(
          await native.request({ op: "export" }),
          before,
          "Native queries never edit ledger/config/counter state",
        );
        assertEquals(
          (queries[0].meta.balances as Record<string, unknown>).numSponsored,
          1,
        );
        assertEquals(
          (queries[1].meta.balances as Record<string, unknown>).numSponsoring,
          1,
        );
        const snapshot = await core.captureState();
        await core.dispose();
        sourceDisposed = true;

        // Each native/Core comparison starts from the identical physical
        // ledger, not a sequence/funding repair. Only one Core world runs.
        for (const [index, account] of [owner, sponsor].entries()) {
          const balances = queries[index].meta.balances as Record<
            string,
            string
          >;
          const available = BigInt(balances.availableBalance);
          for (const offset of [-1n, 0n, 1n]) {
            const world = await CoreEnv.fromState(snapshot, options);
            try {
              const prior = world.account(account.publicKey());
              const result = await apply(world, account, [
                Operation.createAccount({
                  destination: destination.publicKey(),
                  startingBalance: amount(available - 100n + offset),
                }),
              ]);
              assertEquals(result.status, offset <= 0n ? "SUCCESS" : "FAILED");
              const value = xdr.TransactionResult.fromXDR(
                result.resultXdr,
                "base64",
              );
              assertEquals(value.feeCharged, 100n);
              assertEquals(
                world.account(account.publicKey()).seqNum,
                prior.seqNum + 1n,
              );
              if (offset > 0n) {
                assert(
                  value.result.type === "txFailed" &&
                    value.result.value[0].type === "opInner",
                );
                const operation = value.result.value[0].value;
                assert(operation.type === "createAccount");
                assertEquals(operation.value.type, "createAccountUnderfunded");
                assertEquals(
                  world.account(account.publicKey()).balance,
                  prior.balance - 100n,
                );
                assertEquals(
                  (await world.readLedgerEntries([key(destination)])).entries,
                  [null],
                );
              } else {
                assertEquals(
                  world.account(destination.publicKey()).balance,
                  available - 100n + offset,
                );
              }
            } finally {
              await world.dispose();
            }
          }
        }
        const capacity = BigInt(
          (queries[2].meta.balances as Record<string, string>).maximumReceive,
        );
        for (const offset of [-1n, 0n, 1n]) {
          const world = await CoreEnv.fromState(snapshot, options);
          try {
            const prior = world.account(issuer.publicKey());
            const result = await apply(world, issuer, [
              Operation.payment({
                destination: owner.publicKey(),
                asset,
                amount: amount(capacity + offset),
              }),
            ]);
            assertEquals(result.status, offset <= 0n ? "SUCCESS" : "FAILED");
            const value = xdr.TransactionResult.fromXDR(
              result.resultXdr,
              "base64",
            );
            assertEquals(value.feeCharged, 100n);
            assertEquals(
              world.account(issuer.publicKey()).seqNum,
              prior.seqNum + 1n,
            );
            assertEquals(
              world.account(issuer.publicKey()).balance,
              prior.balance - 100n,
            );
            if (offset > 0n) {
              assert(
                value.result.type === "txFailed" &&
                  value.result.value[0].type === "opInner",
              );
              const operation = value.result.value[0].value;
              assert(operation.type === "payment");
              assertEquals(operation.value.type, "paymentLineFull");
              assertEquals(
                (await world.readLedgerEntries([trustline])).entries[0]
                  ?.toXDR(),
                entries[2].toXDR(),
              );
            } else {
              const updated =
                (await world.readLedgerEntries([trustline])).entries[0];
              assert(updated?.data.type === "trustline");
              assertEquals(
                updated.data.value.balance,
                entries[2].data.value.balance + capacity + offset,
              );
            }
          } finally {
            await world.dispose();
          }
        }
        console.log(JSON.stringify({
          protocol,
          coreSha256: manifest.sha256,
          testingHighLimits: false,
          capturedLedger: captured.ledger.sequence,
          nativeEntryXdr: entries.map((entry) => entry.toXDR("base64")),
          queries: queries.map((query) => query.meta),
          actualCoreBoundaryTransactions: 9,
          scope:
            "Native reserve/balance query and actual Core boundary operations; not portable Classic operation or full task parity",
        }));
      } finally {
        try {
          await native?.dispose();
        } finally {
          if (!sourceDisposed) await core.dispose();
        }
      }
    });
  }
});
