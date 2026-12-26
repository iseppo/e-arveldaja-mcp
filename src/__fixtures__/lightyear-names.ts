/** How the tests of this file name Lightyear movements (vitest-lightyear-names.ts). */
export const movementNames = { real: true, days: new Map<string, string>() };
/** Only for isolated arithmetic and input-validation examples using short broker references. */
export const useShortNames = () => { movementNames.real = false; };
/** Name the movements by their real keys, as the server does. Call it at the top of a test file. */
export const useMovementKeys = () => { movementNames.real = true; };
