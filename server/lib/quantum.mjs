const SIZE = 64;
const encoder = new TextEncoder();

function fromHex(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{128}$/i.test(value)) {
    throw new Error('Invalid quantum entropy');
  }
  return Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16));
}

const providers = [
  {
    name: 'LfD · ID Quantique',
    url: 'https://lfdr.de/qrng_api/qrng?length=64&format=HEX',
    read(data) {
      if (data.length !== SIZE) throw new Error('Invalid LfD entropy length');
      return fromHex(data.qrn);
    },
  },
  {
    name: 'ANU QRNG',
    url: 'https://qrng.anu.edu.au/API/jsonI.php?length=64&type=uint8',
    read(data) {
      if (data.success !== true || !Array.isArray(data.data) || data.data.length !== SIZE ||
          !data.data.every(n => Number.isInteger(n) && n >= 0 && n < 256)) {
        throw new Error('Invalid ANU entropy');
      }
      return Uint8Array.from(data.data);
    },
  },
  {
    name: 'NQSN · National University of Singapore',
    url: 'https://quantum-entropy.sg/beacon/2.0/pulse',
    read(data) {
      const pulse = data.pulse ?? data;
      if (!Number.isFinite(Date.parse(pulse.timeStamp)) ||
          Math.abs(Date.now() - Date.parse(pulse.timeStamp)) > 15 * 60_000) {
        throw new Error('Stale NQSN pulse');
      }
      return fromHex(pulse.localRandomValue);
    },
  },
];

export async function quantumEntropy() {
  return Promise.any(providers.map(async provider => {
    const response = await fetch(provider.url, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      cache: 'no-store',
      signal: AbortSignal.timeout(5500),
    });
    if (!response.ok) throw new Error('QRNG HTTP ' + response.status);
    const bytes = provider.read(await response.json());
    if (bytes.every(n => n === bytes[0])) throw new Error('Degenerate quantum entropy');
    return { bytes, source: provider.name };
  }));
}

export async function makeAssignments(ids, quantumBytes) {
  // The private server contribution protects assignments even if a beacon publishes its bits.
  const mixed = crypto.getRandomValues(new Uint8Array(SIZE));
  for (let i = 0; i < mixed.length; i++) mixed[i] ^= quantumBytes[i];
  const key = await crypto.subtle.importKey('raw', mixed, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  let cursor = 0;
  let block = new DataView(new ArrayBuffer(0));
  let counter = 0;

  async function uniform(size) {
    const ceiling = 0x100000000 - (0x100000000 % size);
    while (true) {
      if (cursor === block.byteLength) {
        block = new DataView(await crypto.subtle.sign('HMAC', key, encoder.encode('quantum-santa:' + counter++)));
        cursor = 0;
      }
      const value = block.getUint32(cursor);
      cursor += 4;
      if (value < ceiling) return value % size;
    }
  }

  // Conditioning a uniform Fisher–Yates permutation on having no fixed points
  // gives every valid assignment the same probability.
  for (let attempt = 0; attempt < 128; attempt++) {
    const shuffled = ids.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = await uniform(i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    if (shuffled.every((recipient, index) => recipient !== ids[index])) {
      return Object.fromEntries(ids.map((id, index) => [id, shuffled[index]]));
    }
  }
  throw new Error('Rejection limit reached');
}
