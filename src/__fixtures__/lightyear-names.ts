/** How the tests of this file name Lightyear movements (vitest-lightyear-names.ts). */
export const movementNames = { real: false, early: false, days: new Map<string, string>() };
/** Name the movements by their real keys, as the server does. Call it at the top of a test file. */
export const useMovementKeys = () => { movementNames.real = true; };
/** Refuse a reading that starts too late, as the server does, until the end of the test. */
export const needEarlyReading = () => { movementNames.early = true; };
