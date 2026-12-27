import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

async function main() {
  const source = join(process.env.MAKEFUN_BOT_DIR || '/bot', 'PREDICTED.json');
  const output = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const info = await stat(source);
  if (!info.isFile() || info.size > 16384) throw new Error('Invalid receipt file');
  const bytes = await readFile(source);
  if (bytes.length > 16384) throw new Error('Receipt exceeds 16384 bytes');
  const receipt = JSON.parse(bytes.toString('utf8'));
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Receipt must be a JSON object');
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'PREDICTED.json'), bytes);
}

main().catch(() => {
  console.error('Unable to copy PREDICTED.json to the output directory.');
  process.exitCode = 1;
});
