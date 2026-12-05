import { InvalidArgumentError, program } from "commander";
import { ConfigError, loadConfig } from "./config";
import { log } from "./logger";
import { startServer } from "./server";

const VERSION = "1.0";

function positiveNumber(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0)
    throw new InvalidArgumentError("Must be a number >= 0.");
  return n;
}

function port(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535)
    throw new InvalidArgumentError("Must be a port number.");
  return n;
}

program
  .name("tile-relay-server")
  .description("A tile relay server")
  .version(VERSION);

program
  .command("serve")
  .description("Serve tiles from a the specified config.")
  .option(
    "-c, --config <tile config json>",
    "The path to the tile config json file.",
    "tileconfig.json",
  )
  .option("-p, --port <port>", "The port to listen on.", port, 8080)
  .option("--host <host>", "The hostname/address to listen on.", "0.0.0.0")
  .option(
    "-s, --stats-interval <minutes>",
    "How often to log the statistics, in minutes (0 disables logging).",
    positiveNumber,
    15,
  )
  .option(
    "-t, --upstream-timeout <seconds>",
    "Timeout for one upstream request, in seconds.",
    positiveNumber,
    10,
  )
  .option("--no-frontend", "Do not serve the demo frontend at /.")
  .action(
    async (args: {
      config: string;
      port: number;
      host: string;
      statsInterval: number;
      upstreamTimeout: number;
      frontend: boolean;
    }) => {
      log.info("Serving with config file: " + args.config);

      let config;
      try {
        config = await loadConfig(args.config);
      } catch (e) {
        if (e instanceof ConfigError) {
          log.fatal(e.message);
          process.exit(1);
        }
        throw e;
      }

      if (args.upstreamTimeout <= 0) {
        log.fatal("--upstream-timeout must be greater than 0.");
        process.exit(1);
      }

      await startServer({
        config,
        hostname: args.host,
        port: args.port,
        upstreamTimeoutMs: args.upstreamTimeout * 1000,
        statsIntervalMs: args.statsInterval * 60_000,
        frontend: args.frontend,
      });
    },
  );

program.parse();
