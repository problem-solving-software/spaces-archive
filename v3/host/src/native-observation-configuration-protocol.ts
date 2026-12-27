import { BodyReader, BodyWriter } from "./native-host-bridge-body-codec.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { validUid } from "./host-router-support.ts";

export interface ObservationSourceSnapshot { readonly observationSourceUid: string; readonly providerRef: string; }
export interface ObservationConfigurationCommand { readonly handle: bigint; readonly action: 0 | 1 | 2; readonly providerRef: string; }

function malformed(): never { throw new NativeHostBridgeError("malformed"); }
function provider(value: string): void {
  const bytes = new TextEncoder().encode(value);
  if (!value || bytes.length > 256 || /\p{Cc}/u.test(value) || new TextDecoder().decode(bytes) !== value) malformed();
}
function command(value: ObservationConfigurationCommand): void {
  if (value.handle <= 0n || value.handle > 0xffff_ffff_ffff_ffffn || ![0, 1, 2].includes(value.action)) malformed();
  provider(value.providerRef);
}
function writeSources(writer: BodyWriter, sources: readonly ObservationSourceSnapshot[]): void {
  if (sources.length > 16) malformed();
  const uids = new Set<string>(), providers = new Set<string>();
  writer.uint8(sources.length);
  for (const source of sources) {
    if (!validUid(source.observationSourceUid, "obr") || uids.has(source.observationSourceUid) || providers.has(source.providerRef)) malformed();
    provider(source.providerRef);
    uids.add(source.observationSourceUid); providers.add(source.providerRef);
    writer.text(source.observationSourceUid, 36); writer.text(source.providerRef, 256);
  }
}
export function encodeObservationSources(sources: readonly ObservationSourceSnapshot[]): Uint8Array {
  const writer = new BodyWriter(); writeSources(writer, sources); return writer.finish();
}
export function encodeObservationConfigurationNext(value?: ObservationConfigurationCommand): Uint8Array {
  const writer = new BodyWriter(); writer.uint8(value ? 1 : 0);
  if (value) { command(value); writer.uint64(value.handle); writer.uint8(value.action); writer.text(value.providerRef, 256); }
  return writer.finish();
}
export function decodeObservationConfigurationNext(body: Uint8Array): ObservationConfigurationCommand | undefined {
  if (body.byteLength > 268) malformed();
  const reader = new BodyReader(body);
  const presence = reader.uint8();
  if (presence === 0) { reader.requireEnd(); return undefined; }
  if (presence !== 1) malformed();
  const value = { handle: reader.uint64(), action: reader.uint8() as 0 | 1 | 2, providerRef: reader.text(256) };
  reader.requireEnd(); command(value); return value;
}
export function encodeObservationConfigurationAcknowledgement(
  handle: bigint, status: 0 | 1, sources: readonly ObservationSourceSnapshot[],
): Uint8Array {
  if (handle <= 0n || handle > 0xffff_ffff_ffff_ffffn || (status !== 0 && status !== 1)) malformed();
  const writer = new BodyWriter(); writer.uint64(handle); writer.uint8(status); writeSources(writer, sources);
  return writer.finish();
}
