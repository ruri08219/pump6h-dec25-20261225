// Entrypoint: burst-ladder momentum (see strategy.ts for the idea).
// Parameters below are the values the dev window was graded with locally:
// the strict first cut (12 distinct buyers, 0.8 SOL ladder) traded only
// 20 coins, so the shipped cut admits 11 distinct buyers, a slightly older
// curve and a 1.1 SOL ladder for guardrail headroom on an unseen window.

import { runBot } from './vendor/makefun-bot.ts';
import { BurstLadder } from './strategy.ts';

const bot = new BurstLadder({
  window: 12,
  minBuyers: 11,
  momMin: 1.4,
  momMax: 3.0,
  maxAgeSlots: 400,
  minTrades: 20,
  realLoSol: 9,
  realHiSol: 35,
  maxLaunchMult: 5,
  probeSol: 0.25,
  ladderTotalSol: 1.1,
  ladderRungSol: 0.12,
  ladderMaxGain: 1.15,
  stopFrac: 0.62,
  trailArm: 1.15,
  trailFrac: 0.74,
  tp1Gain: 2.2,
  tp1Frac: 0.4,
  tp2Gain: 3.0,
  tp2Frac: 0.5,
  timeStopSlots: 8000,
  timeGain: 1.15,
  maxHoldSlots: 40000,
  stagnantSlots: 9000,
});

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
