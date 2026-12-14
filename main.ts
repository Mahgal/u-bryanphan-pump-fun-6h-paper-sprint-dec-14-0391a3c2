// Entry for the pump.fun 6H paper sprint, Dec 14 (top 10 paid).
//
// Run by the grader as `node /bot/main.ts`. The strategy lives
// in strategy.ts; the SDK shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte under vendor/ so the submitted repo
// is self-contained and the harness contract cannot drift.
//
// This file is deliberately thin: it wires the tuned strategy
// into the bot runner and does nothing else. All thresholds,
// filters, exits, the audit layer, and the selftest live in
// strategy.ts, where they can be read and checked in one
// place. If the runner ever needs a different tune, the
// change belongs there, not in a second copy here.

import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy, TUNE } from './strategy.ts';

await runBot(makeStrategy(TUNE));
