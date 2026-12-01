// Working out an uploaded file's image type from its first bytes (magic
// numbers). The declared Content-Type / file extension is only trusted for
// formats that cannot be recognised that way (e.g. camera RAW). SVG is always
// refused: it can contain scripts and images are served from the same site.

const path = require('path');

function sniffImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const ascii = (a, b) => buf.toString('latin1', a, b);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 2) === 'BM') return 'image/bmp';
  if (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*') return 'image/tiff';
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'image/x-icon';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (['avif', 'avis'].includes(brand)) return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'].includes(brand)) return 'image/heic';
    if (['mif1', 'msf1'].includes(brand)) return 'image/heif';
  }
  if (buf.subarray(4, 12).equals(Buffer.from([0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))) return 'image/jp2';
  if ((buf[0] === 0xff && buf[1] === 0x0a) || ascii(4, 8) === 'JXL ') return 'image/jxl';
  return null;
}

// Formats sniffImageType() recognises: a file claiming to be one of these
// whose bytes don't match is not really that image.
const SNIFFABLE = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff',
  'image/x-icon', 'image/avif', 'image/heic', 'image/heif', 'image/jp2', 'image/jxl',
]);

// Extensions of formats without a reliable signature (camera RAW and similar).
const EXT_TO_MIME = {
  dng: 'image/x-adobe-dng', cr2: 'image/x-canon-cr2', cr3: 'image/x-canon-cr3', nef: 'image/x-nikon-nef',
  arw: 'image/x-sony-arw', orf: 'image/x-olympus-orf', rw2: 'image/x-panasonic-rw2', raf: 'image/x-fuji-raf',
  pef: 'image/x-pentax-pef', srw: 'image/x-samsung-srw', raw: 'image/x-raw', tga: 'image/x-tga',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic', heif: 'image/heif',
  avif: 'image/avif', ico: 'image/x-icon', jp2: 'image/jp2', jxl: 'image/jxl',
};

// Returns the image type to store, or null when the body is not an acceptable image.
function resolveImageType(buf, declaredType, fileName) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const sniffed = sniffImageType(buf);
  if (sniffed) return sniffed;
  const declared = String(declaredType || '').split(';')[0].trim().toLowerCase();
  if (/^image\/[a-z0-9.+-]+$/.test(declared) && !declared.includes('svg') && !SNIFFABLE.has(declared)) return declared;
  const ext = path.extname(String(fileName || '')).slice(1).toLowerCase();
  const fromExt = EXT_TO_MIME[ext];
  return fromExt && !SNIFFABLE.has(fromExt) ? fromExt : null;
}

module.exports = { sniffImageType, resolveImageType };
