import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import AutoSettleDisabledAt from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import ProjectionThreadsSettled from "./Migrations/033_ProjectionThreadsSettled.ts";
import RepairBooleanSettledOverride from "./Migrations/077_RepairBooleanSettledOverride.ts";
import ForkCompatibility from "./forkProjectionCompatibility.ts";

interface MigrationRow {
  readonly migration_id: number;
  readonly name: string;
}

const readHistory = (sql: SqlClient.SqlClient) =>
  sql<MigrationRow>`
    SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 33
  `;

const hasForkState = (history: ReadonlyArray<MigrationRow>): boolean =>
  history.some(
    (row) =>
      (row.migration_id === 33 && row.name === "ProjectionThreadMessageReasoningText") ||
      (row.migration_id === 42 && row.name === "ForkProjectionCompatibility") ||
      (row.migration_id === 43 && row.name === "ProjectionThreadMessagePhase") ||
      (row.migration_id === 53 && row.name === "ForkUpstreamProjectionCompatibility") ||
      (row.migration_id === 77 && row.name === "ForkUpstreamProjectionCompatibility"),
  );

// Older fork builds used 33, 42/43, 53 and 77 for fork-specific migrations, so upstream's
// same-id migrations never ran. Repair only when such a ledger is present so a current database
// is never opened for writing just to discover there is nothing to do.
export const reconcileForkMigrations = Effect.fn("reconcileForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return [];
  if (!hasForkState(yield* readHistory(sql))) return [];
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const history = yield* readHistory(sql);
      const latestRecordedId = Math.max(0, ...history.map((row) => row.migration_id));
      const executed: Array<readonly [number, string]> = [];

      if (
        history.some(
          (row) => row.migration_id === 33 && row.name === "ProjectionThreadMessageReasoningText",
        )
      ) {
        if (latestRecordedId === 33) {
          // Nothing later ran, so let the normal runner apply upstream 33 and record its name.
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 33`;
        } else {
          yield* ProjectionThreadsSettled;
          yield* sql`UPDATE effect_sql_migrations SET name = 'ProjectionThreadsSettled' WHERE migration_id = 33`;
          executed.push([33, "ProjectionThreadsSettled"]);
        }
      }

      if (
        history.some(
          (row) =>
            (row.migration_id === 42 && row.name === "ForkProjectionCompatibility") ||
            (row.migration_id === 43 && row.name === "ProjectionThreadMessagePhase"),
        )
      ) {
        yield* ForkCompatibility;
      }

      if (
        history.some(
          (row) => row.migration_id === 77 && row.name === "ForkUpstreamProjectionCompatibility",
        )
      ) {
        yield* RepairBooleanSettledOverride;
        yield* sql`UPDATE effect_sql_migrations SET name = 'RepairBooleanSettledOverride' WHERE migration_id = 77`;
        executed.push([77, "RepairBooleanSettledOverride"]);
        return executed;
      }

      if (
        !history.some(
          (row) => row.migration_id === 53 && row.name === "ForkUpstreamProjectionCompatibility",
        )
      ) {
        return executed;
      }
      const valid = history
        .filter((row) => row.migration_id >= 53)
        .every(
          (row) =>
            (row.migration_id === 53 && row.name === "ForkUpstreamProjectionCompatibility") ||
            (row.migration_id === 54 && row.name === "ProjectionThreadsAutoSettleDisabledAt") ||
            (row.migration_id === 55 && row.name === "PullRequestFilesViewed"),
        );
      if (!valid) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Cannot upgrade fork with unexpected later migrations.",
        });
      }
      yield* ForkCompatibility;
      yield* PullRequestFilesViewed;
      executed.push([53, "PullRequestFilesViewed"]);
      if (!history.some((row) => row.migration_id === 54)) {
        yield* AutoSettleDisabledAt;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (54, 'ProjectionThreadsAutoSettleDisabledAt')`;
        executed.push([54, "ProjectionThreadsAutoSettleDisabledAt"]);
      }
      yield* sql`UPDATE effect_sql_migrations SET name = 'PullRequestFilesViewed' WHERE migration_id = 53`;
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 55 AND name = 'PullRequestFilesViewed'`;
      return executed;
    }),
  );
});
