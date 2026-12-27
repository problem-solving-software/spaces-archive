import {
  ScalarType,
  type DescField,
  type DescMessage,
  type Message,
} from "@bufbuild/protobuf";
import type {
  ReflectList,
  ReflectMap,
  ReflectMessage,
} from "@bufbuild/protobuf/reflect";
import { reflect } from "@bufbuild/protobuf/reflect";

export class CanonicalProtoError extends Error {}

// google.protobuf.FeatureSet.FieldPresence.IMPLICIT. Explicit-presence fields
// that are set must retain even a scalar default value on the wire.
const implicitFieldPresence = 2;

/** Explicit Spaces Canonical Proto Encoding v1 writer (spec 01 §4.1.1). */
export function canonicalProtoBytes(
  schema: DescMessage,
  message: Message,
): Uint8Array {
  return encodeMessage(reflect(schema, message));
}

function encodeMessage(value: ReflectMessage): Uint8Array {
  if ((value.getUnknown()?.length ?? 0) !== 0) {
    throw new CanonicalProtoError("UNKNOWN_FIELDS");
  }
  const writer = new Writer();
  for (const field of value.sortedFields) {
    if (!value.isSet(field)) continue;
    encodeField(writer, field, value.get(field));
  }
  return writer.finish();
}

function encodeField(writer: Writer, field: DescField, value: unknown): void {
  const preservePresence = field.presence !== implicitFieldPresence;
  switch (field.fieldKind) {
    case "scalar":
      writer.scalar(field.number, field.scalar, value, preservePresence);
      return;
    case "enum":
      writer.int32(field.number, value as number, preservePresence);
      return;
    case "message":
      if (field.delimitedEncoding) throw new CanonicalProtoError("GROUP_ENCODING");
      writer.message(field.number, encodeMessage(value as ReflectMessage));
      return;
    case "list": {
      const list = value as ReflectList;
      if (field.packed) {
        const packed = new Writer();
        for (const item of list) {
          if (field.listKind === "enum") packed.rawInt32(item as number);
          else if (field.listKind === "scalar") packed.rawScalar(field.scalar, item);
          else throw new CanonicalProtoError("PACKED_MESSAGE");
        }
        writer.bytes(field.number, packed.finish(), true);
        return;
      }
      for (const item of list) {
        if (field.listKind === "message") {
          writer.message(field.number, encodeMessage(item as ReflectMessage));
        } else if (field.listKind === "enum") {
          writer.int32(field.number, item as number, true);
        } else {
          writer.scalar(field.number, field.scalar, item, true);
        }
      }
      return;
    }
    case "map": {
      const map = value as ReflectMap;
      const entries = [...map.entries()].map(([key, mapValue]) => ({
        key,
        mapValue,
        encodedKey: encodedMapKey(field.mapKey, key),
      }));
      entries.sort((left, right) =>
        Buffer.compare(Buffer.from(left.encodedKey), Buffer.from(right.encodedKey)),
      );
      for (const entry of entries) {
        const encoded = new Writer();
        encoded.scalar(1, field.mapKey, entry.key);
        if (field.mapKind === "message") {
          encoded.message(2, encodeMessage(entry.mapValue as ReflectMessage));
        } else if (field.mapKind === "enum") {
          encoded.int32(2, entry.mapValue as number);
        } else {
          encoded.scalar(2, field.scalar, entry.mapValue);
        }
        writer.message(field.number, encoded.finish());
      }
      return;
    }
  }
}

function encodedMapKey(type: ScalarType, value: unknown): Uint8Array {
  if (type === ScalarType.STRING) return new TextEncoder().encode(value as string);
  const writer = new Writer();
  writer.rawScalar(type, value);
  return writer.finish();
}

class Writer {
  private readonly chunks: Uint8Array[] = [];

  scalar(
    field: number,
    type: ScalarType,
    value: unknown,
    preserveDefault = false,
  ): void {
    if (!preserveDefault && isDefault(type, value)) return;
    this.tag(field, wireType(type));
    this.rawScalar(type, value);
  }

  rawScalar(type: ScalarType, value: unknown): void {
    switch (type) {
      case ScalarType.DOUBLE:
        this.chunks.push(float64(value as number));
        return;
      case ScalarType.FLOAT:
        this.chunks.push(float32(value as number));
        return;
      case ScalarType.INT64:
        this.chunks.push(varint(BigInt.asUintN(64, BigInt(value as bigint | string))));
        return;
      case ScalarType.UINT64:
        this.chunks.push(varint(BigInt(value as bigint | string)));
        return;
      case ScalarType.INT32:
        this.chunks.push(varint(BigInt.asUintN(64, BigInt(value as number))));
        return;
      case ScalarType.FIXED64:
      case ScalarType.SFIXED64:
        this.chunks.push(fixed64(BigInt(value as bigint | string)));
        return;
      case ScalarType.FIXED32:
      case ScalarType.SFIXED32:
        this.chunks.push(fixed32(value as number));
        return;
      case ScalarType.BOOL:
        this.chunks.push(Uint8Array.of(value ? 1 : 0));
        return;
      case ScalarType.STRING:
        this.rawBytes(new TextEncoder().encode(value as string));
        return;
      case ScalarType.BYTES:
        this.rawBytes(value as Uint8Array);
        return;
      case ScalarType.UINT32:
        this.chunks.push(varint(BigInt(value as number)));
        return;
      case ScalarType.SINT32:
        this.chunks.push(varint(BigInt(zigZag32(value as number))));
        return;
      case ScalarType.SINT64:
        this.chunks.push(varint(zigZag64(BigInt(value as bigint | string))));
        return;
    }
  }

  int32(field: number, value: number, preserveDefault = false): void {
    if (!preserveDefault && value === 0) return;
    this.tag(field, 0);
    this.rawInt32(value);
  }

  rawInt32(value: number): void {
    this.chunks.push(varint(BigInt.asUintN(64, BigInt(value))));
  }

  string(field: number, value: string): void {
    if (value.length === 0) return;
    this.bytes(field, new TextEncoder().encode(value));
  }

  bytes(field: number, value: Uint8Array, preserveDefault = false): void {
    if (!preserveDefault && value.length === 0) return;
    this.tag(field, 2);
    this.rawBytes(value);
  }

  message(field: number, value: Uint8Array): void {
    this.tag(field, 2);
    this.rawBytes(value);
  }

  finish(): Uint8Array {
    return concat(this.chunks);
  }

  private tag(field: number, wire: number): void {
    this.chunks.push(varint(BigInt((field << 3) | wire)));
  }

  private rawBytes(value: Uint8Array): void {
    this.chunks.push(varint(BigInt(value.length)), value);
  }
}

function wireType(type: ScalarType): number {
  if (type === ScalarType.DOUBLE || type === ScalarType.FIXED64 || type === ScalarType.SFIXED64) {
    return 1;
  }
  if (type === ScalarType.STRING || type === ScalarType.BYTES) return 2;
  if (type === ScalarType.FLOAT || type === ScalarType.FIXED32 || type === ScalarType.SFIXED32) {
    return 5;
  }
  return 0;
}

function isDefault(type: ScalarType, value: unknown): boolean {
  if (type === ScalarType.STRING) return value === "";
  if (type === ScalarType.BYTES) return (value as Uint8Array).length === 0;
  if (type === ScalarType.BOOL) return value === false;
  if (type === ScalarType.FLOAT || type === ScalarType.DOUBLE) {
    return Object.is(value, 0);
  }
  return value === 0 || value === 0n || value === "0";
}

function varint(value: bigint): Uint8Array {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0n);
  return Uint8Array.from(bytes);
}

function fixed32(value: number): Uint8Array {
  const result = new Uint8Array(4);
  new DataView(result.buffer).setUint32(0, value >>> 0, true);
  return result;
}

function fixed64(value: bigint): Uint8Array {
  const result = new Uint8Array(8);
  new DataView(result.buffer).setBigUint64(0, BigInt.asUintN(64, value), true);
  return result;
}

function float32(value: number): Uint8Array {
  const result = new Uint8Array(4);
  new DataView(result.buffer).setFloat32(0, value, true);
  return result;
}

function float64(value: number): Uint8Array {
  const result = new Uint8Array(8);
  new DataView(result.buffer).setFloat64(0, value, true);
  return result;
}

function zigZag32(value: number): number {
  return ((value << 1) ^ (value >> 31)) >>> 0;
}

function zigZag64(value: bigint): bigint {
  return BigInt.asUintN(64, (value << 1n) ^ (value >> 63n));
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
