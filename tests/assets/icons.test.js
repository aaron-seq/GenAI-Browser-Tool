import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { NotificationManager } from '../../services/notification-manager.js';

/**
 * The packaged icons, decoded rather than only looked up by name.
 *
 * All four once held base64 text under a `.png` name. Every path resolved, so
 * nothing failed, but Chrome had no image to draw. Reading the pixels back is
 * what tells a real icon from a file that is merely in the right place.
 */

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

/** Samples per pixel for each PNG colour type. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decode an 8-bit, non-interlaced PNG far enough to prove it is intact.
 *
 * @param {Buffer} file
 * @returns {{ width: number, height: number }}
 */
function decodePng(file) {
  if (!file.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG');

  /** @type {{ type: string, data: Buffer }[]} */
  const chunks = [];
  for (let at = 8; at < file.length;) {
    const end = at + 8 + file.readUInt32BE(at);
    const type = file.toString('latin1', at + 4, at + 8);
    if (crc32(file.subarray(at + 4, end)) !== file.readUInt32BE(end))
      throw new Error(`damaged ${type} chunk`);
    chunks.push({ type, data: file.subarray(at + 8, end) });
    at = end + 4;
  }
  if (chunks.at(-1)?.type !== 'IEND') throw new Error('incomplete PNG');

  const header = chunks[0].data;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [bitDepth, colourType, , , interlace] = header.subarray(8);
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unexpected format');

  const pixels = inflateSync(
    Buffer.concat(chunks.filter(c => c.type === 'IDAT').map(c => c.data))
  );
  // Each row is one filter byte followed by its samples.
  if (pixels.length !== height * (1 + width * CHANNELS[colourType]))
    throw new Error('pixel data does not match the declared size');

  return { width, height };
}

/** @param {string} path */
const read = path => readFileSync(resolve(process.cwd(), path));

const manifest = JSON.parse(read('manifest.json').toString());

describe('extension icons', () => {
  it.each([
    ['icons', manifest.icons],
    ['action.default_icon', manifest.action.default_icon],
  ])('%s declares the four sizes Chrome uses', (_key, icons) => {
    expect(Object.keys(icons)).toEqual(['16', '32', '48', '128']);
  });

  it.each([
    ...Object.entries(manifest.icons),
    ...Object.entries(manifest.action.default_icon),
  ])('the %s px icon, %s, is a real image of that size', (size, path) => {
    expect(decodePng(read(path))).toEqual({
      width: Number(size),
      height: Number(size),
    });
  });

  it('desktop notices use an icon that decodes', () => {
    new NotificationManager().showSuccess('Summary', 'Done');

    const { iconUrl } = chrome.notifications.create.mock.calls[0][0];
    const path = iconUrl.replace(chrome.runtime.getURL(''), '');
    expect(decodePng(read(path))).toEqual({ width: 128, height: 128 });
  });
});
