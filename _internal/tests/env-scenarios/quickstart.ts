import {
  type LocalSigner,
  NetworkConfig,
  sendTransaction,
} from "@colibri/core";
import {
  type Container,
  type DockerClient,
  NetworkEnv,
  QuickstartServices,
  QuickstartStorageModes,
  ResourceLimits,
  StellarTestLedger,
} from "@colibri/test-tooling";
import {
  Address,
  hash,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Server } from "stellar-sdk/rpc";
import type {
  AccountRequest,
  AccountState,
  ProviderFactory,
} from "colibri-internal/tests/env-scenarios/types.ts";
import {
  QuickstartExecTransport,
  QuickstartRpcFacade,
  QuickstartRunBudget,
  type QuickstartTransportBudget,
} from "colibri-internal/tests/env-scenarios/quickstart-transport.ts";

const standalonePassphrase = "Standalone Network ; February 2017";
const services = [
  QuickstartServices.CORE,
  QuickstartServices.HORIZON,
  QuickstartServices.RPC,
] as const;
const ownerLabel = "colibri.env-scenarios.owner";
const sha256Id = /^sha256:[a-f0-9]{64}$/;

/** An explicit, already-cached official image; neither tags nor implicit pulls are accepted. */
export interface QuickstartImagePin {
  imageId: string;
  repositoryDigest: string;
  os: "linux";
  architecture: "arm64" | "amd64";
  protocol: 28 | 29;
}

/** A declared test bootstrap: preserve /start and omit only its explicit Friendbot start. */
export interface QuickstartBootstrapFixture {
  kind: "omit-friendbot-start";
  originalStartSha256: string;
  derivedStartSha256: string;
  friendbotSupervisorSha256: string;
}

/** Setup observations retained by the caller alongside the shared scenario result. */
export interface QuickstartSetupEvidence {
  stage:
    | "image"
    | "network"
    | "container"
    | "rpc-network"
    | "ready"
    | "account"
    | "configuration"
    | "transport"
    | "readiness"
    | "cleanup";
  facts: Record<string, unknown>;
}

/** Explicit local setup only. Constructing the factory does not contact Docker. */
export interface QuickstartScenarioOptions {
  dockerSocketPath: string;
  /** Already installed Docker CLI; executed directly with an argument vector. */
  dockerExecutable: string;
  image: QuickstartImagePin;
  /** Use a declared stock Quickstart profile; the adapter never raises limits. */
  limits: ResourceLimits.DEFAULT | ResourceLimits.TESTNET;
  /** Distinguishes a completed declared preset from a healthy RPC on genesis. */
  expectedMaxContractSizeBytes: number;
  /** Includes funding and all shared-client sends through the owned facade. */
  budget: Readonly<QuickstartTransportBudget>;
  /** Optional source-pinned test bootstrap; this is not unmodified stock-startup evidence. */
  bootstrap?: Readonly<QuickstartBootstrapFixture>;
  /** Caller-owned synthetic standalone-root signer, used only for fixture account creation. */
  fundingSigner: LocalSigner;
  /** Synchronous observation sink; no secrets are passed to it. */
  record?: (event: QuickstartSetupEvidence) => void;
}

/** These controls are absent from the public Quickstart harness, not silently emulated. */
export const quickstartScenarioLimits = Object.freeze({
  accountSequence:
    "Canonical account birth sequence; replay the observed baseline on Env",
  ledgerClock: "Autonomous Core closes; no public manual sequence/time control",
  configuration:
    "Read actual ConfigSetting XDR; only the declared startup resource profile is configurable here",
  archive:
    "Real Core expiry/archive/restore through transactions; no archive injection or accelerated eviction control",
  reset: "A fresh ephemeral container per scenario; no snapshot/rollback API",
  protocol:
    "Verify the pinned image's running protocol; no automatic upgrade or image substitution",
  fees:
    "Observed canonical fees; parity requires the same captured configuration, resources and rent interval",
});

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Quickstart scenario: ${message}`);
}

function notFound(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "statusCode" in cause &&
    cause.statusCode === 404;
}

async function absent(inspect: () => Promise<unknown>): Promise<boolean> {
  try {
    await inspect();
    return false;
  } catch (cause) {
    if (notFound(cause)) return true;
    throw cause;
  }
}

function validateOptions(options: QuickstartScenarioOptions): void {
  requireValue(
    options.dockerExecutable.startsWith("/") &&
      !options.dockerExecutable.includes("\0"),
    "an explicit absolute Docker executable is required",
  );
  requireValue(
    Number.isSafeInteger(options.expectedMaxContractSizeBytes) &&
      options.expectedMaxContractSizeBytes > 0,
    "an expected declared-profile maximum contract size is required",
  );
  requireValue(
    options.dockerSocketPath.startsWith("/") &&
      !options.dockerSocketPath.includes("\0"),
    "an explicit absolute local Docker socket is required",
  );
  requireValue(
    sha256Id.test(options.image.imageId),
    "imageId must be a complete lowercase sha256 image identity",
  );
  requireValue(
    /^stellar\/quickstart@sha256:[a-f0-9]{64}$/.test(
      options.image.repositoryDigest,
    ),
    "an exact stellar/quickstart repository digest is required",
  );
  requireValue(
    options.image.os === "linux" &&
      ["arm64", "amd64"].includes(options.image.architecture),
    "the expected image platform must be explicit",
  );
  requireValue(
    options.image.protocol === 28 || options.image.protocol === 29,
    "only the shared suite's protocol28/29 profiles are supported",
  );
  requireValue(
    options.limits === ResourceLimits.DEFAULT ||
      options.limits === ResourceLimits.TESTNET,
    "declare a default or testnet resource profile; unlimited is unsupported",
  );
  if (options.bootstrap) {
    requireValue(
      options.bootstrap.kind === "omit-friendbot-start" &&
        options.limits === ResourceLimits.DEFAULT &&
        [
          options.bootstrap.originalStartSha256,
          options.bootstrap.derivedStartSha256,
          options.bootstrap.friendbotSupervisorSha256,
        ].every((value) => /^[a-f0-9]{64}$/.test(value)),
      "the declared no-Friendbot bootstrap requires default limits and exact source hashes",
    );
  }
  const root = Keypair.fromRawEd25519Seed(
    hash(new TextEncoder().encode(standalonePassphrase)),
  ).publicKey();
  requireValue(
    options.fundingSigner.publicKey() === root,
    "fundingSigner must be the explicit synthetic standalone root fixture",
  );
}

function verifyLoopback(urlText: string): void {
  const url = new URL(urlText);
  requireValue(
    url.protocol === "http:" && url.hostname === "127.0.0.1" &&
      Number(url.port) > 0 && url.username === "" && url.password === "" &&
      url.search === "" && url.hash === "",
    "only the owned loopback HTTP services are allowed",
  );
}

function bootstrapEntrypoint(
  fixture: Readonly<QuickstartBootstrapFixture>,
): string[] {
  // Hash fields are validated lowercase hex. No user script, mount, pull or original-file edit.
  const script = [
    "set -eu",
    `printf '%s  /start\\n' '${fixture.originalStartSha256}' | /usr/bin/sha256sum --check --status -`,
    `printf '%s  /opt/stellar-default/local/supervisor/etc/supervisord.conf.d/friendbot.conf\\n' '${fixture.friendbotSupervisorSha256}' | /usr/bin/sha256sum --check --status -`,
    "/usr/bin/sed 's/^      supervisorctl start friendbot$/      : # Colibri fixture: Friendbot startup disabled/' /start > /tmp/colibri-start-without-friendbot",
    `printf '%s  /tmp/colibri-start-without-friendbot\\n' '${fixture.derivedStartSha256}' | /usr/bin/sha256sum --check --status -`,
    'exec /bin/bash /tmp/colibri-start-without-friendbot "$@"',
  ].join("\n");
  return ["/bin/bash", "-c", script, "colibri-omit-friendbot-start"];
}

/** Infrastructure hooks retain the public harness's startup/readiness/disposal flow. */
class PinnedLocalLedger
  extends StellarTestLedger<NetworkEnv.LOCAL, typeof services> {
  private isolatedNetwork: ReturnType<DockerClient["getNetwork"]> | undefined;
  private ownedContainer: Container | undefined;
  private readonly token: string;
  private facade: QuickstartRpcFacade | undefined;
  private transport: QuickstartExecTransport | undefined;
  private disposing: Promise<void> | undefined;

  constructor(
    private readonly options: QuickstartScenarioOptions,
    name: string,
    token: string,
    private readonly budget: QuickstartRunBudget,
    private readonly worldExpiresAt: number,
  ) {
    super({
      containerName: name,
      containerImageName: "sha256",
      containerImageVersion: options.image.imageId.slice("sha256:".length),
      dockerSocketPath: options.dockerSocketPath,
      network: NetworkEnv.LOCAL,
      limits: options.limits,
      enabledServices: services,
      storage: { mode: QuickstartStorageModes.EPHEMERAL },
      useRunningLedger: false,
      emitContainerLogs: false,
      logLevel: "error",
    });
    this.token = token;
  }

  /** Never let a name collision trigger the harness's replace-existing behavior. */
  protected override async findNamedContainer() {
    const existing = await super.findNamedContainer();
    requireValue(
      !existing,
      `refusing to replace existing container ${this.containerName}`,
    );
    return undefined;
  }

  protected override pullContainerImage(): Promise<void> {
    return Promise.reject(
      new Error("Quickstart scenario: image pulls are prohibited"),
    );
  }

  protected override async createContainer(): Promise<Container> {
    requireValue(
      this.isolatedNetwork,
      "owned internal network must exist before container creation",
    );
    // The five stock flags match StellarTestLedger's LOCAL command construction.
    // Transport reaches container-local RPC via exec; no container port is published.
    const container = await this.getDockerClient().createContainer({
      name: this.containerName,
      Image: this.fullContainerImageName,
      ...(this.options.bootstrap
        ? { Entrypoint: bootstrapEntrypoint(this.options.bootstrap) }
        : {}),
      Cmd: [
        "--local",
        "--limits",
        this.options.limits,
        "--protocol-version",
        String(this.options.image.protocol),
        "--enable",
        services.join(","),
      ],
      Labels: { [ownerLabel]: this.token },
      ExposedPorts: { "8000/tcp": {} },
      HostConfig: {
        NetworkMode: this.isolatedNetwork.id,
        PublishAllPorts: false,
      },
    });
    this.ownedContainer = container;
    this.options.record?.({
      stage: "container",
      facts: {
        id: container.id,
        name: this.containerName,
        ownerToken: this.token,
      },
    });
    return container;
  }

  protected override async waitUntilReady(containerId: string): Promise<void> {
    const info = await this.getContainer().inspect();
    requireValue(
      info.Image === this.options.image.imageId &&
        info.Config.Labels?.[ownerLabel] === this.token,
      "refusing exec against an unowned or unpinned container",
    );
    this.transport = new QuickstartExecTransport({
      dockerExecutable: this.options.dockerExecutable,
      dockerSocketPath: this.options.dockerSocketPath,
      containerId,
      worldExpiresAt: this.worldExpiresAt,
      budget: this.budget,
      record: (event) =>
        this.options.record?.({ stage: "transport", facts: { ...event } }),
    });
    this.facade = new QuickstartRpcFacade(
      this.transport,
      this.options.budget.requestTimeoutMs,
    );
    const rpc = this.rpc();
    const deadline = Math.min(
      this.worldExpiresAt,
      Date.now() + this.options.budget.startupTimeoutMs,
    );
    let lastObservation: unknown;
    let attempts = 0;
    while (Date.now() < deadline) {
      attempts++;
      try {
        const health = await rpc.getHealth();
        const network = await rpc.getNetwork();
        const setting = await rpc.getLedgerEntries(
          configurationKey(
            xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
          ),
        );
        const entry = setting.entries[0]?.val;
        const maximum = entry?.type === "configSetting" &&
            entry.value.type === "configSettingContractMaxSizeBytes"
          ? entry.value.value
          : undefined;
        lastObservation = {
          health,
          network,
          maximum,
          ledger: setting.latestLedger,
        };
        this.options.record?.({
          stage: "readiness",
          facts: { attempts, observation: lastObservation },
        });
        if (
          health.status === "healthy" &&
          network.passphrase === standalonePassphrase &&
          Number(network.protocolVersion) === this.options.image.protocol &&
          maximum === this.options.expectedMaxContractSizeBytes
        ) return;
      } catch (cause) {
        lastObservation = String(cause);
        this.options.record?.({
          stage: "readiness",
          facts: { attempts, cause: lastObservation },
        });
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(5000, remaining))
        );
      }
    }
    throw new Error(
      `Quickstart scenario: declared protocol/configuration readiness deadline exceeded: ${
        JSON.stringify(lastObservation)
      }`,
    );
  }

  rpcUrl(): string {
    requireValue(this.facade, "owned RPC facade is unavailable");
    return this.facade.rpcUrl;
  }

  rpc(): Server {
    return new Server(this.rpcUrl(), {
      allowHttp: true,
      timeout: this.options.budget.requestTimeoutMs / 1000,
    });
  }

  async prepare(): Promise<void> {
    const pin = this.options.image;
    const actual = await this.getDockerClient().getImage(pin.imageId).inspect();
    requireValue(
      actual.Id === pin.imageId &&
        actual.RepoDigests?.includes(pin.repositoryDigest),
      "cached image identity/digest does not match the supplied pin",
    );
    requireValue(
      actual.Os === pin.os && actual.Architecture === pin.architecture,
      "cached image platform does not match the supplied pin",
    );
    this.options.record?.({
      stage: "image",
      facts: {
        imageId: actual.Id,
        repositoryDigests: actual.RepoDigests,
        os: actual.Os,
        architecture: actual.Architecture,
        pulls: 0,
      },
    });
    this.isolatedNetwork = await this.getDockerClient().createNetwork({
      Name: `${this.containerName}-isolated`,
      Driver: "bridge",
      Internal: true,
      Labels: { [ownerLabel]: this.token },
    });
    const network = await this.isolatedNetwork.inspect();
    requireValue(
      network.Internal === true && network.Driver === "bridge" &&
        network.Labels?.[ownerLabel] === this.token,
      "Docker did not create the requested private internal network",
    );
    this.options.record?.({
      stage: "network",
      facts: {
        id: network.Id,
        name: network.Name,
        internal: network.Internal,
        ownerToken: this.token,
      },
    });
    await this.start(true);
    const container = await this.getContainer().inspect();
    requireValue(
      container.Image === pin.imageId &&
        container.Config.Labels?.[ownerLabel] === this.token,
      "running container image/ownership does not match the prepared fixture",
    );
    const ports: { port: string; hostIp: string }[] = [];
    for (
      const [port, bindings] of Object.entries(
        container.NetworkSettings.Ports ?? {},
      )
    ) {
      if (bindings === null) continue;
      requireValue(
        Array.isArray(bindings),
        "Docker returned invalid port bindings",
      );
      for (const binding of bindings) {
        requireValue(
          binding !== null && typeof binding === "object" &&
            typeof binding.HostIp === "string",
          "Docker returned an invalid bound host address",
        );
        ports.push({ port, hostIp: binding.HostIp });
      }
    }
    requireValue(
      ports.length === 0,
      "container unexpectedly publishes a service port",
    );
    requireValue(
      Object.keys(container.NetworkSettings.Networks).length === 1 &&
        container.HostConfig.NetworkMode === this.isolatedNetwork.id,
      "container is attached outside the owned network",
    );
  }

  /** Remove only resources created by this instance, including partial startup. */
  async disposeOwned(): Promise<void> {
    if (this.disposing) return await this.disposing;
    this.disposing = this.disposeResources();
    try {
      await this.disposing;
    } finally {
      this.disposing = undefined;
    }
  }

  private async disposeResources(): Promise<void> {
    const failures: unknown[] = [];
    try {
      if (this.facade) await this.facade.close();
      else if (this.transport) await this.transport.close();
      this.facade = undefined;
      this.transport = undefined;
    } catch (cause) {
      failures.push(cause);
    }
    const id = this.ownedContainer?.id;
    if (this.ownedContainer) {
      try {
        if (!await absent(() => this.ownedContainer!.inspect())) {
          if (this.container) await this.destroy();
          else await this.removeContainerById(this.ownedContainer.id);
        }
        requireValue(
          await absent(() => this.ownedContainer!.inspect()),
          "owned container still exists after disposal",
        );
        this.ownedContainer = undefined;
      } catch (cause) {
        failures.push(cause);
      }
    }
    const networkId = this.isolatedNetwork?.id;
    if (this.isolatedNetwork) {
      try {
        if (!await absent(() => this.isolatedNetwork!.inspect())) {
          await this.isolatedNetwork.remove();
        }
        requireValue(
          await absent(() => this.isolatedNetwork!.inspect()),
          "owned network still exists after disposal",
        );
        this.isolatedNetwork = undefined;
      } catch (cause) {
        failures.push(cause);
      }
    }
    try {
      if (!this.ownedContainer && !this.isolatedNetwork && !this.facade) {
        this.budget.closeWorld();
      }
      this.options.record?.({
        stage: "cleanup",
        facts: {
          containerId: id ?? null,
          networkId: networkId ?? null,
          containerAbsent: !this.ownedContainer,
          networkAbsent: !this.isolatedNetwork,
          facadeClosed: !this.facade,
          budget: this.budget.snapshot(),
        },
      });
    } catch (cause) {
      failures.push(cause);
    }
    if (failures.length) {
      throw new AggregateError(
        failures,
        "Quickstart scenario cleanup did not complete",
      );
    }
  }
}

function configurationKey(configSettingId: xdr.ConfigSettingId): xdr.LedgerKey {
  return xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({ configSettingId }),
  );
}

const capturedSettingIds = [
  xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
  xdr.ConfigSettingId.configSettingContractComputeV0,
  xdr.ConfigSettingId.configSettingContractLedgerCostV0,
  xdr.ConfigSettingId.configSettingContractLedgerCostExtV0,
  xdr.ConfigSettingId.configSettingContractHistoricalDataV0,
  xdr.ConfigSettingId.configSettingContractEventsV0,
  xdr.ConfigSettingId.configSettingContractBandwidthV0,
  xdr.ConfigSettingId.configSettingStateArchival,
  xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions,
  xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes,
  xdr.ConfigSettingId.configSettingLiveSorobanStateSizeWindow,
  xdr.ConfigSettingId.configSettingContractDataKeySizeBytes,
  xdr.ConfigSettingId.configSettingContractDataEntrySizeBytes,
];

function accountKey(address: string): xdr.LedgerKey {
  const value = Address.fromString(address).toScAddress();
  requireValue(
    value.type === "scAddressTypeAccount",
    "fixture account must be an account address",
  );
  return xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: value.value }),
  );
}

function startingBalance(stroops: bigint): string {
  requireValue(
    typeof stroops === "bigint" && stroops > 0n &&
      stroops <= 9223372036854775807n,
    "fixture balance must be a positive signed64 stroop amount",
  );
  return `${stroops / 10000000n}.${
    (stroops % 10000000n).toString().padStart(7, "0")
  }`;
}

/**
 * Start a new pinned, isolated LOCAL ledger for each shared scenario.
 *
 * The caller must separately authorize running this factory. No daemon startup,
 * image download, protocol upgrade, clock manipulation or implicit target signer
 * is provided. The caller retains ownership of fundingSigner and must destroy it.
 */
export function createQuickstartProviderFactory(
  input: QuickstartScenarioOptions,
): ProviderFactory {
  validateOptions(input);
  const options = {
    ...input,
    image: Object.freeze({ ...input.image }),
    budget: Object.freeze({ ...input.budget }),
    bootstrap: input.bootstrap
      ? Object.freeze({ ...input.bootstrap })
      : undefined,
  };
  const budget = new QuickstartRunBudget(options.budget);
  return async (id) => {
    const worldExpiresAt = budget.openWorld();
    const token = crypto.randomUUID();
    const ledger = new PinnedLocalLedger(
      options,
      `colibri-env-scenario-${id.toLowerCase()}-${token}`,
      token,
      budget,
      worldExpiresAt,
    );
    try {
      await ledger.prepare();
      const details = {
        networkPassphrase: standalonePassphrase,
        rpcUrl: ledger.rpcUrl(),
        allowHttp: true,
      };
      verifyLoopback(details.rpcUrl);
      const rpc = ledger.rpc();
      const network = await rpc.getNetwork();
      const version = await rpc.getVersionInfo();
      options.record?.({
        stage: "rpc-network",
        facts: {
          scenario: id,
          containerId: ledger.containerId,
          network,
          version,
          expectedProtocol: options.image.protocol,
          details,
        },
      });
      requireValue(
        network.passphrase === standalonePassphrase &&
          String(network.protocolVersion) === String(options.image.protocol),
        "RPC network/protocol does not match the explicit local image pin",
      );
      options.record?.({
        stage: "ready",
        facts: {
          scenario: id,
          containerId: ledger.containerId,
          network,
          version,
          limits: options.limits,
          bootstrap: options.bootstrap ?? "unmodified stock startup",
          details,
          capabilities: quickstartScenarioLimits,
        },
      });
      const registered = new Set<string>();
      let disposed = false;
      let registering = false;
      const assertOpen = () =>
        requireValue(!disposed, "provider has been disposed");
      return {
        identity: {
          kind: "quickstart",
          name: `quickstart-${options.image.protocol}-${id}`,
          protocol: options.image.protocol,
          networkPassphrase: standalonePassphrase,
          engineOrImage: options.image.imageId,
        },
        networkConfig: NetworkConfig.CustomNet(details),
        async registerAccount(request: AccountRequest): Promise<AccountState> {
          assertOpen();
          requireValue(!registering, "fixture registration must be sequential");
          requireValue(
            StrKey.isValidEd25519PublicKey(request.address) &&
              !registered.has(request.address),
            "fixture account must be a distinct valid public address",
          );
          requireValue(
            request.sequence === undefined,
            "canonical account birth sequence cannot be assigned; replay the returned baseline on Env",
          );
          const amount = startingBalance(request.balanceStroops);
          registering = true;
          try {
            const key = accountKey(request.address);
            requireValue(
              (await rpc.getLedgerEntries(key)).entries.length === 0,
              "fixture account already exists; no implicit top-up or reset",
            );
            const source = await rpc.getAccount(
              options.fundingSigner.publicKey(),
            );
            const transaction = new TransactionBuilder(source, {
              fee: "100",
              networkPassphrase: standalonePassphrase,
            })
              .addOperation(
                Operation.createAccount({
                  destination: request.address,
                  startingBalance: amount,
                }),
              ).setTimeout(0).build();
            options.fundingSigner.signTransaction(transaction);
            const result = await sendTransaction({
              transaction,
              rpc,
              options: { waitIntervalInMs: 250, timeoutInSeconds: 30 },
            });
            const response = await rpc.getLedgerEntries(key);
            const entry = response.entries[0]?.val;
            requireValue(
              response.entries.length === 1 && entry?.type === "account",
              "funded account was not visible in RPC after inclusion",
            );
            requireValue(
              entry.value.balance === request.balanceStroops,
              "actual funded balance differs from the requested fixture balance",
            );
            const state = {
              address: request.address,
              balanceStroops: entry.value.balance,
              sequence: entry.value.seqNum,
            };
            registered.add(request.address);
            options.record?.({
              stage: "account",
              facts: {
                address: state.address,
                balanceStroops: state.balanceStroops.toString(),
                sequence: state.sequence.toString(),
                hash: result.hash,
                ledger: result.ledger,
                envelopeXdr: result.response.envelopeXdr.toXDR("base64"),
                resultXdr: result.response.resultXdr.toXDR("base64"),
                metadataXdr: result.response.resultMetaXdr.toXDR("base64"),
              },
            });
            return state;
          } finally {
            registering = false;
          }
        },
        async prepareConfigurationRead() {
          assertOpen();
          const key = xdr.LedgerKey.configSetting(
            new xdr.LedgerKeyConfigSetting({
              configSettingId:
                xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
            }),
          );
          const response = await rpc.getLedgerEntries(key);
          const entry = response.entries[0]?.val;
          requireValue(
            response.entries.length === 1 && entry?.type === "configSetting" &&
              entry.value.type === "configSettingContractMaxSizeBytes",
            "RPC did not return the requested actual ConfigSetting entry",
          );
          const entryXdr = entry.toXDR("base64");
          options.record?.({
            stage: "configuration",
            facts: {
              id: "configSettingContractMaxSizeBytes",
              latestLedger: response.latestLedger,
              entryXdr,
              value: entry.value.value,
            },
          });
          return { id: "configSettingContractMaxSizeBytes" as const, entryXdr };
        },
        async capturedConfiguration() {
          assertOpen();
          const response = await rpc.getLedgerEntries(
            ...capturedSettingIds.map(configurationKey),
          );
          requireValue(
            response.entries.length === capturedSettingIds.length,
            "actual configuration capture is incomplete",
          );
          const entriesXdr = capturedSettingIds.map((id) => {
            const entry = response.entries.find((entry) =>
              entry.val.type === "configSetting" &&
              entry.val.value.type === id.name
            )?.val;
            requireValue(
              entry?.type === "configSetting",
              `actual configuration is missing ${id.name}`,
            );
            return entry.value.toXDR("base64");
          });
          const captured = {
            entriesXdr,
            provenance: {
              label:
                `Quickstart LOCAL/${options.limits} protocol${options.image.protocol}`,
              source: options.image.repositoryDigest,
              ledger: response.latestLedger,
            },
          };
          options.record?.({ stage: "configuration", facts: captured });
          return captured;
        },
        async dispose() {
          if (disposed) return;
          requireValue(
            !registering,
            "await fixture registration before disposal",
          );
          await ledger.disposeOwned();
          disposed = true;
        },
      };
    } catch (cause) {
      try {
        await ledger.disposeOwned();
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          "Quickstart scenario startup failed and cleanup was incomplete",
        );
      }
      throw cause;
    }
  };
}
