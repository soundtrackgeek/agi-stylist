// Shareable `#/share?code=...` URL codec (deflate-raw + base64url) and localStorage draft persistence.

export const DRAFTS_STORAGE_KEY = 'paint-quest-drafts-v1';

export const NEW_SCENE_TEMPLATE = `# New Paint Quest Scene — edit and press Ctrl/Cmd-Enter (or Run)
scene "Untitled Adventure"
variants day, night

# ---- backdrop ----
horizon 44
cloud 38, 14, 24, seed: 2
cloud 118, 16, 26, seed: 5

# Dirt path
color brown
polygon 68, 46, 92, 46, 108, 167, 52, 167

# Foreground oak tree (priority depth band lets Ego walk behind it!)
priority priority_at(140)
tree 36, 140, 1.15, seed: 4
nopriority

# Invisible AGI horizon barrier (priority 0)
nocolor
priority 0
line 0, 46, 159, 46
line 30, 140, 42, 140
nopriority

if variant == "night" {
  night()
  stars 24, 1, 20, seed: 3
  moon 136, 12, 5
}

# ---- interactive elements ----
hotspot 16, 76, 56, 142, "Oak Tree", "A sturdy oak shading the edge of the path."
item "gold-coin", 80, 124, "Gold Coin", "A gleaming gold coin lies in the dirt.", "You pocket the gleaming gold coin!", c: yellow, points: 5
ego "knight"

frame
`;

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 ? '='.repeat(4 - (norm.length % 4)) : '';
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function streamTransform(
  bytes: Uint8Array,
  stream: { writable: WritableStream<BufferSource>; readable: ReadableStream<Uint8Array> },
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(bytes as BufferSource).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Encode PicScript source into a compact URL-safe token (`z:<deflate>` or `u:<utf8>`). */
export async function encodeShareSource(source: string): Promise<string> {
  const raw = new TextEncoder().encode(source);
  if (typeof CompressionStream !== 'undefined') {
    try {
      const compressed = await streamTransform(raw, new CompressionStream('deflate-raw'));
      if (compressed.length < raw.length) return `z:${toBase64Url(compressed)}`;
    } catch {
      // fall through to uncompressed base64url
    }
  }
  return `u:${toBase64Url(raw)}`;
}

/** Decode a shareable URL token back into PicScript source text. */
export async function decodeShareSource(token: string): Promise<string> {
  const trimmed = token.trim();
  if (!trimmed) throw new Error('Empty share code');
  if (trimmed.startsWith('z:')) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser cannot decompress deflate-raw share links');
    }
    const bytes = fromBase64Url(trimmed.slice(2));
    const raw = await streamTransform(bytes, new DecompressionStream('deflate-raw'));
    return new TextDecoder().decode(raw);
  }
  const payload = trimmed.startsWith('u:') ? trimmed.slice(2) : trimmed;
  return new TextDecoder().decode(fromBase64Url(payload));
}

export function serializeDrafts(drafts: ReadonlyMap<string, string>): string {
  return JSON.stringify([...drafts.entries()]);
}

export function deserializeDrafts(raw: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return out;
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
        out.set(entry[0], entry[1]);
      }
    }
  } catch {
    return out;
  }
  return out;
}
