import { declareOnce, opaqueOrderHold } from '../../lib/script-include.js';

export const declaredOrChecked = (once) => (code) => code === once.full || code === once.code(new Set());
export const isOrderHold = declaredOrChecked(opaqueOrderHold());
export const isLevelSeedHold = declaredOrChecked(declareOnce(['LevelSeed'], '\nLevelSeed.Hold();'));
