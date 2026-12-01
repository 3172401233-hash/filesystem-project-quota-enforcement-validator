#!/usr/bin/env node
// CLI: read a scenario JSON file ({ projects, inodes, events }) and print the
// quota attribution report. All filesystem state is simulated.
import { readFile } from 'node:fs/promises';
import { validate } from './engine.js';

const file = process.argv[2];
if (!file) {
  console.error('usage: node src/cli.js <scenario.json>');
  process.exit(2);
}

const scenario = JSON.parse(await readFile(file, 'utf8'));
const report = validate(
  { projects: scenario.projects, inodes: scenario.inodes },
  scenario.events ?? [],
);
console.log(JSON.stringify(report, null, 2));
