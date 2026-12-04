import EmbeddedPostgres from "embedded-postgres";
import { access, mkdir } from "node:fs/promises";

async function main() {
  const databaseDir = ".local/postgres";
  await mkdir(".local", { recursive: true, mode: 0o700 });
  const pg = new EmbeddedPostgres({
    databaseDir,
    user: "taskroute",
    password: "taskroute-local",
    port: 5443,
    persistent: true,
    postgresFlags: ["-c", "listen_addresses=127.0.0.1"],
    initdbFlags: ["--locale=C", "--encoding=UTF8"],
  });

  if (!(await access(databaseDir + "/PG_VERSION").then(() => true, () => false))) {
    await pg.initialise();
  }
  await pg.start();
  console.log("Local PostgreSQL is listening at 127.0.0.1:5443.");
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await pg.stop();
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not start local PostgreSQL.");
  process.exitCode = 1;
});
