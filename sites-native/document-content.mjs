import JSZip from './vendor/jszip.cjs';
import sax from './vendor/sax.cjs';
import { RequestFailure } from './feishu-http.mjs';

const maxXml = 6_000_000;
const maxText = 1_500_000;
const tooLarge = () => new RequestFailure('Document exceeds the analysis limit. Request a private link or the original.', 413);

// Count actual inflated bytes as well as the size declared by the ZIP directory.
async function xmlPart(entry, budget) {
  if (entry._data.uncompressedSize > budget.left) throw tooLarge();
  return new Promise((resolve, reject) => {
    const stream = entry.internalStream('uint8array');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunks = [];
    stream.on('data', (chunk) => {
      try {
        budget.left -= chunk.length;
        if (budget.left < 0) throw tooLarge();
        chunks.push(decoder.decode(chunk, { stream: true }));
      } catch (error) { stream.pause(); reject(error); }
    }).on('error', reject).on('end', () => {
      try { chunks.push(decoder.decode()); resolve(chunks.join('')); } catch (error) { reject(error); }
    }).resume();
  });
}

function visit(xml, start, end, text) {
  const reader = sax.parser(true, { strictEntities: true });
  reader.ondoctype = () => { throw new Error('Unexpected document type declaration'); };
  let depth = 0;
  reader.onopentag = ({ name, attributes }) => {
    if (++depth > 256) throw tooLarge();
    start(name.split(':').pop(), attributes);
  };
  reader.onclosetag = (name) => { depth--; end(name.split(':').pop()); };
  reader.ontext = reader.oncdata = text;
  reader.write(xml).close();
}

async function officeText(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files);
  if (names.length > 4000) throw tooLarge();
  const budget = { left: maxXml };
  const parts = [];
  let length = 0;
  const add = (s) => { length += s.length; if (length > maxText) throw tooLarge(); parts.push(s); };
  const read = (name) => xmlPart(zip.file(name), budget);
  if (zip.file('xl/workbook.xml')) {
    const strings = [];
    let value = '', capture = false;
    if (zip.file('xl/sharedStrings.xml')) visit(await read('xl/sharedStrings.xml'),
      (n) => { if (n === 'si') value = ''; if (n === 't') capture = true; },
      (n) => { if (n === 'si') strings.push(value); if (n === 't') capture = false; },
      (s) => { if (capture) value += s; });
    const targets = new Map(), sheets = [];
    visit(await read('xl/_rels/workbook.xml.rels'), (n, a) => {
      if (n === 'Relationship' && a.TargetMode !== 'External') {
        const target = new URL(a.Target, 'https://office.invalid/xl/').pathname.slice(1);
        if (/^xl\/worksheets\/[^/]+\.xml$/.test(target)) targets.set(a.Id, target);
      }
    }, () => {}, () => {});
    visit(await read('xl/workbook.xml'), (n, a) => { if (n === 'sheet') sheets.push([a.name, targets.get(a['r:id'])]); }, () => {}, () => {});
    for (const [name, target] of sheets) {
      if (!target || !zip.file(target)) continue;
      add('\n[' + name + ']\n');
      let cell, field, formula;
      visit(await read(target), (n, a) => {
        if (n === 'c') { cell = a; value = ''; formula = ''; }
        if (cell && ['f', 't', 'v'].includes(n)) field = n;
      }, (n) => {
        if (n === field) field = null;
        if (n === 'c' && cell) {
          const resolved = cell.t === 's' ? strings[Number(value)] ?? '' : value;
          add((cell.r || '?') + ': ' + (formula ? '=' + formula + ' → ' : '') + resolved + '\n');
          cell = null;
        }
      }, (s) => { if (field === 'f') formula += s; else if (field) value += s; });
    }
    return { format: 'xlsx', text: parts.join(''), scope: 'Worksheet cells, raw values and stored formulas. Dates can be Excel serials; formulas are not recalculated.' };
  }
  const word = !!zip.file('word/document.xml');
  const files = word ? ['word/document.xml'] : names.filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a,b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  if (!files.length) return null;
  for (const file of files) {
    if (!word) add('\n[' + file.split('/').pop() + ']\n');
    let capture = false;
    visit(await read(file), (n) => {
      if (n === 't') capture = true;
      if (n === 'br' || n === 'cr') add('\n');
      if (n === 'tab') add('\t');
    }, (n) => { if (n === 't') capture = false; if (n === 'p') add('\n'); }, (s) => { if (capture) add(s); });
  }
  return { format: word ? 'docx' : 'pptx', text: parts.join(''), scope: word ? 'Main document text, including table paragraphs.' : 'Slide text by slide part. Graphics, notes and layout are omitted.' };
}

export async function documentText(bytes, filename, mime) {
  if (bytes[0] === 80 && bytes[1] === 75 && bytes[2] === 3 && bytes[3] === 4) {
    try { return await officeText(bytes); } catch (e) {
      if (e instanceof RequestFailure) throw e;
      throw new RequestFailure('Cannot extract this Office document. Request a private link or the original.', 422);
    }
  }
  const knownText = /\.(txt|md|csv|tsv|json|jsonl|xml|html?|log|ya?ml|srt|vtt)$/i.test(filename) ||
    mime.startsWith('text/') || ['application/json','application/xml'].includes(mime);
  if (!knownText) return null;
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' :
    bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
  try {
    const content = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (content.includes('\0')) return null;
    return { format: 'text', text: content, scope: 'Decoded source text.' };
  } catch { return null; }
}
