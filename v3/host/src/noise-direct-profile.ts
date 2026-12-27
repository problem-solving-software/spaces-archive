import { validUid } from './host-router-support.ts';

/** Spec09 direct profile: fixed-width identities and the approved transcript digest. */
export function noiseDirectPrologue(hostUid: string, clientUid: string, transcriptDigest: Uint8Array): Uint8Array {
  if (!validUid(hostUid, 'host') || !validUid(clientUid, 'clt') || hostUid.length !== 37 ||
      clientUid.length !== 36 || transcriptDigest.length !== 32) throw new TypeError('invalid direct Noise binding');
  return new Uint8Array(Buffer.concat([
    Buffer.from(`spaces.v1/noise-direct/1\0${hostUid}${clientUid}`, 'utf8'), Buffer.from(transcriptDigest),
  ]));
}

export function noiseDirectClientPath(path: string): string | undefined {
  const match = /^\/connection\/(clt_[0-9a-f]{32})\/noise$/.exec(path);
  return match?.[1] !== undefined && validUid(match[1], 'clt') ? match[1] : undefined;
}
