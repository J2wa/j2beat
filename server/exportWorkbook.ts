// SpreadsheetML package parts for a workbook of inline values. Inline text keeps memory bounded
// and avoids treating saved annotation text as a formula or as an external spreadsheet link.
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const officeRelationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const partContentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function inlineText(value: string) {
  // Escape both reserved escape sequences and characters that XML 1.0 cannot encode.
  const escaped = value.replace(/_x[\da-f]{4}_/gi, match => `_x005F_${match.slice(1)}`)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDFFF]/gu,
      char => `_x${char.charCodeAt(0).toString(16).padStart(4,'0').toUpperCase()}_`);
  return xml(escaped).replaceAll('\r', '&#13;');
}

export const worksheetStart = `${declaration}<worksheet xmlns="${spreadsheet}"><sheetData>`;
export const worksheetEnd = '</sheetData></worksheet>';

export function worksheetRow(values: (string | number | boolean)[]) {
  const cells = values.map(value => {
    if (typeof value === 'number' && Number.isFinite(value)) return `<c><v>${value}</v></c>`;
    if (typeof value === 'boolean') return `<c t="b"><v>${Number(value)}</v></c>`;
    return `<c t="inlineStr"><is><t xml:space="preserve">${inlineText(String(value))}</t></is></c>`;
  });
  return `<row>${cells.join('')}</row>`;
}

export function workbookParts(names: string[]) {
  const sheets = names.map((name, index) => ({ name:xml(name), id:index + 1 }));
  const relationship = (id: number, type: string, target: string) =>
    `<Relationship Id="rId${id}" Type="${officeRelationships}/${type}" Target="${target}"/>`;
  return [
    { path:'[Content_Types].xml', data:`${declaration}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="${partContentType}.sheet.main+xml"/>` +
      sheets.map(({id}) => `<Override PartName="/xl/worksheets/sheet${id}.xml" ContentType="${partContentType}.worksheet+xml"/>`).join('') + '</Types>' },
    { path:'_rels/.rels', data:`${declaration}<Relationships xmlns="${packageRelationships}">` +
      relationship(1,'officeDocument','xl/workbook.xml') + '</Relationships>' },
    { path:'xl/workbook.xml', data:`${declaration}<workbook xmlns="${spreadsheet}" xmlns:r="${officeRelationships}"><sheets>` +
      sheets.map(({name,id}) => `<sheet name="${name}" sheetId="${id}" r:id="rId${id}"/>`).join('') + '</sheets></workbook>' },
    { path:'xl/_rels/workbook.xml.rels', data:`${declaration}<Relationships xmlns="${packageRelationships}">` +
      sheets.map(({id}) => relationship(id,'worksheet',`worksheets/sheet${id}.xml`)).join('') + '</Relationships>' },
  ];
}
