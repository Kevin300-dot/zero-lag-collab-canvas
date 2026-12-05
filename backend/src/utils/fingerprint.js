// Must stay byte-for-byte equivalent to fingerprintBytes() in frontend/src/syncTools.js.
export function fingerprintBytes(bytes) {
  let a = 0x811c9dc5, b = 0x01000193 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    a ^= bytes[i]; a = Math.imul(a, 16777619);
    b = Math.imul(b ^ bytes[i], 2246822519); b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
