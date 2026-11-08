import { Address, Keypair, StrKey, xdr } from "stellar-sdk";
import type { Ed25519PublicKey } from "@colibri/core/accounts";
import { integer, sha, textOption, unsigned } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import type {
  AccountFixtureWorld,
  AccountSigningState,
  FixtureAccounts,
} from "@/env/accounts/types.ts";
import {
  requireSigningFixtures,
  signingInput,
} from "@/env/accounts/signing.ts";

export type { AccountFixtureWorld } from "@/env/accounts/types.ts";

const encoder = new TextEncoder();
const MAXIMUM = 0x7fffffffffffffffn;

/** Native account identity lookup shared by duplicate admission and reads. */
function readAccount(
  world: AccountFixtureWorld,
  address: string,
): xdr.LedgerEntry | undefined {
  const key = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: world.accountId(address) }),
  );
  const result = world.request({ op: "entries" }, [key.toXDR()]);
  const entries = result.meta.entries as { value: number }[];
  return entries.length
    ? xdr.LedgerEntry.fromXDR(result.blobs[entries[0].value])
    : undefined;
}

/** Install only ledger fixture bytes; Rust owns account construction and capacity. */
function writeAccount(
  world: AccountFixtureWorld,
  address: string,
  balance: bigint,
  sequence: bigint | undefined,
  onExists: "reject" | "replace",
  signing?: AccountSigningState,
): void {
  const input = signing === undefined ? undefined : signingInput(signing);
  if (input) requireSigningFixtures(world);
  const existing = readAccount(world, address);
  if (onExists === "reject" && existing) {
    throw new ERROR.InvalidArgument(
      "Account fixture already exists; select onExists: replace explicitly",
    );
  }
  const existingSequence = existing
    ? (existing.data.value as xdr.AccountEntry).seqNum
    : undefined;
  world.beforeWrite(address, existingSequence, sequence ?? existingSequence);
  const request: Record<string, unknown> = {
    op: "account",
    balance: String(balance),
    onExists,
  };
  // Native Rust derives new-account sequence from its ledger context and keeps
  // existing state on replacement. No sequence formula or reset lives in JS.
  if (sequence !== undefined) request.sequence = String(sequence);
  if (input) request.signing = input.meta;
  world.request(request, [
    StrKey.decodeEd25519PublicKey(address),
    ...(input?.blobs ?? []),
  ]);
}

function replacementMode(value: unknown): "reject" | "replace" {
  if (value === undefined) return "reject";
  if (value !== "reject" && value !== "replace") {
    throw new ERROR.InvalidArgument("onExists must be reject or replace");
  }
  return value;
}

/** Create direct fixture methods without importing the Core convenience layer. @internal */
export function createAccountFixtures(
  world: AccountFixtureWorld,
): FixtureAccounts {
  return {
    configureSigning: async (address, state) => {
      const input = signingInput(state);
      if (
        typeof address !== "string" || !StrKey.isValidEd25519PublicKey(address)
      ) {
        throw new ERROR.InvalidArgument(
          "Signing fixtures require a canonical G-address",
        );
      }
      const publicKey = StrKey.decodeEd25519PublicKey(address);
      await world.committed(() => {
        requireSigningFixtures(world);
        const existing = readAccount(world, address);
        const sequence = existing?.data.type === "account"
          ? existing.data.value.seqNum
          : undefined;
        world.beforeWrite(address, sequence, sequence);
        world.request(
          { op: "configure_account_signing", signing: input.meta },
          [publicKey, ...input.blobs],
        );
      });
    },
    import: async (entry, options = {}) => {
      // Detach the original XDR before entering any asynchronous boundary.
      const bytes = new Uint8Array(entry.toXDR());
      return await world.committed(() => {
        if (
          !options || typeof options !== "object" || Array.isArray(options) ||
          Object.keys(options).some((k) => k !== "onExists")
        ) {
          throw new ERROR.InvalidArgument("Invalid account import options");
        }
        const decoded = xdr.LedgerEntry.fromXDR(bytes);
        if (decoded.data.type !== "account") {
          throw new ERROR.InvalidArgument(
            "Account import requires an account ledger entry",
          );
        }
        const address = Address.fromScAddress(
          xdr.ScAddress.scAddressTypeAccount(decoded.data.value.accountId),
        ).toString();
        const existing = readAccount(world, address);
        const mode = replacementMode(options.onExists);
        if (existing && mode === "reject") {
          throw new ERROR.InvalidArgument(
            "Account import already exists; select onExists: replace explicitly",
          );
        }
        world.beforeWrite(
          address,
          existing
            ? (existing.data.value as xdr.AccountEntry).seqNum
            : undefined,
          decoded.data.value.seqNum,
        );
        const metadata = world.request({ op: "metadata" }, []);
        if (metadata.meta.accountCapture !== "native-entry-import-v1") {
          throw new ERROR.Unsupported(
            "Selected engine lacks exact captured-account import",
          );
        }
        world.request({ op: "import_account", onExists: mode }, [bytes]);
        return { address: address as Ed25519PublicKey };
      });
    },
    create: async (options) =>
      await world.committed(() => {
        const balance = unsigned(
          options.balanceStroops,
          "balanceStroops",
          MAXIMUM,
        );
        const sequence = options.sequence === undefined
          ? undefined
          : unsigned(options.sequence, "sequence", MAXIMUM);
        const mode = replacementMode(options.onExists);
        const counter = integer(world.counter() + 1, "accountCounter");
        const name = options.name === undefined
          ? String(world.counter())
          : textOption(options.name, "name");
        const keypair = Keypair.fromRawEd25519Seed(
          sha(encoder.encode(`${world.seed()}:account:${name}`)),
        );
        // The SDK encodes this generated Ed25519 key as a canonical G-address.
        const address = keypair.publicKey() as Ed25519PublicKey;
        writeAccount(world, address, balance, sequence, mode, options.signing);
        world.setCounter(counter);
        return { address, keypair };
      }),
    register: async (options) =>
      await world.committed(() => {
        const balance = unsigned(
          options.balanceStroops,
          "balanceStroops",
          MAXIMUM,
        );
        const sequence = options.sequence === undefined
          ? undefined
          : unsigned(options.sequence, "sequence", MAXIMUM);
        const mode = replacementMode(options.onExists);
        if (
          typeof options.address !== "string" ||
          !StrKey.isValidEd25519PublicKey(options.address)
        ) {
          throw new ERROR.InvalidArgument(
            "Account registration requires a canonical G-address",
          );
        }
        writeAccount(
          world,
          options.address,
          balance,
          sequence,
          mode,
          options.signing,
        );
        // The full StrKey validation above establishes the public address type.
        return { address: options.address as Ed25519PublicKey };
      }),
    get: async (address) =>
      await world.atomic(() => readAccount(world, address)),
  };
}
