import { create } from "@bufbuild/protobuf";
import type {
  CreateBridgeRequest,
  DeleteBridgeRequest,
  ListBridgesRequest,
  PauseBridgeRequest,
  ResumeBridgeRequest,
  UpdateBridgeRequest,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { GetBridgeResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { DurableBridgeService } from "./durable-bridge-service.ts";
import type { BridgeActor, BridgeServiceLimits } from "./bridge-service-contracts.ts";

export class BridgeRpcService {
  readonly #storage: DurableBridgeService;

  constructor(storage: DurableBridgeService) { this.#storage = storage; }

  limits(): BridgeServiceLimits { return this.#storage.limits(); }

  createBridge(actor: BridgeActor, request: CreateBridgeRequest) {
    return this.#storage.createBridge(actor, request);
  }

  getBridge(actor: BridgeActor, request: { readonly bridgeUid: string }) {
    return create(GetBridgeResponseSchema, {
      bridge: this.#storage.getBridge(actor, request.bridgeUid),
    });
  }

  listBridges(actor: BridgeActor, request: ListBridgesRequest) {
    return this.#storage.listBridges(actor, request);
  }

  updateBridge(actor: BridgeActor, request: UpdateBridgeRequest) {
    return this.#storage.updateBridge(actor, request);
  }

  pauseBridge(actor: BridgeActor, request: PauseBridgeRequest) {
    return this.#storage.pauseBridge(actor, request);
  }

  resumeBridge(actor: BridgeActor, request: ResumeBridgeRequest) {
    return this.#storage.resumeBridge(actor, request);
  }

  deleteBridge(actor: BridgeActor, request: DeleteBridgeRequest) {
    return this.#storage.deleteBridge(actor, request);
  }
}
