/** How the tests of this file name Lightyear movements (vitest-lightyear-names.ts). */
export const movementNames = { real: false, days: new Map<string, string>() };
/** Name the movements by their real keys, as the server does. Call it at the top of a test file. */
export const useMovementKeys = () => { movementNames.real = true; };
