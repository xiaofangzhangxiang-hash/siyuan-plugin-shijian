import { randomBytes } from 'node:crypto';
// WeChat's configuration form accepts 43 characters from A-Z/a-z/0-9.
// Reject non-alphanumeric base64 candidates so decoding stays canonical at 32 bytes.
export function generateEncodingAESKey() {
  for (;;) {
    const key = randomBytes(32).toString('base64').slice(0,43);
    if (/^[A-Za-z0-9]{43}$/.test(key)) return key;
  }
}
