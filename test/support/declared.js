import { declareOnce, opaqueOrderHold } from '../../lib/script-include.js';

export const isRunClockHold = (code) => typeof code === 'string' && /\nreturn LevelSeed\.HoldRunClock\(\d+, \d+\);$/.test(code);

export const declaredOrChecked = (once) => (code) => code === once.full || code === once.code(new Set());
export const isOrderHold = declaredOrChecked(opaqueOrderHold());
export const isLevelSeedHold = declaredOrChecked(declareOnce(['LevelSeed'], '\nLevelSeed.Hold();'));
