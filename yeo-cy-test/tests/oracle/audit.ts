// The questions tests/oracle/audit.sh puts to the TypeScript audit chain. It is appended to that
// file's own functions: sortedKeysReplacer, computeEntryHash and computeSignature.

const canonical = (v: unknown) => JSON.stringify(v, sortedKeysReplacer);

// Documents: the text as written, then its canonical form.
for (const doc of [
  String.raw`{"b":1,"a":{"z":[1,2.5,"x"],"y":null},"c":"q\"\n\u0001é","big":1e21,"small":1e-7,"plain":0.000001,"neg":-0.0}`,
  String.raw`{"10":"ten","9":"nine","b":1,"a":2,"01":3,"-1":4,"4294967294":5,"4294967295":6,"0":7,"1.5":8,"":9}`,
  String.raw`{"\ue000":1,"\ud83d\ude00":2,"\uffff":3,"é":4,"e":5,"ea":6,"E":7,"\ud7ff":8}`,
  String.raw`{"n":[0,-0,1.0,1e3,100,1e20,123456789012345683968,18446744073709551616,1e21,-1e21,1.5e300,5e-324,0.1,1e-6,9.99e-7,-2.5,9007199254740991]}`,
  String.raw`{"s":"\u0000\u0008\u0009\u000a\u000c\u000d\u001f \u007f\u0080\u2028\/\\\"","t":true,"f":false}`,
  String.raw`{"ties":[1166063404290001.25,-1652275590091335.25,0.5,4503599627370497.5],"edge":[1e16,9999999999999998,1e-5,0.00000999,1.5e-6,-1.5e-6]}`,
  String.raw`[[],{},[{}],[[1,[2]]],{"x":{"b":[{"d":1,"c":2}],"a":{}}}]`,
  `  { "spaced" : [ 1 , 2 ] }  `,
  `"text"`, `true`, `null`, `7`,
]) {
  console.log(`doc: ${doc}\nis: ${canonical(JSON.parse(doc))}`);
}

// 20,000 doubles, from bit patterns the test makes the same way (Knuth's MMIX generator).
{
  const view = new DataView(new ArrayBuffer(8));
  let x = 1n;
  let text = '';
  for (let i = 0; i < 20000; i++) {
    x = (x * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
    // Every other one gets an exponent between 2^-24 and 2^72, where the layout changes.
    let bits = x;
    if (i % 2) bits = (x & 0x800fffffffffffffn) | ((999n + ((x >> 52n) & 0x7ffn) % 97n) << 52n);
    view.setBigUint64(0, bits);
    text += canonical(view.getFloat64(0)) + '\n';
  }
  console.log(`numbers: ${sha256(text)}`);
}

// A chain: each entry's fields as JSON, then its hash and its signature.
const key = 'a-signing-key-that-is-at-least-32-chars';
let previous = '0'.repeat(64);
for (const entry of [
  { id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', event: 'auth.login', level: 'info', message: 'User logged in', userId: 'admin', metadata: { method: 'password', ip: '127.0.0.1' }, timestamp: 1760000000000 },
  { id: 'e2', event: 'e', level: 'warn', message: 'line1\nline2\ttab "quotes" \\backslash é \u{1f600}', timestamp: 1 },
  { id: 'e3', correlationId: 'c', event: 'e', level: 'info', message: '', userId: 'u', taskId: 't', metadata: { action: 'delete', count: 42, nested: { b: [1, 2.5], a: true } }, timestamp: 1760000000001 },
  { id: 'e4', correlationId: 'only', event: 'e', level: 'info', message: 'm', timestamp: 0 },
  { id: 'e5', event: 'e', level: 'info', message: 'm', taskId: 'only', metadata: [], timestamp: -5 },
] as any[]) {
  const hash = computeEntryHash(entry);
  const signature = computeSignature(hash, previous, key);
  console.log(`entry: ${JSON.stringify(entry)}\nhash: ${hash}\nsignature: ${signature}`);
  previous = hash;
}
