import { monotonicFactory } from "ulid";

const next = monotonicFactory();

/** ULID text id (sortable by creation time). */
export function newId(): string {
  return next();
}
