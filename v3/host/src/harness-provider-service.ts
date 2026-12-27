import { HarnessDescriptorSchema, type HarnessDescriptor } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { validUid } from "./host-router-support.ts";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { clone, create } from "@bufbuild/protobuf";
import {
  ListHarnessesRequestSchema,
  ListHarnessesResponseSchema,
  type BeginHarnessAuthenticationRequest,
  type BeginHarnessAuthenticationResponse,
  type CancelHarnessAuthenticationRequest,
  type CancelHarnessAuthenticationResponse,
  type ListHarnessesRequest,
  type ListHarnessesResponse,
  type ProbeHarnessRequest,
  type ProbeHarnessResponse,
  type SetHarnessAccountSourceRequest,
  type SetHarnessAccountSourceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import type { CodexEnrollmentViewer } from "../../shared/ts/codex-enrollment-state.ts";
import type { HarnessEnrollmentLifecycleRuntime } from "./harness-enrollment-lifecycle.ts";
import { HarnessServiceRuntimeError } from "./harness-service-runtime.ts";
import type { HarnessHostService } from "./harness-router-delegate.ts";

type Viewer = CodexEnrollmentViewer & { readonly clientUid?: string };
type ProviderService = Pick<HarnessHostService,
  "isRecovered" | "listHarnesses" | "probeHarness" |
  "beginHarnessAuthentication" | "cancelHarnessAuthentication"> &
  Partial<Pick<HarnessHostService, "setHarnessAccountSource">> &
  HarnessEnrollmentLifecycleRuntime & Pick<HarnessHostService, "supportsModel">;

const CURSOR_VERSION = 1;

/** Public provider-neutral HarnessService facade. Recovery is owned by its callers. */
export class HarnessProviderService implements HarnessHostService {
  readonly #providers: readonly [string, ProviderService][];
  readonly #targetAgentUids: ReadonlyMap<string, readonly string[]>;
  readonly #cursorKey = randomBytes(32);
  readonly #inFlight = new Set<Promise<unknown>>();
  readonly #idleWaiters = new Set<() => void>();
  #accepting = true;

  constructor(providers: ReadonlyMap<string, ProviderService>, targetAgentUids: ReadonlyMap<string, readonly string[]> = new Map()) {
    if (providers.size === 0) throw new TypeError("at least one harness provider is required");
    this.#providers = Array.from(providers.entries());
    for (const [ref, uids] of targetAgentUids) {
      if (!providers.has(ref) || new Set(uids).size !== uids.length || uids.some(uid => !validUid(uid, "agt")))
        throw new TypeError("invalid provider target mapping");
    }
    this.#targetAgentUids = new Map([...targetAgentUids].map(([ref, uids]) => [ref, [...uids]]));
  }

  isRecovered(): boolean {
    return this.#providers.every(([, provider]) => provider.isRecovered());
  }

  listHarnesses(request: ListHarnessesRequest, viewer: Viewer): ListHarnessesResponse {
    this.#requireRecovered();
    if (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 0xffffffff) {
      throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
    }
    const offset = request.cursor === undefined ? 0 : this.#decodeCursor(request.cursor, viewer);
    const descriptors = this.#providers.map(([ref, provider]) => {
      const response = provider.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1 }), viewer);
      const descriptor = response.harnesses.length === 1 ? response.harnesses[0] : undefined;
      if (descriptor === undefined || descriptor.harnessRef !== ref || response.nextCursor !== undefined) {
        throw new HarnessServiceRuntimeError("UNAVAILABLE");
      }
      return this.#descriptor(descriptor);
    });
    const page = descriptors.slice(offset, offset + request.limit);
    const nextOffset = offset + page.length;
    return create(ListHarnessesResponseSchema, {
      harnesses: page,
      ...(nextOffset < descriptors.length ? { nextCursor: this.#encodeCursor(nextOffset, viewer) } : {}),
    });
  }

  supportsModel(harnessRef: string, modelRef: string): boolean {
    if (!this.#accepting || !this.isRecovered()) return false;
    return this.#providers.find(([ref]) => ref === harnessRef)?.[1].supportsModel?.(harnessRef, modelRef) === true;
  }

  probeHarness(request: ProbeHarnessRequest, viewer: Viewer): Promise<ProbeHarnessResponse> {
    return this.#track(async () => {
      const response = await this.#provider(request.harnessRef).probeHarness(request, viewer);
      return { ...response, ...(response.harness === undefined ? {} : { harness: this.#descriptor(response.harness) }) };
    });
  }

  beginHarnessAuthentication(
    request: BeginHarnessAuthenticationRequest,
    viewer: Viewer,
  ): Promise<BeginHarnessAuthenticationResponse> {
    return this.#track(() => this.#provider(request.harnessRef).beginHarnessAuthentication(request, viewer));
  }

  cancelHarnessAuthentication(
    request: CancelHarnessAuthenticationRequest,
    viewer: Viewer,
  ): Promise<CancelHarnessAuthenticationResponse> {
    return this.#track(async () => {
      const response = await this.#provider(request.harnessRef).cancelHarnessAuthentication(request, viewer);
      return { ...response, ...(response.harness === undefined ? {} : { harness: this.#descriptor(response.harness) }) };
    });
  }

  setHarnessAccountSource(
    request: SetHarnessAccountSourceRequest,
    viewer: Viewer,
  ): Promise<SetHarnessAccountSourceResponse> {
    return this.#track(async () => {
      const operation = this.#provider(request.harnessRef).setHarnessAccountSource;
      if (operation === undefined) throw new HarnessServiceRuntimeError("UNAVAILABLE");
      const response = await operation(request, viewer);
      return { ...response, ...(response.harness === undefined ? {} : { harness: this.#descriptor(response.harness) }) };
    });
  }

  /** Stop accepting new public operations while allowing already admitted work to settle. */
  stopAccepting(): void { this.#accepting = false; }

  /** Resolves after every admitted async operation, including rejected operations, settles. */
  whenIdle(): Promise<void> {
    if (this.#inFlight.size === 0) return Promise.resolve();
    return new Promise((resolve) => { this.#idleWaiters.add(resolve); });
  }

  adoptGoverningGrantCutoff(grantUid: string): void {
    let failure: { error: unknown } | undefined;
    for (const [, provider] of this.#providers) {
      try { provider.adoptGoverningGrantCutoff(grantUid); }
      catch (error) { failure ??= { error }; }
    }
    if (failure !== undefined) throw failure.error;
  }

  async handleGoverningGrantRevoked(grantUid: string): Promise<boolean> {
    return this.#track(() => this.#dispatchLifecycle((provider) => provider.handleGoverningGrantRevoked(grantUid)), false);
  }

  async handleGoverningGrantExpired(grantUid: string): Promise<boolean> {
    return this.#track(() => this.#dispatchLifecycle((provider) => provider.handleGoverningGrantExpired(grantUid)), false);
  }

  async expireDueFlow(): Promise<boolean> {
    return this.#track(() => this.#dispatchLifecycle((provider) => provider.expireDueFlow()), false);
  }

  nextExpiryDeadlineMilliseconds(): number | undefined {
    this.#requireRecovered();
    let earliest: number | undefined;
    for (const [, provider] of this.#providers) {
      const deadline = provider.nextExpiryDeadlineMilliseconds();
      if (deadline !== undefined && (earliest === undefined || deadline < earliest)) earliest = deadline;
    }
    return earliest;
  }

  #descriptor(value: HarnessDescriptor): HarnessDescriptor {
    return create(HarnessDescriptorSchema, { ...clone(HarnessDescriptorSchema, value),
      targetAgentUids: [...(this.#targetAgentUids.get(value.harnessRef) ?? [])] });
  }

  #provider(harnessRef: string): ProviderService {
    const provider = this.#providers.find(([ref]) => ref === harnessRef)?.[1];
    if (provider === undefined) throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
    this.#requireRecovered();
    return provider;
  }

  #requireRecovered(): void {
    if (!this.isRecovered()) throw new HarnessServiceRuntimeError("RECOVERY_REQUIRED");
  }

  #track<T>(operation: () => Promise<T>, requireAccepting = true): Promise<T> {
    if (requireAccepting && !this.#accepting) {
      return Promise.reject(new HarnessServiceRuntimeError("UNAVAILABLE"));
    }
    let tracked!: Promise<T>;
    tracked = Promise.resolve().then(operation);
    this.#inFlight.add(tracked);
    void tracked.then(
      () => this.#finish(tracked),
      () => this.#finish(tracked),
    );
    return tracked;
  }

  #finish(operation: Promise<unknown>): void {
    this.#inFlight.delete(operation);
    if (this.#inFlight.size !== 0) return;
    for (const resolve of this.#idleWaiters) resolve();
    this.#idleWaiters.clear();
  }

  async #dispatchLifecycle(operation: (provider: ProviderService) => Promise<boolean>): Promise<boolean> {
    this.#requireRecovered();
    let changed = false;
    let failure: { error: unknown } | undefined;
    for (const [, provider] of this.#providers) {
      try { changed = (await operation(provider)) || changed; }
      catch (error) { failure ??= { error }; }
    }
    if (failure !== undefined) throw failure.error;
    return changed;
  }

  #encodeCursor(offset: number, viewer: Viewer): string {
    const payload = JSON.stringify({
      v: CURSOR_VERSION,
      o: offset,
      p: viewer.principalUid,
      s: viewer.sessionUid,
      c: viewer.clientUid ?? null,
      r: this.#providers.map(([ref]) => ref),
    });
    const body = Buffer.from(payload, "utf8").toString("base64url");
    const mac = createHmac("sha256", this.#cursorKey).update(body).digest("base64url");
    return `${body}.${mac}`;
  }

  #decodeCursor(cursor: string, viewer: Viewer): number {
    try {
      if (cursor.length === 0 || cursor.length > 4096) throw new Error();
      const [body, encodedMac, extra] = cursor.split(".");
      if (body === undefined || encodedMac === undefined || extra !== undefined) throw new Error();
      if (!isCanonicalBase64Url(body) || !isCanonicalBase64Url(encodedMac)) throw new Error();
      const expected = createHmac("sha256", this.#cursorKey).update(body).digest();
      const actual = Buffer.from(encodedMac, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
      const value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
        v?: unknown; o?: unknown; p?: unknown; s?: unknown; c?: unknown; r?: unknown;
      };
      const offset = value.o;
      if (value.v !== CURSOR_VERSION || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
          value.p !== viewer.principalUid || value.s !== viewer.sessionUid ||
          value.c !== (viewer.clientUid ?? null) ||
          JSON.stringify(value.r) !== JSON.stringify(this.#providers.map(([ref]) => ref))) throw new Error();
      return offset;
    } catch {
      throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
    }
  }
}

function isCanonicalBase64Url(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  return Buffer.from(value, "base64url").toString("base64url") === value;
}
