import type { ScValLike } from "@/common/types/external.ts";
import {
  decodeSorobanResult,
  encodeSorobanArguments,
  toContractScVal,
} from "@/contract/encoding/index.ts";
import { ContractEventRegistry } from "@/contract/events/index.ts";
import {
  Address,
  Contract as StellarContract,
  Operation,
  xdr,
} from "stellar-sdk";
import { Server } from "stellar-sdk/rpc";
import type { Spec } from "@/contract/spec.ts";
import {
  createInvokeContractPipeline,
  type InvokeContractPipeline,
} from "@/pipelines/invoke-contract/index.ts";
import {
  CONTRACT_ERROR_MATCHER_PLUGIN_ID,
  CONTRACT_ERROR_MATCHER_PLUGIN_TARGET,
  createContractErrorMatcherPlugin,
} from "@/plugins/processes/simulate-transaction/contract-error-matcher/index.ts";
import { extractContractErrorMapFromSpec } from "@/plugins/processes/simulate-transaction/contract-error-matcher/helpers.ts";
import {
  createReadFromContractPipeline,
  type ReadFromContractPipeline,
} from "@/pipelines/read-from-contract/index.ts";
import { assertRequiredArgs } from "@/common/assert/assert-args.ts";
import { assert } from "@/common/assert/assert.ts";
import {
  getContractIdFromGetTransactionResponse,
  getWasmHashFromGetTransactionResponse,
} from "@/common/helpers/get-transaction-response.ts";
import { generateRandomSalt } from "@/common/helpers/generate-random-salt.ts";
import { toUint8Array } from "@/common/helpers/internal-bytes.ts";
import * as ERROR from "@/contract/error.ts";
import type {
  ContractConstructorArgs,
  LoadContractErrorsFromWasmArgs,
  LoadedContractSnapshot,
} from "@/contract/types.ts";
import type { Api } from "stellar-sdk/rpc";
import type { ContractId } from "@/strkeys/types.ts";
import type { NetworkConfig } from "@/network/index.ts";
import type {
  BinaryData,
  ExternalExecutableRef,
  LedgerKeyLike,
  SorobanAuthorizationEntryLike,
} from "@/common/types/index.ts";
import type { TransactionConfig } from "@/common/types/transaction-config/types.ts";
import type { InvokeContractOutput } from "@/pipelines/invoke-contract/types.ts";
import { StrKey } from "@/strkeys/index.ts";
import {
  buildContractCodeLedgerKey,
  LedgerEntries,
} from "@/ledger-entries/index.ts";
import type { ReadFromContractOutput } from "@/pipelines/read-from-contract/types.ts";
import type {
  ContractErrorMap,
  ContractErrorMatcherPluginConfig,
} from "@/plugins/processes/simulate-transaction/contract-error-matcher/index.ts";
import type {
  BuildContractDataLedgerKeyArgs,
  ContractCodeLedgerEntry,
  ContractDataLedgerEntry,
} from "@/ledger-entries/types.ts";
import { decodeLedgerEntryForKey } from "@/ledger-entries/decode.ts";
import type { ResolvedContractExecutable } from "@/ledger-entries/types.ts";
import { extractContractMetadata } from "@/contract/metadata/extract-contract-metadata.ts";
import {
  claimsSep as analysisClaimsSep,
  extractSepClaims,
} from "@/contract/metadata/extract-sep-claims.ts";
import { analyzeContractInterface } from "@/contract/interface/analyze-contract-interface.ts";
import { extractContractSpec } from "@/contract/interface/extract-contract-spec.ts";
import { inspectContractStandards } from "@/contract/interface/inspect-contract-standards.ts";
import { matchesContractInterface } from "@/contract/interface/matches-contract-interface.ts";
import type {
  ContractInterfaceAnalysis,
  ContractStandardInspection,
  ContractStandardProvider,
} from "@/contract/interface/types.ts";
import type {
  ContractMetadata,
  SepClaimAnalysis,
} from "@/contract/metadata/types.ts";

export * from "@/contract/interface/index.ts";
export * from "@/contract/events/index.ts";
export * from "@/contract/metadata/index.ts";

type PipelinePluginIdentity = {
  readonly id: string;
  readonly target: string;
};

/**
 * High-level client for interacting with a Soroban contract.
 *
 * `Contract` owns both read and invoke pipelines. Advanced callers can attach
 * plugins to those owned pipelines with `contractConfig.plugins`. For
 * contract-error matching, call `loadContractErrorsFromWasm(...)` to derive
 * the error map from the loaded contract spec or WASM and install the built-in
 * matcher on both pipelines.
 */
export class Contract {
  /** @internal */
  readonly rpc: Server;
  /** Network configuration backing the contract client. */
  readonly networkConfig: NetworkConfig;
  /** Read-only pipeline used to simulate contract calls. */
  readonly readPipe: ReadFromContractPipeline;
  /** Invocation pipeline used for state-changing contract calls. */
  readonly invokePipe: InvokeContractPipeline;

  /** @internal */
  protected spec?: Spec;
  /** @internal */
  protected wasm?: Uint8Array;
  /** @internal */
  protected wasmHash?: string;
  /** @internal */
  protected contractId?: ContractId;
  /** @internal */
  protected externalRef?: ExternalExecutableRef;
  private loadedSnapshot?: LoadedContractSnapshot;
  private eventRegistry?: ContractEventRegistry;
  private eventSpec?: Spec;

  /** Declared events from the loaded spec. Does not fetch; load a spec first. */
  public get events(): ContractEventRegistry {
    const spec = this.getSpec();
    if (
      !this.eventRegistry || this.eventSpec !== spec ||
      this.eventRegistry.contractId !== this.contractId
    ) {
      this.eventRegistry = new ContractEventRegistry(spec, {
        contractId: this.contractId,
      });
      this.eventSpec = spec;
    }
    return this.eventRegistry;
  }

  /** Loads the spec if necessary, then returns its declared event registry. */
  public async loadContractEventsFromWasm(): Promise<ContractEventRegistry> {
    if (!this.spec) {
      if (this.wasm) await this.loadSpecFromWasm();
      else await this.loadSpecFromNetwork();
    }
    return this.events;
  }

  /**
   * Creates a contract client bound to the provided network and contract configuration.
   *
   * @param args - Client configuration including network settings and contract identity.
   */
  constructor({ networkConfig, rpc, contractConfig }: ContractConstructorArgs) {
    assertRequiredArgs(
      {
        networkConfig: networkConfig,
        networkPassphrase: networkConfig && networkConfig.networkPassphrase,
        contractConfig: contractConfig,
      },
      (argName: string) => new ERROR.MISSING_ARG(argName),
    );

    this.networkConfig = networkConfig;
    rpc ??= networkConfig.rpcConnection?.server;
    if (!rpc) {
      assert(
        networkConfig && networkConfig.rpcUrl,
        new ERROR.MISSING_RPC_URL(),
      );
      rpc = new Server(networkConfig.rpcUrl, {
        allowHttp: networkConfig.allowHttp ?? false,
      });
    }

    this.rpc = rpc;
    this.invokePipe = createInvokeContractPipeline({
      networkConfig,
      rpc,
    });
    this.readPipe = createReadFromContractPipeline({
      networkConfig,
      rpc,
    });

    const { spec, contractId, wasm, wasmHash, externalRef, plugins } =
      contractConfig;
    const configuredSources: string[] = [];
    if (contractId !== undefined) configuredSources.push("contractId");
    if (wasm !== undefined) configuredSources.push("wasm");
    if (wasmHash !== undefined) configuredSources.push("wasmHash");
    if (externalRef !== undefined) configuredSources.push("externalRef");

    if (configuredSources.length > 1) {
      throw new ERROR.CONTRACT_CONFIG_SOURCES_CONFLICT(configuredSources);
    }
    assert(configuredSources.length === 1, new ERROR.INVALID_CONTRACT_CONFIG());

    for (const plugin of plugins?.invokePipe ?? []) {
      this.invokePipe.use(plugin);
    }
    for (const plugin of plugins?.readPipe ?? []) {
      this.readPipe.use(plugin);
    }

    if (spec) {
      this.spec = spec;
    }
    if (contractId) {
      assert(
        StrKey.isContractId(contractId),
        new ERROR.INVALID_CONTRACT_ID(contractId),
      );
      this.contractId = contractId;
    }
    if (wasm) {
      this.wasm = toUint8Array(wasm);
    }
    if (wasmHash) {
      this.wasmHash = wasmHash;
    }
    if (externalRef) {
      this.externalRef = externalRef;
    }
  }

  //==========================================
  // Meta Requirement Methods
  //==========================================
  //
  //

  /** @internal */
  protected require(arg: "spec"): Spec;
  /** @internal */
  protected require(arg: "wasm"): Uint8Array;
  /** @internal */
  protected require(arg: "wasmHash"): string;
  /** @internal */
  protected require(arg: "contractId"): ContractId;
  /** @internal */
  protected require(arg: "externalRef"): ExternalExecutableRef;
  /** @internal */
  protected require(
    arg: "spec" | "contractId" | "wasm" | "wasmHash" | "externalRef",
  ): ContractId | ExternalExecutableRef | Spec | Uint8Array | string {
    assert(this[arg], new ERROR.MISSING_REQUIRED_PROPERTY(arg));
    return this[arg];
  }

  /** @internal */
  protected requireNo(arg: "spec" | "contractId" | "wasm" | "wasmHash"): void {
    assert(!this[arg], new ERROR.PROPERTY_ALREADY_SET(arg));
  }

  /** @internal */
  protected requireNoContractId(): void {
    this.requireNo("contractId");
  }

  /** @internal */
  protected requireNoSpec(): void {
    this.requireNo("spec");
  }

  /** @internal */
  private hasContractErrorMatcherPlugin(
    pipe: InvokeContractPipeline | ReadFromContractPipeline,
  ): boolean {
    const plugins = pipe.plugins as readonly PipelinePluginIdentity[];

    return plugins.some((plugin) =>
      plugin.id === CONTRACT_ERROR_MATCHER_PLUGIN_ID &&
      plugin.target === CONTRACT_ERROR_MATCHER_PLUGIN_TARGET
    );
  }

  /** @internal */
  private assertNoContractErrorMatcherPlugin(): void {
    const invokePipe = this.hasContractErrorMatcherPlugin(this.invokePipe);
    const readPipe = this.hasContractErrorMatcherPlugin(this.readPipe);

    if (invokePipe || readPipe) {
      throw new ERROR.CONTRACT_ERROR_MATCHER_ALREADY_CONFIGURED({
        invokePipe,
        readPipe,
      });
    }
  }

  /** @internal */
  private createContractErrorMatcherConfig(
    args: LoadContractErrorsFromWasmArgs,
    errors: ContractErrorMap,
  ): ContractErrorMatcherPluginConfig {
    if (args.strategy === "any") return errors;

    if (args.strategy === "contract-id") {
      return [{
        strategy: "contract-id",
        contractId: args.contractId ?? this.getContractId(),
        errors,
      }];
    }

    return [{
      strategy: "issued-from",
      issuedFrom: args.issuedFrom,
      errors,
    }];
  }

  //==========================================
  // Public Getter Methods
  //==========================================
  //
  //

  /** Returns the contract id bound to this client. */
  public getContractId(): ContractId {
    return this.require("contractId");
  }

  /** @internal */
  public getSpec(): Spec {
    return this.require("spec");
  }

  /**
   * Returns the contract wasm currently associated with this client.
   */
  public getWasm(): Uint8Array {
    return this.require("wasm");
  }

  /** Returns the wasm hash currently associated with this client. */
  public getWasmHash(): string {
    return this.require("wasmHash");
  }

  /**
   * Returns a detached provenance record for the last successful network load.
   * Undefined before a network load. Refresh is explicit; this does not query RPC.
   * Instance/reference/code observations may come from different ledgers.
   */
  public getLoadedSnapshot(): LoadedContractSnapshot | undefined {
    return this.loadedSnapshot && structuredClone(this.loadedSnapshot);
  }

  /** Returns the CAP-85 executable reference configured for deployment. */
  public getExternalRef(): ExternalExecutableRef {
    return this.require("externalRef");
  }

  /**
   * Extracts complete ordered SEP-46 metadata from the loaded contract Wasm.
   *
   * A contract configured only by id, Wasm hash, or external reference must
   * call {@link loadSpecFromNetwork} first so the corresponding Wasm is local.
   */
  public getMetadata(): ContractMetadata {
    return extractContractMetadata(this.getWasm());
  }

  /** Returns parsed SEP-47 claims and malformed-claim diagnostics. */
  public getSepClaims(): SepClaimAnalysis {
    return extractSepClaims(this.getMetadata());
  }

  /** Returns whether the loaded Wasm declares one SEP through SEP-47. */
  public claimsSep(sep: number): boolean {
    return analysisClaimsSep(this.getSepClaims(), sep);
  }

  /**
   * Produces a detailed Colibri analysis for one contract-interface provider.
   *
   * When the contract was configured with Wasm but its spec has not been
   * loaded explicitly, the spec is extracted without mutating the client.
   */
  public analyzeInterface(
    provider: ContractStandardProvider,
  ): ContractInterfaceAnalysis {
    const spec = this.spec ?? extractContractSpec(this.getWasm());
    return analyzeContractInterface(spec, provider);
  }

  /** Returns only whether the contract matches one interface provider. */
  public matchesInterface(provider: ContractStandardProvider): boolean {
    const spec = this.spec ?? extractContractSpec(this.getWasm());
    return matchesContractInterface(spec, provider);
  }

  /**
   * Evaluates independent SEP-47 claims and interfaces for many providers.
   *
   * Results preserve the supplied provider order and never collapse a claim
   * plus an interface match into a single compliance verdict.
   */
  public inspectStandards(
    standards: readonly ContractStandardProvider[],
  ): readonly ContractStandardInspection[] {
    return inspectContractStandards({ wasm: this.getWasm(), standards });
  }

  /** @internal */
  public getContractFootprint(): LedgerKeyLike {
    return new StellarContract(this.getContractId()).getFootprint();
  }

  /**
   * Reads a contract-data ledger entry using this client's contract ID and RPC.
   * No spec, simulation or signing is required. Durability defaults to persistent.
   *
   * @param args - Encoded ScVal key and optional persistent/temporary durability.
   * @returns The existing ledger helper's decoded entry, raw XDR and ledger metadata.
   * @throws When the contract has no ID, the entry is missing, or the ledger read fails.
   * @example
   * ```ts
   * const entry = await contract.getLedgerEntry({
   *   key: xdr.ScVal.scvSymbol("counter"),
   *   durability: "persistent",
   * });
   * console.log(entry.value, entry.liveUntilLedgerSeq);
   * ```
   */
  public async getLedgerEntry({
    key,
    durability,
  }: Omit<BuildContractDataLedgerKeyArgs, "contractId">): Promise<
    ContractDataLedgerEntry
  > {
    return await new LedgerEntries({ rpc: this.rpc }).contractData({
      key,
      durability,
      contractId: this.getContractId(),
    });
  }

  /** @internal */
  public async getContractCodeLedgerEntry(): Promise<Api.LedgerEntryResult> {
    const { code } = await this.getNetworkContractCode();
    return code.xdr as Api.LedgerEntryResult;
  }

  /** @internal */
  public async getContractInstanceLedgerEntry(): Promise<
    Api.LedgerEntryResult
  > {
    const footprint = this.getContractFootprint();

    const ledgerEntries = (await this.rpc.getLedgerEntries(
      footprint as xdr.LedgerKey,
    )) as Api.GetLedgerEntriesResponse;

    const contractInstance = ledgerEntries.entries.find(
      (entry) => entry.key.type === "contractData",
    );

    assert(
      contractInstance,
      new ERROR.CONTRACT_INSTANCE_NOT_FOUND(this.getContractId()),
    );
    return contractInstance as Api.LedgerEntryResult;
  }

  //==========================================
  // Meta Management Methods
  //==========================================
  //
  //

  /**
   * Uploads this client's Wasm to the configured Stellar network.
   *
   * @param {TransactionConfig} config - The transaction configuration object to use in this transaction.
   *
   * @description - Uploads the contract wasm to the network and stores the wasm hash in this contract instance.
   *
   * @requires - The wasm file buffer to be set in the contract engine.
   */
  public async uploadWasm(
    config: TransactionConfig,
  ): Promise<InvokeContractOutput> {
    const wasm = this.getWasm();

    try {
      const uploadOperation = Operation.uploadContractWasm({
        wasm,
      });

      const result = await this.invokePipe.run({
        config: config as TransactionConfig,
        operations: [uploadOperation],
      });

      this.wasmHash = getWasmHashFromGetTransactionResponse(result.response);

      return result;
    } catch (error) {
      throw new ERROR.FAILED_TO_UPLOAD_WASM(error as Error);
    }
  }

  /**
   * Deploys a new contract instance from uploaded Wasm or an external reference.
   *
   * @param {TransactionConfig} config - The transaction configuration object to use in this transaction.
   * @param {T} constructorArgs - The arguments to pass to the contract constructor, if any.
   * @param salt - The 32-byte deployment salt. When omitted, a random
   * `Uint8Array` salt is generated.
   *
   * @description - Deploys a new instance of the contract to the network and stores the contract id in the contract instance.
   *
   * @requires - A Wasm hash or external executable reference to be configured.
   */
  public async deploy<T>({
    config,
    constructorArgs,
    salt,
  }: {
    config: TransactionConfig;
    constructorArgs?: T;
    salt?: BinaryData;
  }): Promise<InvokeContractOutput> {
    const contractSalt = salt || generateRandomSalt();

    try {
      const encodedArgs = constructorArgs
        ? encodeSorobanArguments(
          this.getSpec(),
          "__constructor",
          constructorArgs as object,
        )
        : undefined;

      const common = {
        address: new Address(config.source),
        salt: toUint8Array(contractSalt),
        constructorArgs: encodedArgs,
      };
      const deployOperation = this.externalRef
        ? Operation.createCustomContract({
          ...common,
          externalRef: this.externalRef,
        })
        : Operation.createCustomContract({
          ...common,
          wasmHash: xdr.decodeBytes(this.getWasmHash(), "hex"),
        });

      const result = await this.invokePipe.run({
        config,
        operations: [deployOperation],
      });

      this.contractId = getContractIdFromGetTransactionResponse(
        result.response,
      );

      return result;
    } catch (error) {
      throw new ERROR.FAILED_TO_DEPLOY_CONTRACT(error as Error);
    }
  }

  /**
   * Loads the contract specification from this client's local Wasm.
   *
   * @param {void} args - No arguments.
   *
   * @returns {Promise<void>} - The output of the invocation.
   *
   * @description - Loads the contract specification from the wasm file and stores it in the contract instance.
   */
  public async loadSpecFromWasm(): Promise<void> {
    this.spec = await Promise.resolve(extractContractSpec(this.getWasm()));
  }

  /**
   * Loads the contract specification from code available on the network.
   *
   * @param {void} args - No arguments.
   *
   * @returns {Promise<void>} - The output of the invocation.
   *
   * @description Resolves a configured Wasm hash, external reference, or
   * contract id to the currently selected network Wasm, then replaces this
   * client's local Wasm and specification. Calling this method again
   * intentionally refreshes mutable external-reference mappings.
   *
   * @requires - A Wasm hash, external reference, or contract id to be configured.
   */
  public async loadSpecFromNetwork(): Promise<void> {
    const { code, snapshot } = await this.getNetworkContractCode();
    const wasm = Uint8Array.from(code.code);
    const spec = extractContractSpec(wasm);
    // No mutation before resolution, retrieval, and spec parsing all succeed.
    // There is deliberately no await between publishing these related fields.
    this.wasm = wasm;
    this.spec = spec;
    this.wasmHash = snapshot.wasmHash;
    this.loadedSnapshot = snapshot;
  }

  /**
   * Loads known contract-error names from the contract spec and installs the
   * matcher plugin on this client's read and invoke pipelines.
   *
   * If the contract spec is already loaded, this method uses it directly. If no
   * spec is loaded, it loads the spec from local WASM when available, otherwise
   * it fetches the deployed WASM through the configured RPC server. The derived
   * map uses each contract error code as the key and the error enum case name
   * as the message.
   *
   * The method is intentionally guarded: if the built-in contract-error matcher
   * plugin is already attached to either owned pipeline, it throws instead of
   * adding a second matcher with ambiguous ordering.
   *
   * @param args - Matching strategy used when installing the derived map. With
   * `contract-id`, omit `contractId` to use this contract client's bound id.
   * @returns The derived contract-error map.
   * @throws When the matcher plugin is already attached to either owned
   * pipeline.
   *
   * @example Load and install known errors for any matching contract-error code.
   * ```ts
   * const errors = await contract.loadContractErrorsFromWasm({
   *   strategy: "any",
   * });
   * ```
   */
  public async loadContractErrorsFromWasm(
    args: LoadContractErrorsFromWasmArgs,
  ): Promise<ContractErrorMap> {
    this.assertNoContractErrorMatcherPlugin();

    if (!this.spec) {
      if (this.wasm) {
        await this.loadSpecFromWasm();
      } else {
        await this.loadSpecFromNetwork();
      }
    }

    const errors = extractContractErrorMapFromSpec(this.getSpec());

    if (Object.keys(errors).length === 0) {
      return errors;
    }

    const matcherConfig = this.createContractErrorMatcherConfig(args, errors);
    this.invokePipe.use(createContractErrorMatcherPlugin(matcherConfig));
    this.readPipe.use(createContractErrorMatcherPlugin(matcherConfig));

    return errors;
  }

  /** @internal */
  private async getNetworkContractCode(): Promise<{
    code: ContractCodeLedgerEntry;
    snapshot: LoadedContractSnapshot;
  }> {
    const ledger = new LedgerEntries({ rpc: this.rpc });
    let wasmHash = this.wasmHash;
    let resolved: ResolvedContractExecutable | undefined;

    if (this.contractId) {
      resolved = await ledger.resolveContractExecutable({
        contractId: this.contractId,
      });
      if (resolved.executable.type === "stellarAsset") {
        throw new ERROR.STELLAR_ASSET_EXECUTABLE_HAS_NO_WASM();
      }
      wasmHash = resolved.resolvedWasmHash;
    } else if (this.externalRef) {
      resolved = await ledger.resolveContractExecutable({
        externalRef: this.externalRef,
      });
      wasmHash = resolved.resolvedWasmHash;
    }

    if (!wasmHash) {
      throw new ERROR.NETWORK_EXECUTABLE_NOT_AVAILABLE();
    }

    const key = buildContractCodeLedgerKey({ hash: wasmHash });
    const response = await this.rpc.getLedgerEntries(key);
    const entry = response.entries.find((entry) =>
      entry.key.toXdr("base64") === key.toXdr("base64")
    );
    assert(entry, new ERROR.CONTRACT_CODE_NOT_FOUND(wasmHash));
    const code = decodeLedgerEntryForKey(key, entry) as ContractCodeLedgerEntry;
    return {
      code,
      snapshot: {
        wasmHash,
        observedAtLedger: response.latestLedger,
        contractId: resolved?.contractId,
        executable:
          resolved?.executable as LoadedContractSnapshot["executable"] ??
            { type: "wasm", wasmHash },
        instance: resolved?.instance,
        reference: resolved?.reference,
      },
    };
  }

  //==========================================
  // Invocation Methods
  //==========================================
  //
  //

  /**
   * Simulates a read-only contract method and decodes its result.
   *
   * @args {SorobanSimulateArgs<object>} args - The arguments for the invocation.
   * @param {string} args.method - The method to invoke as it is identified in the contract.
   * @param {object} args.methodArgs - The arguments for the method invocation.
   * @param {EnvelopeHeader} args.header - The header for the invocation.
   *
   * @returns {Promise<unknown>} The output of the invocation.
   *
   * @description - Simulate an invocation of a contract method that does not alter the state of the contract.
   * This function does not require any signers. It builds a transaction, simulates it, and extracts the output of the invocation from the simulation.
   */
  public async read({
    method,
    methodArgs,
  }: {
    method: string;
    methodArgs?: object | undefined;
  }): Promise<unknown> {
    const contractId = this.getContractId();

    const encodedArgs = methodArgs
      ? encodeSorobanArguments(this.getSpec(), method, methodArgs)
      : undefined;

    const operation = Operation.invokeContractFunction({
      function: method,
      contract: contractId,
      args: encodedArgs || [],
    });

    const scValOutput = await this.readPipe.run({ operations: [operation] });
    return decodeSorobanResult(this.getSpec(), method, scValOutput);
  }

  /**
   * Invokes a state-changing contract method through the invoke pipeline.
   *
   * @param {string} method - The method to invoke as it is identified in the contract.
   * @param {object} .methodArgs - The arguments for the method invocation.
   * @param {TransactionConfig} config - The transaction configuration object to use in this transaction.
   *
   * @returns {Promise<unknown>} The output of the invocation.
   *
   * @description - Invokes a contract method that alters the state of the contract.
   * This function requires signers. It builds a transaction, simulates it, signs it, submits it to the network, and extracts the output of the invocation from the processed transaction.
   */
  public async invoke({
    method,
    methodArgs,
    auth,
    config,
  }: {
    method: string;
    methodArgs?: object;
    auth?: SorobanAuthorizationEntryLike[];
    config: TransactionConfig;
  }): Promise<InvokeContractOutput> {
    const contractId = this.getContractId();

    const encodedArgs = methodArgs
      ? encodeSorobanArguments(this.getSpec(), method, methodArgs)
      : undefined;

    const operation = Operation.invokeContractFunction({
      function: method,
      contract: contractId,
      args: encodedArgs || [],
      auth: auth as xdr.SorobanAuthorizationEntry[] | undefined,
    });

    return await this.invokePipe.run({ config, operations: [operation] });
  }

  /**
   * Adds the spec-decoded value to a successful invocation for typed subclasses.
   * Decoding never resubmits the transaction. Failures retain the original result.
   * @internal
   */
  protected decodeInvocationResult<Value>(
    method: string,
    result: InvokeContractOutput,
  ): InvokeContractOutput & { value: Value | undefined } {
    let value: Value | undefined;
    try {
      value = result.returnValue === undefined
        ? undefined
        : decodeSorobanResult(
          this.getSpec(),
          method,
          result.returnValue,
        ) as Value;
    } catch (cause) {
      throw new ERROR.FAILED_TO_DECODE_INVOCATION_RESULT(method, result, cause);
    }
    return { ...result, value };
  }

  /**
   * Invokes a state-changing contract method with already encoded ScVal arguments.
   *
   * This is the escape hatch for methods that are not represented by a loaded
   * contract specification or by a specialized Colibri client.
   *
   * @param {object} operationArgs - The raw arguments for the operation.
   * @param {string} operationArgs.function - The function name to invoke.
   * @param {xdr.ScVal[]} operationArgs.args - The arguments for the function invocation as ScVal array.
   * @param {xdr.SorobanAuthorizationEntry[]} [operationArgs.auth] - Optional authorization entries for the invocation.
   * @param {TransactionConfig} config - The transaction configuration object to use in this transaction.
   *
   * @returns The processed transaction and raw contract return value.
   *
   * @description - Invokes a contract method that alters the state of the contract.
   * This function requires signers. It builds a transaction, simulates it, signs it, submits it to the network, and extracts the output of the invocation from the processed transaction.
   */
  public async invokeRaw({
    operationArgs,
    config,
  }: {
    operationArgs: {
      function: string;
      args: ScValLike[];
      auth?: SorobanAuthorizationEntryLike[];
    };
    config: TransactionConfig;
  }): Promise<InvokeContractOutput> {
    const contractId = this.getContractId();

    const operation = Operation.invokeContractFunction({
      ...operationArgs,
      args: operationArgs.args.map(toContractScVal),
      contract: contractId,
    });

    return await this.invokePipe.run({ config, operations: [operation] });
  }

  /**
   * Simulates a read-only method using already encoded ScVal arguments.
   *
   * @param {string} method - The method to invoke as it is identified in the contract.
   * @param {ScValLike[]} methodArgs - The arguments for the method invocation in ScVal array.
   *
   * @returns {Promise<ReadFromContractOutput>} The returned value of the simulated invocation
   * encoded as ScVal array.
   *
   * @description - Simulate an invocation of a contract method that does not alter the state of the contract.
   */
  public async readRaw({
    method,
    methodArgs,
  }: {
    method: string;
    methodArgs?: ScValLike[] | undefined;
  }): Promise<ReadFromContractOutput> {
    const contractId = this.getContractId();

    const operation = Operation.invokeContractFunction({
      function: method,
      contract: contractId,
      args: methodArgs?.map(toContractScVal) || [],
    });

    return await this.readPipe.run({ operations: [operation] });
  }
}
