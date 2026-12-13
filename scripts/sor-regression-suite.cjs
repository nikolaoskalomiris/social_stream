#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const packages = {
  lite: [
    ['scripts/sor-local-server-regressions.cjs'],
    ['scripts/lite-local-chat-relay-regressions.cjs'],
    ['scripts/twitch-chat-metadata.test.cjs'],
    ['scripts/twitch-websocket-lifecycle.test.js'],
    ['tests/twitch-chatClient-subgift.test.js'],
    ['scripts/lite-ui-regressions.cjs'],
    ['scripts/lite-obs-modes-regressions.cjs'],
    ['scripts/lite-kick-removal-regressions.cjs'],
    ['scripts/lite-emote-rendering-regressions.cjs'],
    ['tests/lite-chat-previews.test.cjs'],
    ['scripts/youtube-own-broadcast-autoconnect.test.cjs']
  ],
  upstreamKick: [
    ['tests/kick-badges-electron.test.cjs'],
    ['tests/kick-feed-security.test.cjs'],
    ['tests/kick-gifts-dom.test.js'],
    ['tests/kick-replies.test.js'],
    ['tests/kick-websocket-assets.test.js']
  ],
  critical: [
    ['--test',
      'scripts/youtube-streaming-lifecycle.test.cjs',
      'tests/review-critical-regressions.test.cjs',
      'tests/youtube-polling-status.test.cjs',
      'tests/youtube-text-parser.test.cjs']
  ]
};

const labels = {
  lite: 'SoR Lite / local server / OAuth / relay / OBS / Twitch / YouTube',
  upstreamKick: 'Unmodified upstream Kick provider compatibility',
  critical: 'Cross-cutting critical and YouTube regressions'
};

function usage() {
  process.stdout.write(
    'Usage: node scripts/sor-regression-suite.cjs [--package=all|lite|upstream-kick|critical] [--list]\n' +
    'Default package: all\n'
  );
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  usage();
  process.exit(0);
}
if (args.includes('--list')) {
  for (const [name, commands] of Object.entries(packages)) {
    process.stdout.write('\n' + labels[name] + ' (' + name + ')\n');
    for (const command of commands) process.stdout.write('  node ' + command.join(' ') + '\n');
  }
  process.exit(0);
}

const packageArg = args.find(arg => arg.startsWith('--package='));
const requested = packageArg ? packageArg.slice('--package='.length) : 'all';
const aliases = { 'upstream-kick': 'upstreamKick' };
const selected = requested === 'all'
  ? Object.keys(packages)
  : [aliases[requested] || requested];

if (!selected.length || selected.some(name => !packages[name])) {
  usage();
  throw new Error('Unknown regression package: ' + requested);
}

// Validate the complete manifest before executing its first command.
for (const name of selected) {
  for (const command of packages[name]) {
    const testFiles = command[0] === '--test' ? command.slice(1) : command;
    for (const testFile of testFiles) {
      if (!fs.existsSync(testFile)) {
        throw new Error('Regression manifest references a missing test file: ' + testFile);
      }
    }
  }
}

const env = { ...process.env };
if (!env.NODE_PATH) {
  const localModules = path.join(os.homedir(), '.local', 'share', 'sor-playwright', 'node_modules');
  if (fs.existsSync(localModules)) env.NODE_PATH = localModules;
}

let passed = 0;
const total = selected.reduce((sum, name) => sum + packages[name].length, 0);
for (const name of selected) {
  process.stdout.write('\n=== ' + labels[name] + ' ===\n');
  for (const command of packages[name]) {
    const result = spawnSync(process.execPath, command, {
      cwd: process.cwd(),
      env,
      stdio: 'inherit'
    });
    if (result.error) {
      process.stderr.write('Failed to launch ' + command.join(' ') + ': ' + result.error.message + '\n');
      process.exit(1);
    }
    if (result.status !== 0) {
      process.stderr.write('FAILED: node ' + command.join(' ') + ' (exit ' + result.status + ')\n');
      process.exit(result.status || 1);
    }
    passed += 1;
  }
}
process.stdout.write('\nPASS: ' + passed + '/' + total + ' regression commands.\n');
