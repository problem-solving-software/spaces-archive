import { test, expect } from 'bun:test';
import { noiseDirectPrologue, noiseDirectClientPath } from './noise-direct-profile.ts';
const host = 'host_018f1e2d3c4b7a69b887766554433221';
const client = 'clt_018f1e2d3c4b7a698887766554433221';
test('direct prologue binds fixed identity and transcript bytes', () => {
  expect(Buffer.from(noiseDirectPrologue('host_0192f1d0000070008000000000000001',
    'clt_0192f1d0000070008000000000000002', new Uint8Array(32).fill(0xa5))).toString('hex')).toBe(
    '7370616365732e76312f6e6f6973652d6469726563742f3100686f73745f3031393266316430303030303730303038303030303030303030303030303031636c745f3031393266316430303030303730303038303030303030303030303030303032a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5');
  const digest = new Uint8Array(32).fill(9);
  expect(Buffer.from(noiseDirectPrologue(host, client, digest))).toEqual(Buffer.concat([
    Buffer.from('spaces.v1/noise-direct/1\0'+host+client), Buffer.from(digest),
  ]));
  expect(noiseDirectClientPath(`/connection/${client}/noise`)).toBe(client);
  for (const path of [`/connection/${client}/noise/`, `/connection/${client}/noise?x=1`, '/connection/clt_bad/noise']) {
    expect(noiseDirectClientPath(path)).toBeUndefined();
  }
  expect(() => noiseDirectPrologue(host, client, new Uint8Array(31))).toThrow();
  expect(() => noiseDirectPrologue('host_bad', client, digest)).toThrow();
});
