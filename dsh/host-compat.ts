/**
 * dsh host shim for the host-neutral utilities the core uses.
 *
 * WHY: the dsh bundle must not ship the pi agent package. The core's utility
 * surface lives in `src/host-utils.ts`; this module keeps the historical
 * `dsh/host-compat` import path (and the `@earendil-works/pi-coding-agent`
 * esbuild/tsconfig alias) working for the dsh build.
 *
 * @module dsh-hashline-edit/host-compat
 */
export * from "../src/host-utils.js";
