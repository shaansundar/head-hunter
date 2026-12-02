import { ActionGateway, createLogger, type Logger } from "@hh/core";
import { PgGatewayStore, publish } from "@hh/db";

export interface WorkerContext {
  log: Logger;
  gateway: ActionGateway;
}

let ctx: WorkerContext | undefined;

export function workerContext(): WorkerContext {
  if (!ctx) {
    ctx = {
      log: createLogger("worker"),
      gateway: new ActionGateway({
        store: new PgGatewayStore(),
        onEvent: (row) =>
          publish({ type: "action", actionType: row.actionType, status: row.status, dryRun: row.dryRun, id: row.id }),
      }),
    };
  }
  return ctx;
}
