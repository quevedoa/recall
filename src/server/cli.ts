import { loadConfig } from "./config";
import { openDb } from "./db";
import { Storage } from "./storage";
import { backup, exportMarkdown, importMarkdown } from "./transfer";

try {
  process.loadEnvFile(".env");
} catch {}

const [command, target] = process.argv.slice(2);
const usage = "usage: npm run cli -- <backup <file.db> | export <dir> | import <dir>>";

if (!command || !target) {
  console.error(usage);
  process.exit(1);
}

const { db } = openDb(loadConfig().dbPath);
const storage = new Storage(db);

switch (command) {
  case "backup":
    await backup(db, target);
    console.log(`backed up to ${target}`);
    break;
  case "export":
    console.log(`exported ${exportMarkdown(storage, target)} notes to ${target}`);
    break;
  case "import": {
    const { imported, skipped } = importMarkdown(storage, target);
    console.log(`imported ${imported} notes`);
    if (skipped.length) console.log(`skipped:\n  ${skipped.join("\n  ")}`);
    break;
  }
  default:
    console.error(usage);
    process.exitCode = 1;
}
db.close();
