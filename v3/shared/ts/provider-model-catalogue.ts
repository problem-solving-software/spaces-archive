import { clone, create } from "@bufbuild/protobuf";
import { ModelDescriptorSchema, type ModelDescriptor } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

export interface ProviderModelCatalogue {
  readonly models: readonly ModelDescriptor[];
  readonly modelCatalogueErrorRef?: "provider.models_unavailable";
}

export function validProviderModelCatalogue(value: ProviderModelCatalogue, providerRef: string): boolean {
  if (value.models.length > 64 || (value.modelCatalogueErrorRef !== undefined
    && (value.modelCatalogueErrorRef !== "provider.models_unavailable" || value.models.length !== 0))) return false;
  const refs = new Set<string>();
  return value.models.every(model => {
    if (model.providerRef !== providerRef || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(model.modelRef)
      || refs.has(model.modelRef) || !model.displayName.isWellFormed() || model.displayName.trim().length === 0
      || new TextEncoder().encode(model.displayName).length > 128
      || /[\u0000-\u001f\u007f-\u009f]/u.test(model.displayName) || model.featureRefs.length !== 0
      || model.reasoningEffortRefs.length > 16 || new Set(model.reasoningEffortRefs).size !== model.reasoningEffortRefs.length
      || model.reasoningEffortRefs.some(effort => !printableEffort(effort))
      || (model.defaultReasoningEffortRef !== undefined &&
        (!printableEffort(model.defaultReasoningEffortRef) || !model.reasoningEffortRefs.includes(model.defaultReasoningEffortRef)))) return false;
    refs.add(model.modelRef);
    return true;
  });
}

function printableEffort(value: string): boolean {
  return value.length > 0 && new TextEncoder().encode(value).length <= 32 && /^[\x20-\x7e]+$/.test(value);
}

export function copyProviderModelCatalogue(value: ProviderModelCatalogue): ProviderModelCatalogue {
  return { models: value.models.map(model => clone(ModelDescriptorSchema, model)),
    ...(value.modelCatalogueErrorRef === undefined ? {} : { modelCatalogueErrorRef: value.modelCatalogueErrorRef }) };
}

/** Documented CLI aliases; availability still depends on the provider account. */
export function claudeCodeModelCatalogue(): ProviderModelCatalogue {
  return { models: ["sonnet", "opus", "haiku"].map(modelRef => create(ModelDescriptorSchema, {
    providerRef: "anthropic", modelRef, displayName: modelRef[0]!.toUpperCase() + modelRef.slice(1),
    recommended: modelRef === "sonnet",
  })) };
}
