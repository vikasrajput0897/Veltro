import crypto from 'node:crypto';

const randHex = (bytes = 32) => crypto.randomBytes(bytes).toString('hex');

console.log('# Paste these generated production secrets into your Render / Railway / Fly environment:');
console.log(`JWT_SECRET="${randHex(32)}"`);
console.log(`JWT_REFRESH_SECRET="${randHex(32)}"`);
console.log(`JWT_STAFF_SECRET="${randHex(32)}"`);
console.log(`JWT_STAFF_REFRESH_SECRET="${randHex(32)}"`);
console.log(`DATA_ENCRYPTION_KEY="${randHex(32)}"`);
console.log(`KYC_WEBHOOK_SECRET="${randHex(32)}"`);
console.log(`CUSTODY_WEBHOOK_SECRET="${randHex(32)}"`);
