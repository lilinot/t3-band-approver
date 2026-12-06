import assert from 'node:assert/strict';
import { createHash, verify, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

const rpk = readFileSync(process.argv[2]);
const hash = bytes => createHash('sha256').update(bytes).digest();

// Vela aiot-toolkit 2.0.5 stores length-prefixed fields in its RPK signing block.
function reader(bytes) {
  let offset = 0;
  const int = () => {
    const value = bytes.readUInt32LE(offset);
    offset += 4;
    return value;
  };
  return { int, field() {
    const length = int();
    assert.ok(length <= bytes.length - offset, 'Truncated RPK signing field');
    const value = bytes.subarray(offset, offset + length);
    offset += length;
    return value;
  } };
}

let footer = rpk.length - 22;
while (footer >= Math.max(0, rpk.length - 65557)) {
  if (rpk.readUInt32LE(footer) === 0x06054b50 && footer + 22 + rpk.readUInt16LE(footer + 20) === rpk.length) break;
  footer--;
}
assert.ok(footer >= Math.max(0, rpk.length - 65557), 'Missing RPK ZIP footer');
const central = rpk.readUInt32LE(footer + 16);
assert.ok(central >= 32 && central <= footer && rpk.toString('ascii', central - 16, central) === 'RPK Sig Block 42',
  'Missing RPK signing block');
const blockSize = Number(rpk.readBigUInt64LE(central - 24));
const blockStart = central - blockSize - 8;
assert.ok(blockStart >= 0 && blockSize >= 24 && rpk.readBigUInt64LE(blockStart) === BigInt(blockSize),
  'Invalid RPK signing block size');

let signerEntry;
for (let offset = blockStart + 8; offset < central - 24;) {
  const size = Number(rpk.readBigUInt64LE(offset));
  const end = offset + 8 + size;
  assert.ok(size >= 4 && end <= central - 24, 'Invalid RPK signing entry size');
  if (rpk.readUInt32LE(offset + 8) === 0x01000101) {
    assert.ok(!signerEntry, 'Multiple RPK signer entries');
    signerEntry = rpk.subarray(offset + 12, end);
  }
  offset = end;
}
assert.ok(signerEntry, 'Missing RPK signer');
const signer = reader(reader(reader(signerEntry).field()).field());
const signedData = signer.field();
const signature = reader(reader(signer.field()).field());
const publicKey = signer.field();
const fields = reader(signedData);
const digest = reader(reader(fields.field()).field());
const cert = new X509Certificate(reader(fields.field()).field());
assert.equal(signature.int(), 0x0103, 'Unsupported RPK signature algorithm');
assert.equal(digest.int(), 0x0103, 'Unsupported RPK digest algorithm');
assert.deepEqual(publicKey, cert.publicKey.export({ format: 'der', type: 'spki' }));
assert.ok(verify('RSA-SHA256', signedData, cert.publicKey, signature.field()), 'Invalid RPK signature');

const originalFooter = Buffer.from(rpk.subarray(footer));
originalFooter.writeUInt32LE(blockStart, 16);
const digests = [rpk.subarray(0, blockStart), rpk.subarray(central, footer), originalFooter].map(bytes => {
  const prefix = Buffer.from([0xa5, 0, 0, 0, 0]);
  prefix.writeUInt32LE(bytes.length, 1);
  return hash(Buffer.concat([prefix, bytes]));
});
assert.deepEqual(hash(Buffer.concat([Buffer.from([0x5a, 3, 0, 0, 0]), ...digests])), digest.field(),
  'RPK contents differ from signed digest');
console.log(hash(cert.raw).toString('hex'));
