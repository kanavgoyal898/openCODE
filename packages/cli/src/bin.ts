#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { VERSION } from '@opencode/core/rpc';
import { editInEditor } from './editor.js';
import type { Io } from './io.js';
import { runCli } from './program.js';

const io: Io = {
  out: (t) => process.stdout.write(`${t}\n`),
  err: (t) => process.stderr.write(`${t}\n`),
  env: process.env,
  isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
  columns: process.stdout.isTTY ? process.stdout.columns : undefined,
  confirm: async (q) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return /^y(es)?$/i.test((await rl.question(`${q} [y/N] `)).trim());
    } finally {
      rl.close();
    }
  },
  edit: (text, name) => editInEditor(text, name, process.env),
};

process.exitCode = await runCli(process.argv.slice(2), io, { version: VERSION });
