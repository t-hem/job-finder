// Checks the code inbox (data/email-inbox.json): logs in, counts the last week's messages and
// lists Greenhouse code emails by subject. Never prints the password or a code.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readInboxConfig, recentMessages, codeIn, INBOX_FILE } from "../dist/inbox.js";
const dir = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../data");
const config = readInboxConfig(dir);
if (!config) { console.log(`No usable ${path.join(dir, INBOX_FILE)}: it needs host, user and password.`); process.exit(1); }
try {
  const messages = await recentMessages(config, new Date(Date.now() - 7 * 86_400_000), { limit: 50 });
  console.log(`Logged in to ${config.host} as ${config.user}: ${messages.length} message(s) in the last week (up to 50 read).`);
  for (const message of messages.filter(m => /greenhouse/i.test(`${m.from} ${m.subject} ${m.text}`)))
    console.log(`- ${message.receivedAt.toISOString()} ${message.subject.slice(0, 100)} — ${codeIn(`${message.subject}\n${message.text}`) ? "a code was found" : "no code found"}`);
} catch (error) { console.log(`Could not read the inbox: ${error instanceof Error ? error.message : error}`); process.exit(1); }
