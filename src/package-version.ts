import { createRequire } from "node:module";

/** This package's version, as published. */
export const PACKAGE_VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
