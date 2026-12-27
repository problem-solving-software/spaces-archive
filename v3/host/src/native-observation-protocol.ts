import { BodyReader, BodyWriter } from "./native-host-bridge-body-codec.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { validUid } from "./host-router-support.ts";
import type { ObservationInput } from "./durable-observation-store.ts";

export interface NativeObservationReceipt extends ObservationInput {
  readonly registrationEpoch: bigint;
  readonly providerRef: string;
  readonly socketSourceHealth?: "attached_daemon" | "spaces_owned" | "unavailable" | "unknown";
}

function validate(value: NativeObservationReceipt): void {
  if (value.registrationEpoch <= 0n || value.registrationEpoch > 0xffff_ffff_ffff_ffffn ||
      !validUid(value.observationSourceUid, "obr") ||
      /\p{Cc}/u.test(value.providerRef) || /\p{Cc}/u.test(value.providerSessionRef) ||
      !/^[\x20-\x7e]+$/.test(value.idempotencyKey) ||
      !Number.isInteger(value.evidenceKind) || value.evidenceKind < 1 || value.evidenceKind > 6 ||
      !Number.isInteger(value.reportedLaunchClassification) ||
      value.reportedLaunchClassification < 1 || value.reportedLaunchClassification > 3) {
    throw new NativeHostBridgeError("malformed");
  }
  if (value.socketSourceHealth !== undefined && value.providerRef !== "codex") {
    throw new NativeHostBridgeError("malformed");
  }
}

export function encodeNativeObservationReceipt(value: NativeObservationReceipt): Uint8Array {
  validate(value);
  const writer = new BodyWriter();
  writer.uint64(value.registrationEpoch);
  writer.text(value.observationSourceUid, 36);
  writer.text(value.providerRef, 256);
  writer.text(value.idempotencyKey, 128);
  writer.text(value.providerSessionRef, 1024);
  writer.uint8(value.evidenceKind);
  writer.uint8(value.reportedLaunchClassification);
  if (value.socketSourceHealth !== undefined) writer.uint8(socketHealthByte(value.socketSourceHealth));
  return writer.finish();
}

export function decodeNativeObservationNext(body: Uint8Array): NativeObservationReceipt | undefined {
  if (body.byteLength > 1500) throw new NativeHostBridgeError("malformed");
  const reader = new BodyReader(body);
  const present = reader.uint8();
  if (present === 0) { reader.requireEnd(); return undefined; }
  if (present !== 1) throw new NativeHostBridgeError("malformed");
  const decode = (value: Uint8Array) => {
    const receiptReader = new BodyReader(value);
    const receipt = {
      registrationEpoch: receiptReader.uint64(), observationSourceUid: receiptReader.text(36),
      providerRef: receiptReader.text(256), idempotencyKey: receiptReader.text(128),
      providerSessionRef: receiptReader.text(1024), evidenceKind: receiptReader.uint8(),
      reportedLaunchClassification: receiptReader.uint8(),
    };
    receiptReader.requireEnd(); validate(receipt); return receipt;
  };
  const encoded = body.slice(1);
  try { return decode(encoded); }
  catch (original) {
    if (encoded.byteLength < 1) throw original;
    const rawHealth = encoded[encoded.byteLength - 1]!;
    const health = socketHealth(rawHealth);
    const receipt = { ...decode(encoded.slice(0, -1)), socketSourceHealth: health };
    validate(receipt);
    return receipt;
  }
}

function socketHealthByte(value: NonNullable<NativeObservationReceipt["socketSourceHealth"]>): number {
  return value === "unknown" ? 0 : value === "attached_daemon" ? 1 : value === "spaces_owned" ? 2 : 3;
}
function socketHealth(value: number): NonNullable<NativeObservationReceipt["socketSourceHealth"]> {
  if (value === 0) return "unknown";
  if (value === 1) return "attached_daemon";
  if (value === 2) return "spaces_owned";
  if (value === 3) return "unavailable";
  throw new NativeHostBridgeError("malformed");
}
