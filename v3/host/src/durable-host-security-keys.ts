import { clone } from "@bufbuild/protobuf";
import { equals } from "@bufbuild/protobuf";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { HostSigningKeyDescriptor } from "./durable-host-security-types.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { requireDate } from "./durable-host-security-utils.ts";
import { validateSigningKey } from "./durable-host-security-utils.ts";
import { parseProtection } from "./durable-host-security-utils.ts";
import { normalizeSecurityError } from "./durable-host-security-utils.ts";
import { DurableHostSecurityBase } from "./durable-host-security-base.ts";

export abstract class DurableHostKeyStore extends DurableHostSecurityBase {
  protected _createHostKey(operationRef: "initialize" | "rotate"): HostSigningKeyDescriptor {
    const algorithms = this._configuration.preferredHostSigningAlgorithms ?? [
      SigningAlgorithm.ED25519,
    ];
    if (
      algorithms.length === 0 ||
      !algorithms.includes(SigningAlgorithm.ED25519) ||
      algorithms.some((algorithm) =>
        algorithm !== SigningAlgorithm.ED25519 &&
        algorithm !== SigningAlgorithm.P256_SHA256
      )
    ) {
      throw new HostSecurityInvariantError(
        "Host signing preferences must include Ed25519 and only supported algorithms",
      );
    }
    const handle = this._configuration.keyProvider.reserveHandle();
    if (handle.trim().length === 0) {
      throw new HostSecurityInvariantError("Host signing key handle is empty");
    }
    if (this._identityRow()?.active_key_handle === handle) {
      throw new HostSecurityInvariantError(
        "reserved Host signing key handle is already active",
      );
    }
    const createdAt = this._clock();
    requireDate(createdAt, "security clock");
    try {
      this._database.query(
        "INSERT INTO pending_host_key_creations(key_handle, operation_ref, created_at_ms) VALUES (?, ?, ?)",
      ).run(handle, operationRef, createdAt.getTime());
    } catch (error) {
      throw normalizeSecurityError(error);
    }

    let descriptor: HostSigningKeyDescriptor;
    try {
      descriptor = this._configuration.keyProvider.createAt(handle, algorithms);
    } catch (error) {
      this._reconcilePendingHostKeys();
      throw error;
    }
    try {
      if (descriptor.handle !== handle) {
        throw new HostSecurityInvariantError(
          "key provider returned a different Host signing key handle",
        );
      }
      validateSigningKey(descriptor.publicKey);
      if (!algorithms.includes(descriptor.publicKey.algorithm)) {
        throw new HostSecurityInvariantError("key provider selected an unrequested algorithm");
      }
      parseProtection(descriptor.protection);
      this._requireProviderKey(descriptor.handle, descriptor.publicKey);
      return {
        handle: descriptor.handle,
        publicKey: clone(PublicSigningKeySchema, descriptor.publicKey),
        protection: descriptor.protection,
      };
    } catch (error) {
      this._reconcilePendingHostKeys();
      throw error;
    }
  }

  protected _reconcilePendingHostKeys(): void {
    const activeHandle = this._identityRow()?.active_key_handle;
    const creations = this._database.query(
      "SELECT key_handle FROM pending_host_key_creations ORDER BY created_at_ms, key_handle",
    ).all() as Array<{ key_handle: string }>;
    const destructions = this._database.query(
      "SELECT key_handle FROM pending_host_key_destructions ORDER BY queued_at_ms, key_handle",
    ).all() as Array<{ key_handle: string }>;
    this._destroyPendingHostKeys(
      "pending_host_key_creations",
      creations,
      activeHandle,
    );
    this._destroyPendingHostKeys(
      "pending_host_key_destructions",
      destructions,
      activeHandle,
    );
  }

  protected _destroyPendingHostKeys(
    table: "pending_host_key_creations" | "pending_host_key_destructions",
    rows: readonly { key_handle: string }[],
    activeHandle: string | undefined,
  ): void {
    for (const row of rows) {
      if (row.key_handle === activeHandle) {
        throw new HostSecurityInvariantError(
          "pending Host key cleanup references the active signing key",
        );
      }
      try {
        this._configuration.keyProvider.destroy(row.key_handle);
      } catch {
        throw new HostSecurityInvariantError(
          "pending Host signing key cleanup could not be confirmed",
        );
      }
      this._database.query(`DELETE FROM ${table} WHERE key_handle = ?`).run(row.key_handle);
    }
  }

  protected _requireNoPendingHostKeys(): void {
    const row = this._database.query(
      `SELECT
         (SELECT count(*) FROM pending_host_key_creations) +
         (SELECT count(*) FROM pending_host_key_destructions) AS pending_count`,
    ).get() as { pending_count: number };
    if (row.pending_count !== 0) {
      throw new HostSecurityInvariantError(
        "Host signing key cleanup is incomplete",
      );
    }
  }

  protected _requireProviderKey(handle: string, expected: PublicSigningKey): void {
    const actual = this._configuration.keyProvider.publicKey(handle);
    if (actual === undefined || !equals(PublicSigningKeySchema, actual, expected)) {
      throw new HostSecurityInvariantError(
        "secure Host signing key is missing or does not match durable public metadata",
      );
    }
  }

}
