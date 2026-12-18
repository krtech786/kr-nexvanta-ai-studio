import zlib from 'node:zlib';

/**
 * Dependency-free, local document text extraction for TXT/PDF/DOCX/XLSX attachments.
 *
 * ZIP-based Office formats are read with a bounded central-directory parser; PDFs use a
 * conservative content-stream extractor for uncompressed and FlateDecode streams. Scanned
 * PDFs still require OCR (handled separately for images), and unsupported/corrupt files return
 * an explicit extraction error instead of fabricated text.
 */

const MAX_ENTRIES = 512;
const MAX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_CHARS = 200_000;

function cleanText(text) {
  return String(text || '')
    .replace(/\0/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, '\'')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/gi, '&');
}

function xmlText(xml) {
  return decodeXml(
    String(xml || '')
      .replace(/<w:tab\b[^>]*\/?>/gi, '\t')
      .replace(/<w:br\b[^>]*\/?>/gi, '\n')
      .replace(/<\/w:p\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  );
}

function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) return null;
  let eocd = -1;
  const min = Math.max(0, buffer.length - 22 - 65_535);
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buffer.readUInt16LE(eocd + 10);
  if (!count || count > MAX_ENTRIES) return null;
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    total += uncompressedSize;
    if (total > MAX_UNCOMPRESSED_BYTES) return null;
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8').replace(/\\/g, '/');
    offset += 46 + nameLength + extraLength + commentLength;
    if (!name || name.startsWith('/') || name.split('/').includes('..')) continue;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    try {
      const data = method === 0
        ? Buffer.from(compressed)
        : method === 8
          ? zlib.inflateRawSync(compressed, { maxOutputLength: MAX_UNCOMPRESSED_BYTES })
          : null;
      if (data) entries.set(name, data);
    } catch { /* skip one corrupt entry; callers report missing text explicitly */ }
  }
  return entries;
}

function extractDocx(buffer) {
  const entries = readZipEntries(buffer);
  if (!entries) return { text: null, error: 'DOCX is not a readable ZIP package' };
  const parts = [];
  const ordered = [
    'word/document.xml',
    ...[...entries.keys()].filter((name) => /^word\/(header|footer)\d*\.xml$/i.test(name)).sort(),
  ];
  for (const name of ordered) {
    const xml = entries.get(name)?.toString('utf8');
    if (xml) parts.push(xmlText(xml));
  }
  const text = cleanText(parts.join('\n'));
  return text ? { text } : { text: null, error: 'No embedded text found in DOCX document.xml' };
}

function extractXlsx(buffer) {
  const entries = readZipEntries(buffer);
  if (!entries) return { text: null, error: 'XLSX is not a readable ZIP package' };
  const shared = [];
  const sharedXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') || '';
  for (const match of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
    shared.push([...match[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((part) => decodeXml(part[1])).join(''));
  }

  const sheets = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const lines = [];
  for (const sheetName of sheets) {
    const xml = entries.get(sheetName).toString('utf8');
    lines.push(`Sheet: ${sheetName.split('/').pop()}`);
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells = [];
      for (const cell of row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cell[1] || '';
        const body = cell[2] || '';
        const inline = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((part) => decodeXml(part[1])).join('');
        if (inline) { cells.push(inline); continue; }
        const value = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i)?.[1];
        if (value === undefined) { cells.push(''); continue; }
        if (/\bt\s*=\s*"s"/i.test(attrs)) cells.push(shared[Number(decodeXml(value))] || '');
        else cells.push(decodeXml(value));
      }
      if (cells.some((cell) => cell.trim())) lines.push(cells.join('\t'));
    }
  }
  const text = cleanText(lines.join('\n'));
  return text ? { text } : { text: null, error: 'No cell text found in XLSX workbook' };
}

function decodePdfLiteral(literal) {
  const bytes = [];
  for (let i = 0; i < literal.length; i += 1) {
    const ch = literal[i];
    if (ch !== '\\') { bytes.push(literal.charCodeAt(i) & 0xff); continue; }
    const next = literal[++i];
    if (next === 'n') bytes.push(10);
    else if (next === 'r') bytes.push(13);
    else if (next === 't') bytes.push(9);
    else if (next === 'b') bytes.push(8);
    else if (next === 'f') bytes.push(12);
    else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0));
    else if (/[0-7]/.test(next || '')) {
      let octal = next;
      for (let j = 0; j < 2 && /[0-7]/.test(literal[i + 1] || ''); j += 1) octal += literal[++i];
      bytes.push(Number.parseInt(octal, 8) & 0xff);
    } else if (next !== '\n' && next !== '\r') bytes.push((next || '').charCodeAt(0) & 0xff);
  }
  const buf = Buffer.from(bytes);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return buf.subarray(2).toString('utf16le');
  return buf.toString('latin1');
}

function pdfStreamText(stream) {
  const source = stream.toString('latin1');
  const parts = [];
  const literal = String.raw`\((?:\\.|[^()\\])*\)`;
  const hex = String.raw`<<[0-9A-Fa-f\s]+>>`.replace('<<', '<').replace('>>', '>');
  const stringPattern = `(?:${literal}|${hex})`;
  for (const match of source.matchAll(new RegExp(`(${stringPattern})\\s*(?:Tj|'|")`, 'g'))) {
    const token = match[1];
    parts.push(token.startsWith('(') ? decodePdfLiteral(token.slice(1, -1)) : Buffer.from(token.slice(1, -1).replace(/\s+/g, ''), 'hex').toString('latin1'));
  }
  for (const match of source.matchAll(/\[((?:[^\]])*)]\s*TJ/g)) {
    const strings = [...match[1].matchAll(new RegExp(stringPattern, 'g'))].map((part) => {
      const token = part[0];
      return token.startsWith('(') ? decodePdfLiteral(token.slice(1, -1)) : Buffer.from(token.slice(1, -1).replace(/\s+/g, ''), 'hex').toString('latin1');
    });
    if (strings.length) parts.push(strings.join(''));
  }
  return parts.join('\n');
}

function extractPdf(buffer) {
  const raw = buffer.toString('latin1');
  const streams = [];
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = streamPattern.exec(raw)) && streams.length < 200) {
    const compressed = Buffer.from(match[1], 'latin1');
    let decoded = null;
    try { decoded = zlib.inflateSync(compressed); } catch { decoded = compressed; }
    streams.push(decoded);
  }
  const text = cleanText(streams.map(pdfStreamText).join('\n'));
  return text
    ? { text }
    : { text: null, error: 'No embedded PDF text found (scanned/image PDFs require OCR)' };
}

export function extractDocumentText(buffer, { filename = '', mime = '', kind = '' } = {}) {
  const name = String(filename || '').toLowerCase();
  const type = String(mime || '').toLowerCase();
  try {
    if (kind === 'pdf' || name.endsWith('.pdf') || type === 'application/pdf') {
      const result = extractPdf(buffer);
      return { text: result.text, meta: { extraction: 'pdf-content-streams', ...(result.error ? { extraction_error: result.error } : {}) } };
    }
    if (name.endsWith('.docx') || type.includes('wordprocessingml')) {
      const result = extractDocx(buffer);
      return { text: result.text, meta: { extraction: 'docx-xml', ...(result.error ? { extraction_error: result.error } : {}) } };
    }
    if (name.endsWith('.xlsx') || type.includes('spreadsheetml')) {
      const result = extractXlsx(buffer);
      return { text: result.text, meta: { extraction: 'xlsx-xml', ...(result.error ? { extraction_error: result.error } : {}) } };
    }
    if (kind === 'text' || type.startsWith('text/') || /\.(txt|md|csv|log)$/i.test(name)) {
      const text = cleanText(buffer.toString('utf8'));
      return { text: text || null, meta: { extraction: 'utf8', ...(text ? {} : { extraction_error: 'Text file contained no readable text' }) } };
    }
  } catch (err) {
    return { text: null, meta: { extraction_error: err.message } };
  }
  return { text: null, meta: {} };
}

export { readZipEntries };
