import { Cache } from "../cache.js";

/** The process-wide resource cache (keys start with the connection's cache namespace). */
export const cache = new Cache(300);
