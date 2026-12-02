import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const sha256 = data => createHash('sha256').update(data).digest('hex');

test('node-gyp installs headers from a local tarball and verifies streamed downloads', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'gharmonize-node-gyp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const version = '22.99.0';
  const release = `node-v${version}`;
  const filename = `${release}-headers.tar.gz`;
  const tarball = path.join(root, filename);
  const header = 'include/node/fixture.h';
  const contents = `#define GHARMONIZE_FIXTURE 1\n/* ${randomBytes(2048).toString('hex')} */\n`;

  await mkdir(path.join(root, release, 'include', 'node'), { recursive: true });
  await writeFile(path.join(root, release, header), contents);
  const tar = require('tar');
  await tar.create({ file: tarball, cwd: root, gzip: true }, [release]);
  const archive = await readFile(tarball);
  const padding = Buffer.alloc(1024);
  const library = Buffer.from('node.lib test fixture');
  let archiveHash = sha256(Buffer.concat([archive, padding]));

  const server = createServer((request, response) => {
    switch (request.url) {
      case `/v${version}/${filename}`:
        response.write(archive);
        setTimeout(() => response.end(padding), 50);
        break;
      case `/v${version}/win-x64/node.lib`:
        response.end(library);
        break;
      case `/v${version}/SHASUMS256.txt`:
        response.end(`${archiveHash}  ${filename}\n${sha256(library)}  win-x64/node.lib\n`);
        break;
      default:
        response.writeHead(404).end();
    }
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const nodeGyp = require.resolve('node-gyp/bin/node-gyp.js');
  const distUrl = `http://127.0.0.1:${server.address().port}`;
  const install = (directory, ...options) => run(process.execPath, [
    nodeGyp, 'install', `--target=${version}`, '--arch=x64',
    `--devdir=${path.join(root, directory)}`, `--dist-url=${distUrl}`, ...options
  ], { timeout: 15_000 });

  await install('local', `--tarball=${tarball}`);
  assert.equal(await readFile(path.join(root, 'local', version, header), 'utf8'), contents);
  await install('download');
  assert.equal(await readFile(path.join(root, 'download', version, header), 'utf8'), contents);
  archiveHash = '0'.repeat(64);
  await assert.rejects(install('bad-checksum'), /local checksum .* not match remote/);
});
