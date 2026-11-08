import { type Pipe, pipe, type PipeContext, type Step, step } from "convee";
import { Server } from "stellar-sdk/rpc";
import type {
  ClassicTransactionInput,
  CreateClassicTransactionPipelineArgs,
} from "@/pipelines/classic-transaction/types.ts";
import * as ERROR from "@/pipelines/classic-transaction/error.ts";
import { ColibriError } from "@/error/index.ts";
import { assertRequiredArgs } from "@/common/assert/assert-args.ts";
import {
  envSignReqToSignEnvelope,
  inputToBuild,
  signEnvelopeToSendTransaction,
} from "@/pipelines/classic-transaction/connectors.ts";
import { buildToEnvelopeSigningRequirements } from "@/pipelines/shared/connectors/build-to-envelope-signing-req.ts";
import { assert } from "@/common/assert/assert.ts";
import {
  createBuildTransactionStep,
  createEnvelopeSigningRequirementsStep,
  createParseClassicTransactionOutcomeStep,
  createSendTransactionStep,
  createSignEnvelopeStep,
} from "@/steps/index.ts";
import { CLASSIC_TRANSACTION_INPUT_STEP_ID } from "@/pipelines/classic-transaction/connectors.ts";
import type {
  BuildTransactionInput,
  BuildTransactionOutput,
} from "@/processes/build-transaction/types.ts";
import type {
  EnvelopeSigningRequirementsInput,
  EnvelopeSigningRequirementsOutput,
} from "@/processes/envelope-signing-requirements/types.ts";
import type {
  SignEnvelopeInput,
  SignEnvelopeOutput,
} from "@/processes/sign-envelope/types.ts";
import type { SendTransactionInput } from "@/processes/send-transaction/types.ts";

/** Stable id of the classic transaction pipeline. */
export const CLASSIC_TRANSACTION_PIPELINE_ID = "ClassicTransactionPipeline";

type ClassicTransactionPipelineSteps = readonly [
  Step<
    [ClassicTransactionInput],
    ClassicTransactionInput,
    Error,
    typeof CLASSIC_TRANSACTION_INPUT_STEP_ID
  >,
  Step<
    [ClassicTransactionInput],
    BuildTransactionInput,
    Error,
    "classic-transaction-build-input"
  >,
  ReturnType<typeof createBuildTransactionStep>,
  Step<[BuildTransactionOutput], EnvelopeSigningRequirementsInput>,
  ReturnType<typeof createEnvelopeSigningRequirementsStep>,
  Step<EnvelopeSigningRequirementsOutput, SignEnvelopeInput>,
  ReturnType<typeof createSignEnvelopeStep>,
  Step<[SignEnvelopeOutput], SendTransactionInput>,
  ReturnType<typeof createSendTransactionStep>,
  ReturnType<typeof createParseClassicTransactionOutcomeStep>,
];

type ClassicTransactionPipelineRuntime = Pipe<
  ClassicTransactionPipelineSteps,
  Error,
  PipeContext<ClassicTransactionPipelineSteps>,
  typeof CLASSIC_TRANSACTION_PIPELINE_ID
>;

/**
 * Builds the classic transaction pipeline with fully inferred step types.
 */
const buildClassicTransactionPipeline = ({
  networkConfig,
  rpc,
}: CreateClassicTransactionPipelineArgs & {
  rpc: Server;
}): ClassicTransactionPipelineRuntime => {
  const inputStep = step(
    (input: ClassicTransactionInput) => input,
    { id: CLASSIC_TRANSACTION_INPUT_STEP_ID },
  );
  const buildInputStep = step(
    inputToBuild(rpc, networkConfig.networkPassphrase),
    { id: "classic-transaction-build-input" as const },
  );
  const connectSignEnvelopeToSend = signEnvelopeToSendTransaction(rpc);

  const BuildTransaction = createBuildTransactionStep();
  const EnvelopeSigningRequirements = createEnvelopeSigningRequirementsStep();
  const SignEnvelope = createSignEnvelopeStep();
  const SendTransaction = createSendTransactionStep();
  const ParseClassicTransactionOutcome =
    createParseClassicTransactionOutcomeStep();

  const pipelineSteps: ClassicTransactionPipelineSteps = [
    inputStep,
    buildInputStep,
    BuildTransaction,
    step(buildToEnvelopeSigningRequirements),
    EnvelopeSigningRequirements,
    envSignReqToSignEnvelope(),
    SignEnvelope,
    step(connectSignEnvelopeToSend),
    SendTransaction,
    ParseClassicTransactionOutcome,
  ];

  return pipe([...pipelineSteps], {
    id: CLASSIC_TRANSACTION_PIPELINE_ID,
  });
};

/**
 * Creates the classic transaction pipeline.
 *
 * @param args Pipeline dependencies and network configuration.
 * @returns Configured classic transaction pipeline.
 */
const createClassicTransactionPipeline = ({
  networkConfig,
  rpc,
}: CreateClassicTransactionPipelineArgs): ReturnType<
  typeof buildClassicTransactionPipeline
> => {
  try {
    assertRequiredArgs(
      {
        networkConfig,
        networkPassphrase: networkConfig && networkConfig.networkPassphrase,
      },
      (argName: string) => new ERROR.MISSING_ARG(argName),
    );

    rpc ??= networkConfig.rpcConnection?.server;
    if (!rpc) {
      assert(
        networkConfig && networkConfig.rpcUrl,
        new ERROR.MISSING_RPC_URL(),
      );
      rpc = new Server(networkConfig.rpcUrl!, {
        allowHttp: networkConfig.allowHttp ?? false,
      });
    }
    return buildClassicTransactionPipeline({ networkConfig, rpc });
  } catch (error) {
    if (error instanceof ColibriError) {
      throw error;
    }
    throw new ERROR.UNEXPECTED_ERROR(error as Error);
  }
};

export { createClassicTransactionPipeline };
/** Runtime type returned by {@link createClassicTransactionPipeline}. */
export type ClassicTransactionPipeline = ReturnType<
  typeof createClassicTransactionPipeline
>;
/** Constructor-time plugins for clients owning a classic transaction pipeline. */
export type ClassicTransactionPipelinePlugins = {
  /** Attached to the existing callable binding, in the supplied order. */
  transactionPipe?: readonly Parameters<ClassicTransactionPipeline["use"]>[0][];
};
export { ERROR_PIPE_CLTX } from "@/pipelines/classic-transaction/error.ts";
