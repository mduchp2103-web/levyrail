import { AsyncLocalStorage } from "node:async_hooks";

/** Per-request state of the framework wrappers (request, tax decision). */
export const requestStore = new AsyncLocalStorage<unknown>();
