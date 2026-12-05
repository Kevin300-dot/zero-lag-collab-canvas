import crypto from 'node:crypto';

export function newId(prefix = 'ID') {
  return `${prefix}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

export function newToken(prefix = 'INV-TOKEN') {
  return `${prefix}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

export function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}
