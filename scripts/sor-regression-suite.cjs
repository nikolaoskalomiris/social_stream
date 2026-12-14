#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const packages = {
  lite: [
    ['scripts/sor-local-server-regressions.cjs'],
    ['scripts/lite-local-chat-relay-regressions.cjs'],
    ['scripts/lite-provider-status-relay-regressions.cjs'],
    ['scripts/lite-youtube-retry-regressions.cjs'],
    ['scripts/twitch-chat-metadata.test.cjs'],
    ['scripts/twitch-websocket-lifecycle.test.js'],
    ['tests/twitch-chatClient-subgift.test.js'],
    ['scripts/lite-ui-regressions.cjs'],
    ['scripts/lite-obs-modes-regressions.cjs'],
    ['scripts/lite-kick-removal-regressions.cjs'],
    ['scripts/youtube-live-chat-emotes-regressions.cjs'],
    ['scripts/lite-emote-rendering-regressions.cjs'],
    ['scripts/lite-creator-chat-regressions.cjs'],
    ['tests/lite-chat-previews.test.cjs'],
    ['scripts/youtube-own-broadcast-autoconnect.test.cjs']
  ],
  critical: [
    ['--test',
      'scripts/youtube-streaming-lifecycle.test.cjs',
      'tests/review-critical-regressions.test.cjs',
      'tests/youtube-polling-status.test.cjs',
      'tests/youtube-text-parser.test.cjs']
  ],
  upstreamKick: [
    ['tests/kick-badges-electron.test.cjs'],
    ['tests/kick-feed-security.test.cjs'],
    ['tests/kick-gifts-dom.test.js'],
    ['tests/kick-replies.test.js'],
    ['tests/kick-websocket-assets.test.js']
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

function getOptionalCommandSkipReason(command) {
  if (command.length !== 1 || command[0] !== 'tests/kick-badges-electron.test.cjs') {
    return null;
  }

  // This integration test exercises the separate SSApp Electron application.
  // Keep the upstream test unchanged, but do not fail the SoR suite when that
  // optional sibling checkout or its Electron test helper is unavailable.
  const appRoot = path.resolve(env.SSAPP_REPO || path.join(process.cwd(), '../ssapp'));
  const appPackage = path.join(appRoot, 'package.json');
  if (!fs.existsSync(appPackage)) {
    return 'SSApp checkout not found at ' + appRoot + ' (set SSAPP_REPO to its path)';
  }

  try {
    const appRequire = createRequire(appPackage);
    appRequire.resolve('playwright-core');
    appRequire.resolve('./tests/electron/helpers/electron-launch');
  } catch (error) {
    return 'SSApp Electron prerequisites unavailable at ' + appRoot + ': ' +
      (error && error.message ? error.message : String(error));
  }

  return null;
}

let passed = 0;
let skipped = 0;
const total = selected.reduce((sum, name) => sum + packages[name].length, 0);
for (const name of selected) {
  process.stdout.write('\n=== ' + labels[name] + ' ===\n');
  for (const command of packages[name]) {
    const skipReason = getOptionalCommandSkipReason(command);
    if (skipReason) {
      process.stdout.write('SKIP: node ' + command.join(' ') + ' (' + skipReason + ')\n');
      skipped += 1;
      continue;
    }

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
process.stdout.write(
  '\nPASS: ' + passed + '/' + (total - skipped) + ' executed regression commands.' +
  (skipped ? ' (' + skipped + ' optional command(s) skipped).\n' : '\n')
);
