import type { Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { ServerHello } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { HostBundleCoordinator } from "./host-bundle-coordinator.ts";
import type {
  HostAskAnswerController,
  HostAskMutationController,
  HostAutonomySessionRevocationController,
  HostBudgetUpdateController,
  HostGrantAskAnswerController,
  HostGrantCreationController,
  HostGrantExpiryController,
  HostGrantRevocationController,
  HostPrincipalReadController,
} from "./hrouter-group1.ts";
import type {
  HostAuthorizationPolicy,
  HostExecutionCancellationController,
  HostHealthProvider,
  HostTrustStore,
} from "./hrouter-misc.ts";
import type { BridgeRpcService } from "./bridge-rpc-service.ts";
import type { WorkRpcService } from "./work-service.ts";
import type { HarnessHostService } from "./harness-router-delegate.ts";
import type { HostObservationReader } from "./host-observation-reader.ts";

export interface HostRouterConfiguration {
  readonly serverHello: ServerHello;
  readonly repository: DurableSpaceLedgerRepository;
  readonly trustStore: HostTrustStore;
  readonly authorization: HostAuthorizationPolicy;
  readonly challenge: () => Uint8Array;
  readonly cursorKey: Uint8Array;
  readonly uid: (
    prefix:
      | "ses"
      | "spc"
      | "thr"
      | "dsp"
      | "call"
      | "trn"
      | "mem"
      | "art"
      | "trf"
      | "bgt"
      | "ask"
      | "grt"
      | "wrk"
      | "run"
      | "job",
  ) => string;
  readonly budgetControllerParticipantUid?: string;
  readonly voiceRoutingControllerParticipantUid?: string;
  /** Same catalogue as HarnessDescriptor.models; accepts only when every target supports this exact model and effort. */
  readonly admitDispatchModel?: (modelRef: string, targets: readonly Participant[], reasoningEffortRef?: string) => boolean;
  readonly clock?: () => Date;
  readonly healthProvider: HostHealthProvider;
  readonly executionCancellation?: HostExecutionCancellationController;
  readonly budgetUpdateController?: HostBudgetUpdateController;
  readonly askMutationController?: HostAskMutationController;
  readonly askAnswerController?: HostAskAnswerController;
  readonly grantAskAnswerController?: HostGrantAskAnswerController;
  readonly grantCreationController?: HostGrantCreationController;
  readonly grantExpiryController?: HostGrantExpiryController;
  readonly grantRevocationController?: HostGrantRevocationController;
  readonly autonomySessionRevocationController?:
    HostAutonomySessionRevocationController;
  readonly principalReadController?: HostPrincipalReadController;
  readonly bundleCoordinator?: HostBundleCoordinator;
  readonly bridgeService?: BridgeRpcService;
  readonly workService?: WorkRpcService;
  readonly harnessService?: HarnessHostService;
  readonly observationReader?: HostObservationReader;
  readonly artifactPolicy?: {
    readonly maxArtifactBytes: bigint;
    readonly quotaBytes?: bigint;
    readonly chunkSizeBytes: bigint;
    readonly transferLifetimeMilliseconds: number;
  };
}
