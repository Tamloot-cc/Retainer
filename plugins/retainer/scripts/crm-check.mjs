#!/usr/bin/env node
/**
 * Stop hook, run in the background (asyncRewake) after every turn. It decides
 * *when* to log: it asks a small model whether the turn holds something the
 * person's CRM should keep, and if so exits with code 2, which wakes Claude
 * with the message on stderr. Claude then decides *what* to write, following
 * the server's log_from_chat guide, which the message points it to.
 *
 * Retainer itself never calls a model: this runs on the person's machine,
 * through their own Claude Code sign-in. Every decision is logged to
 * crm-check.log in the plugin's data directory.
 *
 * Off switch: RETAINER_CRM_HOOK=off (in the environment or in the "env" of a
 * Claude Code settings file), or disable the plugin.
 */

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  classifierArgs,
  classifierEnvs,
  failureMessage,
  isAuthFailure,
  LOG_MAX_BYTES,
  lastTurn,
  promptsAfter,
  readClassifierOutput,
  recordFailure,
  recordSuccess,
  skipReason,
  turnText,
  WARNING_EVERY_MS,
  wakeMessage,
  withFinalReply,
} from './turn.mjs';

const WAKE = 2;
const CLASSIFIER_TIMEOUT_MS = 90_000;
/** Reading more than this of a transcript is wasted work: the turn is near its end. */
const TAIL_BYTES = 4 * 1024 * 1024;

const dataDir = process.env.CLAUDE_PLUGIN_DATA || join(homedir(), '.claude', 'retainer-plugin');
const logPath = join(dataDir, 'crm-check.log');
const statePath = join(dataDir, 'state.json');

function log(message) {
  try {
    appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Logging must never break the hook.
  }
}

/**
 * Moves the log to crm-check.log.1 once it passes LOG_MAX_BYTES. A rename is
 * one step, so a check in another session appending meanwhile loses nothing:
 * its line lands in one file or the other.
 */
function rotateLog() {
  try {
    if (statSync(logPath).size > LOG_MAX_BYTES) renameSync(logPath, `${logPath}.1`);
  } catch {
    // No log yet, or another check just moved it: either way, nothing to do.
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return { checked: {} };
  }
}

/** Keeps the last 200 sessions of a per-session map; older ones will never stop again. */
const keepLast = (bySession) => Object.fromEntries(Object.entries(bySession).slice(-200));

/**
 * Applies a change to the state as it is on disk now, not as this process
 * read it: checks in other sessions run at the same time and write it too.
 * It is written whole and renamed into place, so they never read half of it.
 */
function updateState(change) {
  const state = readState();
  state.checked ??= {};
  change(state);
  state.checked = keepLast(state.checked);
  if (state.failuresBySession) state.failuresBySession = keepLast(state.failuresBySession);
  try {
    const next = `${statePath}.${process.pid}`;
    writeFileSync(next, JSON.stringify(state));
    renameSync(next, statePath);
  } catch (error) {
    log(`could not save state: ${error.message}`);
  }
}

function readTail(path) {
  const size = statSync(path).size;
  const length = Math.min(size, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return buffer.toString('utf8');
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text);
}

const clip = (output) => output.slice(0, 300).replace(/\s+/g, ' ');

/**
 * Runs the classifier on the turn's text on the person's sign-in, and on the
 * environment's API key only when Claude Code is not signed in: any other
 * failure would fail the same way on the key, and bill its account.
 * `signedIn` says which ran; `logged` is what the log keeps of a failure.
 */
async function classify(text) {
  const [signIn, key] = classifierEnvs(process.env);
  const result = await runClassifier(text, signIn);
  if (result.ok || !key || !isAuthFailure(result.output)) {
    return { ...result, signedIn: true, logged: clip(result.output) };
  }
  const retry = await runClassifier(text, key);
  return {
    ...retry,
    signedIn: false,
    logged: `${clip(result.output)} | with the API key: ${clip(retry.output)}`,
  };
}

/** Runs the classifier with `claude -p` (see classifierArgs) in `env`. */
function runClassifier(text, env) {
  return new Promise((resolve) => {
    const child = spawn('claude', classifierArgs(), {
      env,
      cwd: homedir(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), CLASSIFIER_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, output: error.message, verdict: { log: false, what: '' } });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const result = readClassifierOutput(stdout, code ?? 1);
      resolve(result.ok ? result : { ...result, output: `${result.output}\n${stderr}`.trim() });
    });
    child.stdin.end(text);
  });
}

async function main() {
  if (process.env.RETAINER_CRM_HOOK === 'off') return 0;
  const input = await readStdin();
  if (input.stop_hook_active) return 0;
  const session = input.session_id ?? 'unknown';
  mkdirSync(dataDir, { recursive: true });
  rotateLog();
  const state = readState();
  state.checked ??= {};
  if (input.prompt_id && state.checked[session] === input.prompt_id) {
    log(`${session} skip: turn already checked`);
    return 0;
  }

  let turn;
  try {
    turn = input.transcript_path
      ? lastTurn(readTail(input.transcript_path), input.prompt_id)
      : null;
  } catch (error) {
    log(`${session} skip: cannot read transcript (${error.message})`);
    return 0;
  }
  turn = withFinalReply(turn, input.last_assistant_message);
  const reason = skipReason(turn, { checked: state.checked[session] });
  if (reason) {
    log(`${session} skip: ${reason}`);
    return 0;
  }
  // Saved before the slow classifier call, so a second Stop for this turn skips it.
  updateState((s) => {
    s.checked[session] = turn.id;
  });

  const result = await classify(turnText(turn));
  if (!result.ok) {
    log(`${session} classifier failed: ${result.logged}`);
    const auth = isAuthFailure(result.output);
    let outcome;
    updateState((s) => {
      // Not checked after all: a later Stop for this turn may try again.
      if (s.checked[session] === turn.id) delete s.checked[session];
      if (auth) {
        // An expired sign-in is said at once, at most once a day.
        outcome = { warn: Date.now() - (s.authWarnedAt ?? 0) > WARNING_EVERY_MS };
        if (outcome.warn) s.authWarnedAt = Date.now();
      } else {
        // Any other failure stays in the log, until it keeps happening in this session.
        outcome = recordFailure(s, session, Date.now());
      }
    });
    if (!outcome.warn) return 0;
    process.stderr.write(
      auth
        ? "Retainer's CRM check could not run: Claude Code's sign-in for `claude -p` has " +
            'expired. Tell the user, in one line, to run `claude auth login` in a terminal so ' +
            'turns keep being checked for CRM updates. Do nothing else.'
        : failureMessage(outcome.failures),
    );
    return WAKE;
  }
  // Read again: another session may have failed while the classifier ran.
  const current = readState();
  if ((result.signedIn && current.authWarnedAt) || current.failuresBySession?.[session]) {
    updateState((s) => recordSuccess(s, session, result));
  }

  const { verdict } = result;
  log(`${session} ${verdict.log ? 'log' : 'no'}: ${verdict.what || '-'}`);
  if (!verdict.log) return 0;

  let later = 0;
  try {
    later = promptsAfter(readTail(input.transcript_path), turn.id);
  } catch {
    later = null;
  }
  process.stderr.write(wakeMessage(session, turn.id ?? Date.now(), later));
  return WAKE;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    log(`error: ${error?.stack ?? error}`);
    process.exit(0);
  },
);
