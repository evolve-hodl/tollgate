#!/usr/bin/env node
import { compareModels, runBench } from "./bench.js";
import { init, loadEnv } from "./home.js";
import { startServer } from "./server.js";
import { setupTelegram } from "./telegram-setup.js";

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "init":
    init();
    break;
  case "bench": {
    loadEnv();
    const option = (name: string) => {
      const i = args.indexOf(name);
      return i >= 0 ? args[i + 1] : undefined;
    };
    if (args.includes("--compare")) {
      const models = (option("--models") ?? "claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5").split(",");
      process.exitCode = (await compareModels(models, Number(option("--runs") ?? 3))) ? 0 : 1;
    } else {
      const result = await runBench({ intent: args.includes("--intent"), model: option("--model") });
      process.exitCode = result && result.failed === 0 ? 0 : 1;
    }
    break;
  }
  case "telegram":
    await setupTelegram().catch((error) => {
      console.error(String(error instanceof Error ? error.message : error));
      process.exitCode = 1;
    });
    break;
  case undefined:
  case "serve":
    // stdout belongs to the MCP protocol; everything human-readable goes to stderr.
    await startServer().catch((error) => {
      console.error(String(error instanceof Error ? error.message : error));
      process.exit(1);
    });
    break;
  default:
    console.error(`Unknown command "${command}". Use: tollgate [init | telegram | bench [--intent] [--model <id>] | bench --compare [--runs N] [--models a,b] | serve]`);
    process.exitCode = 1;
}
