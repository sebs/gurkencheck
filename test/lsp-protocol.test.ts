/**
 * What the language server does with a client that does not keep to the
 * protocol: frames that are wrong, messages that are not ones, requests out
 * of turn. None of it is what an editor sends on a good day, and none of it
 * may leave the server unable to hear the next thing said.
 */
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {Connection, frame} from '../src/lsp/connection.ts';

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** One end, with the bytes to it written by hand and the messages from it read back. */
function end(): {connection: Connection; input: PassThrough; sent: {id?: number | string | null; method?: string; result?: unknown; error?: {code: number; message: string}}[]; problems: string[]} {
  const input = new PassThrough();
  const output = new PassThrough();
  const connection = new Connection(input, output);
  const sent: {id?: number | string | null; method?: string; result?: unknown; error?: {code: number; message: string}}[] = [];
  const problems: string[] = [];
  connection.onProblem = (message) => problems.push(message);
  output.on('data', (chunk: Buffer) => {
    // One frame a write, as the connection writes them.
    sent.push(JSON.parse(chunk.toString('utf8').split('\r\n\r\n')[1]!) as (typeof sent)[number]);
  });
  return {connection, input, sent, problems};
}

test('a reply with a null error next to its result is an answer', async () => {
  const {connection, input, sent} = end();
  const answer = connection.request('client/registerCapability', {});
  await turn();
  input.write(frame({jsonrpc: '2.0', id: sent[0]!.id, result: null, error: null}));
  assert.equal(await answer, null);
});
