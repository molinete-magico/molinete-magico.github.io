import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const publicRoot = path.join(root, 'public');
const clientRoot = path.join(root, 'dist/client/v2');
const destination = path.join(publicRoot, 'v2');

await mkdir(destination, { recursive: true });
await copyFile(path.join(clientRoot, 'main.js'), path.join(destination, 'client.js'));
await copyFile(path.join(clientRoot, 'main.css'), path.join(destination, 'client.css'));
const shell = await readFile(path.join(destination, 'index.source.html'), 'utf8');
await writeFile(path.join(destination, 'index.html'), shell);
await writeFile(
  path.join(publicRoot, 'index.html'),
  '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/v2/"><title>Writer</title><a href="/v2/">Abrir Writer</a></html>',
);
