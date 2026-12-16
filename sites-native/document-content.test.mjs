import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from './vendor/jszip.cjs';
import { attachmentContent } from './attachment-content.mjs';

const analyze = (bytes, filename, body = {}) => attachmentContent(new Response(bytes), {
  body: { file_name: filename, ...body }, path: { message_id: 'om_test', file_key: 'file_test' }, query: { type: 'file' },
});
async function archive(entries) {
  const zip = new JSZip();
  for (const [part, xml] of Object.entries(entries)) zip.file(part, xml);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

test('docx and pptx analysis emits document text without files', async () => {
  for (const [name, part] of [['report.docx','word/document.xml'], ['deck.pptx','ppt/slides/slide2.xml']]) {
    const bytes = await archive({ [part]: '<doc><p><t>合同 &amp; Énergie</t></p></doc>' });
    const { content } = await analyze(bytes, name);
    assert.deepEqual(content.map(c => c.type), ['text','text']);
    assert.match(content[1].text, /合同 & Énergie/);
  }
});
test('xlsx reports sheet names, cell locations, shared strings and stored formulas', async () => {
  const bytes = await archive({
    'xl/workbook.xml': '<workbook><sheets><sheet name="预算" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet3.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><r><t>营</t></r><r><t>收</t></r></si></sst>',
    'xl/worksheets/sheet3.xml': '<sheet><row><c r="A1" t="s"><v>0</v></c><c r="B1"><f>5+7</f><v>12</v></c></row></sheet>',
  });
  const { content } = await analyze(bytes, 'book.xlsx');
  assert.match(content[1].text, /\[预算\]\nA1: 营收\nB1: =5\+7 → 12/);
});
test('pages can be reassembled and unknown binaries never become attachments by default', async () => {
  const sample = '甲'.repeat(19999) + '😀' + '乙'.repeat(1300);
  const first = await analyze(sample, 'work.csv');
  const next = JSON.parse(first.content[0].text).next_offset;
  const second = await analyze(sample, 'work.csv', { offset: next });
  assert.equal(first.content[1].text + second.content[1].text, sample);
  assert.equal(JSON.parse(second.content[0].text).next_offset, null);
  const unknown = await analyze(Uint8Array.of(0,2,3), 'work.bin');
  assert.equal(JSON.parse(unknown.content[0].text).content_type, 'unsupported');
  assert.deepEqual(unknown.content.map(c=>c.type), ['text']);
});
