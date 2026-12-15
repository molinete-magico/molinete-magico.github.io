import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const writerRoot = fileURLToPath(new URL('.', import.meta.url));
const repositoryRoot = path.resolve(writerRoot, '../..');
const sourcePublic = path.join(writerRoot, 'public');
const publicRoot = path.join(repositoryRoot, 'public');
const clientRoot = path.join(writerRoot, 'dist/client/v2');
const destination = path.join(publicRoot, 'v2');

await mkdir(destination, { recursive: true });
await copyFile(path.join(clientRoot, 'main.js'), path.join(destination, 'client.js'));
await copyFile(path.join(clientRoot, 'main.css'), path.join(destination, 'client.css'));
await copyFile(path.join(sourcePublic, 'writer.webmanifest'), path.join(publicRoot, 'writer.webmanifest'));
await copyFile(path.join(sourcePublic, 'writer-icon.svg'), path.join(publicRoot, 'writer-icon.svg'));
await copyFile(path.join(sourcePublic, 'favicon.svg'), path.join(publicRoot, 'favicon.svg'));
await copyFile(path.join(sourcePublic, 'service-worker.js'), path.join(publicRoot, 'service-worker.js'));

const shell = await readFile(path.join(sourcePublic, 'v2/index.source.html'), 'utf8');
await writeFile(path.join(destination, 'index.html'), shell);
await writeFile(
  path.join(publicRoot, 'index.html'),
  '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/v2/"><title>Writer</title><a href="/v2/">Abrir Writer</a></html>',
);
