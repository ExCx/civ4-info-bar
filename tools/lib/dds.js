'use strict';

/**
 * Pure-JS DDS decoder for the formats Civ IV ships: DXT1/2/3/4/5 and
 * uncompressed masked RGBA/BGRA, RGB and 16-bit variants.
 *
 * Only the top mip level is decoded: every icon we need is 64x64 (or a 64x64
 * atlas cell), so mipmaps would be discarded by the resize step anyway.
 */

const DDS_MAGIC = 0x20534444; // "DDS "
const HEADER_SIZE = 124;
const PIXEL_FORMAT_OFFSET = 76;
const DATA_OFFSET = 128;

const DDPF_ALPHAPIXELS = 0x1;
const DDPF_FOURCC = 0x4;
const DDPF_RGB = 0x40;

const FOURCC = {
  0x31545844: 'DXT1', // DXT1
  0x32545844: 'DXT2', // DXT2 (premultiplied alpha, decode as DXT3)
  0x33545844: 'DXT3',
  0x34545844: 'DXT4', // DXT4 (premultiplied alpha, decode as DXT5)
  0x35545844: 'DXT5',
  0x31495441: 'ATI1', // BC4
};

function color565(value) {
  const r = (value >> 11) & 0x1f;
  const g = (value >> 5) & 0x3f;
  const b = value & 0x1f;
  return [
    (r << 3) | (r >> 2),
    (g << 2) | (g >> 4),
    (b << 3) | (b >> 2),
  ];
}

function decodeColorBlock(buffer, offset, out, width, height, originX, originY, dxt1) {
  const c0 = buffer.readUInt16LE(offset);
  const c1 = buffer.readUInt16LE(offset + 2);
  const colors = [color565(c0), color565(c1)];
  const fourColor = !dxt1 || c0 > c1;
  if (fourColor) {
    colors.push([
      Math.round((2 * colors[0][0] + colors[1][0]) / 3),
      Math.round((2 * colors[0][1] + colors[1][1]) / 3),
      Math.round((2 * colors[0][2] + colors[1][2]) / 3),
    ]);
    colors.push([
      Math.round((colors[0][0] + 2 * colors[1][0]) / 3),
      Math.round((colors[0][1] + 2 * colors[1][1]) / 3),
      Math.round((colors[0][2] + 2 * colors[1][2]) / 3),
    ]);
  } else {
    colors.push([
      Math.round((colors[0][0] + colors[1][0]) / 2),
      Math.round((colors[0][1] + colors[1][1]) / 2),
      Math.round((colors[0][2] + colors[1][2]) / 2),
    ]);
    colors.push([0, 0, 0]);
  }

  const indices = buffer.readUInt32LE(offset + 4);
  for (let pixel = 0; pixel < 16; pixel += 1) {
    const x = originX + (pixel & 3);
    const y = originY + (pixel >> 2);
    if (x >= width || y >= height) continue;
    const index = (indices >> (2 * pixel)) & 0x3;
    const color = colors[index];
    const at = (y * width + x) * 4;
    out[at] = color[0];
    out[at + 1] = color[1];
    out[at + 2] = color[2];
    out[at + 3] = index === 3 && !fourColor ? 0 : 255;
  }
}

function decodeDxt3Alpha(buffer, offset, out, width, height, originX, originY) {
  for (let pixel = 0; pixel < 16; pixel += 1) {
    const x = originX + (pixel & 3);
    const y = originY + (pixel >> 2);
    if (x >= width || y >= height) continue;
    const byte = buffer[offset + (pixel >> 1)];
    const nibble = pixel & 1 ? byte >> 4 : byte & 0x0f;
    out[(y * width + x) * 4 + 3] = nibble * 17;
  }
}

function decodeDxt5Alpha(buffer, offset, out, width, height, originX, originY) {
  const a0 = buffer[offset];
  const a1 = buffer[offset + 1];
  const alphas = [a0, a1];
  if (a0 > a1) {
    for (let i = 1; i <= 6; i += 1) alphas.push(Math.round(((7 - i) * a0 + i * a1) / 7));
  } else {
    for (let i = 1; i <= 4; i += 1) alphas.push(Math.round(((5 - i) * a0 + i * a1) / 5));
    alphas.push(0);
    alphas.push(255);
  }

  // 48 bits of 3-bit indices, little endian, starting at byte 2.
  for (let pixel = 0; pixel < 16; pixel += 1) {
    const bit = pixel * 3;
    const byteIndex = 2 + (bit >> 3);
    const bitOffset = bit & 7;
    let packed = buffer[offset + byteIndex];
    if (bitOffset > 5) packed |= buffer[offset + byteIndex + 1] << 8;
    const index = (packed >> bitOffset) & 0x7;
    const x = originX + (pixel & 3);
    const y = originY + (pixel >> 2);
    if (x >= width || y >= height) continue;
    out[(y * width + x) * 4 + 3] = alphas[index];
  }
}

function decodeBc4(buffer, offset, out, width, height, originX, originY) {
  decodeDxt5Alpha(buffer, offset, out, width, height, originX, originY);
  for (let pixel = 0; pixel < 16; pixel += 1) {
    const x = originX + (pixel & 3);
    const y = originY + (pixel >> 2);
    if (x >= width || y >= height) continue;
    const at = (y * width + x) * 4;
    // BC4 is single-channel luminance: replicate it and keep the icon opaque.
    const value = out[at + 3];
    out[at] = value;
    out[at + 1] = value;
    out[at + 2] = value;
    out[at + 3] = 255;
  }
}

function decodeDxt(buffer, format, width, height) {
  const dxt1 = format === 'DXT1' || format === 'ATI1';
  const blockSize = dxt1 ? 8 : 16;
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  const out = Buffer.alloc(width * height * 4);
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      const offset = (by * blocksX + bx) * blockSize;
      if (offset + blockSize > buffer.length) {
        throw new Error('Truncated DXT data');
      }
      const originX = bx * 4;
      const originY = by * 4;
      if (format === 'DXT3' || format === 'DXT2') {
        decodeDxt3Alpha(buffer, offset, out, width, height, originX, originY);
        decodeColorBlock(buffer, offset + 8, out, width, height, originX, originY, false);
      } else if (format === 'DXT5' || format === 'DXT4') {
        decodeDxt5Alpha(buffer, offset, out, width, height, originX, originY);
        decodeColorBlock(buffer, offset + 8, out, width, height, originX, originY, false);
      } else if (format === 'ATI1') {
        decodeBc4(buffer, offset, out, width, height, originX, originY);
      } else {
        decodeColorBlock(buffer, offset, out, width, height, originX, originY, true);
      }
    }
  }
  return out;
}

function maskShift(mask) {
  let shift = 0;
  while (shift < 32 && ((mask >>> shift) & 1) === 0) shift += 1;
  return shift;
}

function maskMaximum(mask) {
  return mask >>> maskShift(mask);
}

function extractChannel(pixel, mask, fallback) {
  if (!mask) return fallback;
  const shift = maskShift(mask);
  const max = maskMaximum(mask);
  if (max === 0) return fallback;
  return Math.round((((pixel & mask) >>> shift) * 255) / max);
}

function decodeUncompressed(buffer, header, width, height) {
  const pixelFormat = header.pixelFormat;
  const bytesPerPixel = pixelFormat.rgbBitCount / 8;
  if (![1, 2, 3, 4].includes(bytesPerPixel)) {
    throw new Error('Unsupported uncompressed bit depth: ' + pixelFormat.rgbBitCount);
  }
  const rowPitch = header.pitch && header.pitch >= width * bytesPerPixel
    ? header.pitch
    : width * bytesPerPixel;
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = y * rowPitch + x * bytesPerPixel;
      if (at + bytesPerPixel > buffer.length) throw new Error('Truncated uncompressed DDS data');
      let pixel = 0;
      for (let byte = 0; byte < bytesPerPixel; byte += 1) {
        pixel |= buffer[at + byte] << (8 * byte);
      }
      const target = (y * width + x) * 4;
      out[target] = extractChannel(pixel, pixelFormat.rMask, 0);
      out[target + 1] = extractChannel(pixel, pixelFormat.gMask, 0);
      out[target + 2] = extractChannel(pixel, pixelFormat.bMask, 0);
      out[target + 3] = extractChannel(pixel, pixelFormat.aMask, 255);
    }
  }
  return out;
}

function parseHeader(buffer) {
  if (buffer.length < DATA_OFFSET) throw new Error('DDS file is too short');
  if (buffer.readUInt32LE(0) !== DDS_MAGIC) throw new Error('Not a DDS file');
  const size = buffer.readUInt32LE(4);
  if (size !== HEADER_SIZE) throw new Error('Unexpected DDS header size: ' + size);
  const flags = buffer.readUInt32LE(8);
  const height = buffer.readUInt32LE(12);
  const width = buffer.readUInt32LE(16);
  const pitch = buffer.readUInt32LE(20);
  const mipMapCount = buffer.readUInt32LE(28);
  const pixelFormat = {
    size: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET),
    flags: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET + 4),
    fourCC: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET + 8),
    rgbBitCount: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET + 12),
    rMask: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET + 16),
    gMask: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET + 20),
    bMask: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET + 24),
    aMask: buffer.readUInt32LE(PIXEL_FORMAT_OFFSET + 28),
  };
  if (pixelFormat.size !== 32) throw new Error('Unexpected DDS pixel format size: ' + pixelFormat.size);
  if (!width || !height || width > 8192 || height > 8192) {
    throw new Error('Implausible DDS dimensions: ' + width + 'x' + height);
  }
  return { flags, width, height, pitch, mipMapCount, pixelFormat };
}

/**
 * @param {Buffer} buffer raw .dds bytes
 * @returns {{width:number,height:number,data:Buffer,format:string}}
 */
function decodeDds(buffer) {
  const header = parseHeader(buffer);
  const { width, height, pixelFormat } = header;
  const data = buffer.subarray(DATA_OFFSET);

  if (pixelFormat.flags & DDPF_FOURCC) {
    const fourCC = pixelFormat.fourCC;
    if (fourCC === 0x30315844) {
      throw new Error('DX10 extended DDS headers are not supported');
    }
    const format = FOURCC[fourCC];
    if (!format) {
      throw new Error(
        'Unsupported DDS fourCC: ' + buffer.toString('ascii', PIXEL_FORMAT_OFFSET + 8, PIXEL_FORMAT_OFFSET + 12)
      );
    }
    return { width, height, data: decodeDxt(data, format, width, height), format };
  }

  if (pixelFormat.flags & (DDPF_RGB | DDPF_ALPHAPIXELS)) {
    return {
      width,
      height,
      data: decodeUncompressed(data, header, width, height),
      format: 'RGBA' + pixelFormat.rgbBitCount,
    };
  }

  throw new Error('Unsupported DDS pixel format flags: 0x' + pixelFormat.flags.toString(16));
}

module.exports = { decodeDds, parseHeader, color565, FOURCC };
