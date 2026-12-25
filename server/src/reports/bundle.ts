// A kept report's evidence (docs/roadmap.md "Report export", R5): one zip
// holding the report's data, in every format other tools read
// (shared/report/formats.ts), and the ORIGINAL of every picture it shows,
// with a SHA256SUMS file a reader checks with `sha256sum -c SHA256SUMS`.
// The report names each picture by the same hash (urn:sha256:...), so the
// bundle proves the pictures are the ones the claims were made on.
//
// The readable report is the .html file made beside it; this is what backs
// it up. Entries are stored whole (boards/zip.ts).
import { type ReportData, reportFiles } from '@digsite/shared';
import { scopeSentence } from '@digsite/shared/report/document';
import { originalKey } from '../boards/paths.ts';
import type { AddEntry } from '../boards/send-zip.ts';
import { uniqueNames } from '../boards/zip.ts';
import { storageFromEnv } from '../storage/index.ts';

const sha256 = (bytes: Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

const text = (s: string) => new TextEncoder().encode(s);

export async function writeBundle(
  data: ReportData,
  boardId: string,
  addEntry: AddEntry,
): Promise<void> {
  const sums: string[] = [];
  const add = async (name: string, bytes: Uint8Array, sum = sha256(bytes)) => {
    sums.push(`${sum}  ${name}`);
    await addEntry(name, bytes);
  };

  const storage = storageFromEnv();
  const shown = data.images.filter((img) => !img.missing);
  const names = uniqueNames(shown.map((img) => img.name));
  const gone: string[] = data.images
    .filter((img) => img.missing)
    .map((img) => `${img.name} (removed from the board)`);
  const differ: string[] = [];
  // Pictures first, each let go once sent: held until the README was
  // written, a report's originals were all in memory at once.
  for (const [i, img] of shown.entries()) {
    const bytes = await storage.get(originalKey(boardId, img.sha256));
    if (!bytes) {
      gone.push(`${img.name} (no original stored)`);
      continue;
    }
    const got = sha256(bytes);
    if (got !== img.sha256)
      differ.push(`${img.name}: cited ${img.sha256}, stored ${got}`);
    await add(`pictures/${names[i]}`, bytes, got);
  }

  const files = reportFiles(data);
  const readme = [
    data.title,
    '',
    scopeSentence(data),
    `Made by ${data.by}, ${data.at}.`,
    data.id ? `Kept by digsite as report ${data.id}.` : '',
    '',
    'What is here',
    '  report.json         the report, format digsite-report/1',
    '  annotations.jsonld  every claim as a W3C Web Annotation',
    '  claims.csv          every claim, one row each',
    '  graph.graphml       pictures and connections, for Gephi or yEd',
    '  pictures/           the original of every picture the report shows',
    '  SHA256SUMS          the SHA-256 of every file above',
    '',
    'To check nothing was changed:  sha256sum -c SHA256SUMS',
    'A picture is cited by its SHA-256 (urn:sha256:... in annotations.jsonld,',
    'sha256 in report.json), the same hash SHA256SUMS lists for its file.',
    ...(gone.length ? ['', 'Not included:', ...gone.map((g) => `  ${g}`)] : []),
    ...(differ.length
      ? [
          '',
          'Stored bytes differ from the cited hash:',
          ...differ.map((d) => `  ${d}`),
        ]
      : []),
    '',
  ].join('\n');

  await add('README.txt', text(readme));
  for (const [name, body] of Object.entries(files)) await add(name, text(body));
  await addEntry('SHA256SUMS', text(`${sums.join('\n')}\n`));
}
