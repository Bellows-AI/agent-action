import { appendFileSync, readFileSync } from 'node:fs';
import { realClock } from './board.js';
import { run } from './run.js';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => controller.abort());

process.exitCode = await run({
    env: process.env,
    fetch: globalThis.fetch,
    clock: realClock,
    readFile: (path) => readFileSync(path, 'utf8'),
    appendFile: (path, text) => appendFileSync(path, text),
    write: (line) => process.stdout.write(`${line}\n`),
    signal: controller.signal,
});
