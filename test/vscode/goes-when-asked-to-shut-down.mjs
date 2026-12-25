// A server that is gone before it has answered `shutdown`: it ends as soon
// as it is asked, where the protocol has it answer and wait for `exit`.
import {Connection} from '../../src/lsp/connection.ts';

const connection = new Connection(process.stdin, process.stdout);
connection.onRequest('initialize', () => ({capabilities: {}}));
connection.onRequest('shutdown', () => process.exit(0));
