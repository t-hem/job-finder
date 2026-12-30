import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { codeIn, findCode, isCodeEmailFor, parseMessage, recentMessages, type InboxMessage } from "../src/inbox.js";

const CODE_MAIL = [
  "From: Greenhouse <no-reply@us.greenhouse-mail.io>",
  "To: someone@example.com",
  "Subject: =?UTF-8?Q?Security_code_for_your_application_to_Acme_Robotics?=",
  "MIME-Version: 1.0",
  'Content-Type: multipart/alternative; boundary="b1"',
  "",
  "--b1",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "Copy and paste this code into the security code field on your applicati=",
  "on:",
  "",
  "aB3dE9xQ",
  "",
  "--b1",
  "Content-Type: text/html; charset=utf-8",
  "Content-Transfer-Encoding: base64",
  "",
  Buffer.from("<p>Copy and paste this code into the security code field:</p><h1>aB3dE9xQ</h1>").toString("base64"),
  "--b1--",
  "",
].join("\r\n");

test("a code email is read: headers decoded, parts joined, the code found and nothing else taken for one", () => {
  const message = parseMessage(Buffer.from(CODE_MAIL, "latin1"));
  assert.equal(message.headers.get("subject"), "Security code for your application to Acme Robotics");
  assert.match(message.text, /security code field on your application:/);
  assert.equal(codeIn(message.text), "aB3dE9xQ");
  assert.equal(codeIn("Your security code: K7P2M9QZ. It expires soon."), "K7P2M9QZ");
  assert.equal(codeIn("Thank you for applying to Acme\\nsecurity\\nApplying"), null, "ordinary words are not codes");
  const mail = { from: "Greenhouse <no-reply@us.greenhouse-mail.io>", subject: "Security code for your application to Acme Robotics", text: "" };
  assert.equal(isCodeEmailFor(mail, "Acme Robotics Inc."), true);
  assert.equal(isCodeEmailFor(mail, "Globex"), false, "another company's code is never used");
  assert.equal(isCodeEmailFor({ ...mail, from: "news@example.com", subject: "Your code review" }, "Acme Robotics"), false);
});

test("a short company name matches only its own code email, and a name with no usable word matches none", () => {
  const mail = (company: string) => ({ from: "Greenhouse <no-reply@us.greenhouse-mail.io>", subject: `Security code for your application to ${company}`, text: "" });
  assert.equal(isCodeEmailFor(mail("ABB"), "ABB"), true);
  assert.equal(isCodeEmailFor(mail("3M"), "3M"), true);
  assert.equal(isCodeEmailFor(mail("Acme Robotics"), "ABB"), false, "a short name no longer matches every code email");
  assert.equal(isCodeEmailFor(mail("Abbott"), "ABB"), false, "a fragment of another word is not a match");
  assert.equal(isCodeEmailFor(mail("Acme Robotics"), "Inc."), false, "nothing left to match: the code is asked of you");
  assert.equal(isCodeEmailFor(mail("Acme Robotics"), ""), false);
});

test("a common short word in a company's name does not match another company's code email", () => {
  const mail = { from: "Greenhouse <no-reply@us.greenhouse-mail.io>", subject: "Security code for your application to Acme Robotics",
    text: "Please enter this code in the application portal within 30 minutes." };
  for (const company of ["US Bank", "US Steel", "In Touch Media", "It Works", "We Build"]) assert.equal(isCodeEmailFor(mail, company), false, company);
  assert.equal(isCodeEmailFor(mail, "Acme Robotics, Inc."), true, "a legal suffix is left off");
  assert.equal(isCodeEmailFor(mail, "acme   ROBOTICS"), true);
  assert.equal(isCodeEmailFor(mail, "Acme Robotics Europe"), false, "a longer name than the email gives is asked of you, not guessed");
  assert.equal(isCodeEmailFor({ ...mail, subject: "Security code for your application to Société Générale" }, "Societe Generale"), true, "accents do not matter");
});

test("findCode takes the newest code email for the company since the send, skipping codes already tried", async () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 20, 12, minutes));
  const mail = (uid: number, minutes: number, company: string, code: string): InboxMessage =>
    ({ uid, receivedAt: at(minutes), from: "no-reply@us.greenhouse-mail.io", subject: `Security code for your application to ${company}`, text: `Code:\n${code}` });
  const messages = [mail(3, 9, "Globex", "GLOBEX01"), mail(2, 8, "Acme Robotics", "NEWER222"), mail(1, 7, "Acme Robotics", "OLDER111")];
  const read = async () => messages;
  const config = { host: "x", user: "u", password: "p" };
  assert.equal((await findCode(config, { since: at(0), company: "Acme Robotics" }, read))?.code, "NEWER222");
  assert.equal((await findCode(config, { since: at(0), company: "Acme Robotics", exclude: ["NEWER222"] }, read))?.code, "OLDER111");
  assert.equal(await findCode(config, { since: at(0), company: "Initech" }, read), null);
});

test("the IMAP client logs in, opens the inbox read-only and fetches without marking anything read", async (t) => {
  const commands: string[] = [];
  const raw = Buffer.from(CODE_MAIL, "latin1");
  const server = net.createServer(socket => {
    socket.write("* OK fake IMAP ready\r\n");
    let pending = "";
    socket.on("data", chunk => {
      pending += chunk.toString("latin1");
      let end: number;
      while ((end = pending.indexOf("\r\n")) >= 0) {
        const line = pending.slice(0, end); pending = pending.slice(end + 2);
        const [tag, verb, ...rest] = line.split(" ");
        commands.push(`${verb} ${verb === "LOGIN" ? "***" : rest.join(" ")}`.trim());
        if (verb === "LOGIN") socket.write(rest.join(" ") === '"code@example.com" "pass\\"word"' ? `${tag} OK logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        else if (verb === "EXAMINE") socket.write(`* 2 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
        else if (verb === "UID" && rest[0] === "SEARCH") socket.write(`* SEARCH 41 42\r\n${tag} OK done\r\n`);
        else if (verb === "UID" && rest[0] === "FETCH") {
          socket.write(`* 1 FETCH (UID 41 INTERNALDATE "20-Dec-2026 11:00:00 +0000" BODY[] {${raw.length}}\r\n`);
          socket.write(raw); socket.write(")\r\n");
          socket.write(`* 2 FETCH (UID 42 INTERNALDATE "20-Dec-2026 12:05:00 +0000" BODY[] {${raw.length}}\r\n`);
          socket.write(raw); socket.write(")\r\n");
          socket.write(`${tag} OK done\r\n`);
        } else if (verb === "LOGOUT") { socket.write(`* BYE\r\n${tag} OK bye\r\n`); socket.end(); }
        else socket.write(`${tag} BAD unknown\r\n`);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as net.AddressInfo).port;
  const config = { host: "127.0.0.1", port, tls: false, user: "code@example.com", password: 'pass"word' };
  const messages = await recentMessages(config, new Date(Date.UTC(2026, 11, 20, 12, 0)));
  assert.deepEqual(messages.map(message => message.uid), [42], "only what arrived since the send");
  assert.equal(codeIn(messages[0]!.text), "aB3dE9xQ");
  assert.ok(commands.includes("EXAMINE INBOX"), "read-only");
  assert.ok(commands.some(command => command.includes("BODY.PEEK[]")), "fetched without setting \\Seen");
  assert.ok(!commands.some(command => /STORE|EXPUNGE|COPY|MOVE|SELECT/.test(command)), "nothing is changed");
  await assert.rejects(recentMessages({ ...config, password: "wrong" }, new Date()), /refused LOGIN: \[AUTHENTICATIONFAILED\] Invalid credentials/);
  assert.ok(!commands.some(command => command.includes("wrong")), "the password is never echoed");
});
