// The real server, which dies the hard way as soon as a file named `die`
// is in the folder it serves.
import fs from 'node:fs';
import {Connection} from '../../src/lsp/connection.ts';
import {serve} from '../../src/lsp/server.ts';

setInterval(() => {
  if (fs.existsSync('die')) process.exit(7);
}, 20).unref();

process.exitCode = await serve(new Connection(process.stdin, process.stdout));
process.stdin.destroy();
