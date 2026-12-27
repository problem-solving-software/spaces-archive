import { create } from "@bufbuild/protobuf";
import { ModelDescriptorSchema, type ModelDescriptor } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { ProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";

/** Provider metadata only; never examines account credentials or starts a model turn. */
export async function discoverCodexModels(
  request: (method: string, params: unknown) => Promise<unknown>,
  deadlineMilliseconds = 5_000,
): Promise<ProviderModelCatalogue> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const failure = { models: [], modelCatalogueErrorRef: "provider.models_unavailable" } as const;
  try {
    if (!Number.isSafeInteger(deadlineMilliseconds) || deadlineMilliseconds <= 0) return failure;
    return await Promise.race([
      collect(),
      new Promise<ProviderModelCatalogue>(resolve => {
        timer = setTimeout(() => { expired = true; resolve(failure); }, deadlineMilliseconds);
      }),
    ]);
  } catch { return failure; }
  finally { if (timer !== undefined) clearTimeout(timer); }

  async function collect(): Promise<ProviderModelCatalogue> {
    const models: ModelDescriptor[] = [];
    const refs = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let rows = 0;
    for (let page = 0; page < 4; page += 1) {
      const value = record(await request("model/list", { limit: 64, includeHidden: false,
        ...(cursor === undefined ? {} : { cursor }) }));
      if (expired) return failure;
      if (!Array.isArray(value.data) || value.data.length > 64) throw new Error();
      for (const item of value.data) {
        if (++rows > 64) throw new Error();
        const entry = record(item);
        if (typeof entry.hidden !== "boolean" || typeof entry.isDefault !== "boolean") throw new Error();
        if (typeof entry.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(entry.model)
          || refs.has(entry.model)) throw new Error();
        refs.add(entry.model);
        if (typeof entry.displayName !== "string" || !entry.displayName.isWellFormed()
          || entry.displayName.trim().length === 0 || new TextEncoder().encode(entry.displayName).length > 128
          || /[\u0000-\u001f\u007f-\u009f]/u.test(entry.displayName)) throw new Error();
        if (entry.inputModalities !== undefined && (!Array.isArray(entry.inputModalities)
          || entry.inputModalities.some(value => typeof value !== "string"))) throw new Error();
        const reasoningEffortRefs = advertisedReasoningEfforts(entry);
        if (entry.hidden || (Array.isArray(entry.inputModalities) && !entry.inputModalities.includes("text"))) continue;
        models.push(create(ModelDescriptorSchema, { providerRef: "openai", modelRef: entry.model,
          displayName: entry.displayName, recommended: entry.isDefault, reasoningEffortRefs,
          ...(entry.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffortRef: entry.defaultReasoningEffort as string }) }));
      }
      if (value.nextCursor === null || value.nextCursor === undefined) return { models };
      if (typeof value.nextCursor !== "string" || value.nextCursor.length === 0
        || value.nextCursor.length > 1024 || cursors.has(value.nextCursor)) throw new Error();
      cursor = value.nextCursor;
      cursors.add(cursor);
    }
    return failure;
  }
}

function advertisedReasoningEfforts(entry: Record<string, unknown>): string[] {
  if (!Array.isArray(entry.supportedReasoningEfforts) || entry.supportedReasoningEfforts.length > 16) throw new Error();
  const refs: string[] = [];
  for (const raw of entry.supportedReasoningEfforts) {
    const option = record(raw);
    if (!printableEffort(option.reasoningEffort) || refs.includes(option.reasoningEffort)) throw new Error();
    refs.push(option.reasoningEffort);
  }
  if (entry.defaultReasoningEffort !== undefined &&
    (!printableEffort(entry.defaultReasoningEffort) || !refs.includes(entry.defaultReasoningEffort))) throw new Error();
  return refs;
}

function printableEffort(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 32
    && /^[\x20-\x7e]+$/.test(value);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}
