import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import "dotenv/config";
import mjml2html from "mjml";
import postmark, { Message } from "postmark";
import { htmlToText } from "html-to-text";
import { confirm } from "@inquirer/prompts";
import { throttledQueue, minutes } from "throttled-queue";

import { makeOptions } from "./mjml.mts";
import AirtableBase from "./airtable.mts";

const { values, positionals } = parseArgs({
  options: {
    test: {
      type: "boolean",
      short: "t",
    },
    dry: {
      type: "boolean",
    },
    // file should be emails separated by newlines
    exclude: {
      type: "string",
      short: "e",
    },
  },
  allowPositionals: true,
});
const emailName = positionals[0];
if (!emailName) throw new Error("Email name required");

if (values.test) {
  console.log("Test mode, disabling full send");
}

if (values.dry) {
  console.log("Dry run, emulating full send");
}

if (values.exclude) {
  console.log(`Excluding emails from ${values.exclude}`);
}
const excludeFile = values.exclude
  ? await fs.readFile(values.exclude, { encoding: "utf-8" })
  : "";
const excludes = excludeFile.split("\n");

try {
  await fs.access(path.resolve("content", emailName));
} catch (error) {
  throw new Error(`Couldn't find directory content/${emailName}`);
}

const PRODUCTION_URL = "https://newsletter.bedstuystrong.com";

const mjmlPath = path.resolve("content", `${emailName}/index.mjml`);
const includePath = path.resolve("includes");

let mjml = await fs.readFile(mjmlPath, { encoding: "utf-8" });

const assets = (await fs.readdir(path.resolve("content", emailName))).filter(
  (filename) => !filename.endsWith(".mjml"),
);
for (const assetName of assets) {
  mjml = mjml.replaceAll(
    `"${assetName}"`,
    `"<%= it.static_url %>/${emailName}/${assetName}"`,
  );
}

const { html, errors, json } = await mjml2html(
  mjml,
  makeOptions(mjmlPath, includePath, {
    include_footer: true,
    static_url: PRODUCTION_URL,
    permalink: `${PRODUCTION_URL}/${emailName}`,
  }),
);
if (errors.length) {
  console.log(errors);
}

const subject = json.children
  .find((n) => n.tagName === "mj-head")
  ?.children.find((n) => n.tagName === "mj-title")?.content;
if (!subject) {
  throw new Error("Missing subject (<mj-title>)");
}

const text = htmlToText(html);

const createMessage = (to: string, test?: boolean) => ({
  To: to,
  From: "Bed-Stuy Survival Collective (Bed-Stuy Strong) <bedstuystrong@bedstuystrong.com>",
  Subject: test ? `[test] ${subject}` : subject,
  HtmlBody: html,
  TextBody: text,
  Tag: "newsletter",
  MessageStream: "broadcast",
});

const postmarkClient = new postmark.ServerClient(
  process.env.POSTMARK_SERVER_API_TOKEN!,
);
const TEST_LIST = process.env.TEST_EMAIL_LIST?.split(",") ?? [];
console.log("Test list:", TEST_LIST);
if (await confirm({ message: "Send test email?" })) {
  if (TEST_LIST.length === 0) throw new Error("need test emails");

  const testBatch = TEST_LIST.map((toEmail) => createMessage(toEmail, true));

  const testResult = await Promise.allSettled([
    postmarkClient.sendEmailBatch(testBatch),
  ]);
  console.log(testResult);

  await fs.writeFile(
    `${emailName}-test-send-log-${Date.now()}.json`,
    JSON.stringify(testResult),
    {
      encoding: "utf-8",
    },
  );
}

if (values.test) {
  process.exit();
}

if (
  await confirm({
    message: `Send real email?${values.dry ? " (dry run)" : ""}`,
  })
) {
  console.log("Fetching contact list...");
  const contactsTable = new AirtableBase("emails").table("contacts");
  const contacts = (
    await contactsTable._table
      .select({
        view: "not_suppressed",
        fields: ["email"],
      })
      .all()
  ).map((record) => contactsTable.normalize(record).email);
  // const contacts: string[] = JSON.parse(
  //   await fs.readFile("spam-resend-2026-10-20.json", { encoding: "utf-8" }),
  // );

  console.log(`Found ${contacts.length} contacts`);
  if (values.exclude) {
    console.log(`Excluding ${excludes.length} contacts`);
  }

  const messages = contacts
    .filter((toEmail) => !excludes.includes(toEmail))
    .map((toEmail) => createMessage(toEmail));

  const chunkSize = 75;
  const intervalMinutes = 1;
  const throttle = throttledQueue({
    maxPerInterval: 1,
    interval: minutes(intervalMinutes),
  });

  const chunks: Message[][] = [];

  const START_INDEX = 0;
  messages.splice(0, START_INDEX);

  while (messages.length > 0) {
    const chunk = messages.splice(0, chunkSize);
    chunks.push(chunk);
  }

  console.log(
    `Sending in ${chunks.length} chunks of ${chunkSize} every ${intervalMinutes} minutes`,
  );

  const sendResult = await Promise.allSettled(
    chunks.map((chunk, index) =>
      throttle(() => {
        console.log(`Sending chunk ${index}/${chunks.length}`);
        console.log(chunk.map((message) => message.To).slice(0, 3));
        if (values.dry) {
          return true;
        } else {
          return postmarkClient.sendEmailBatch(chunk);
        }
      }),
    ),
  );

  console.log(sendResult);

  await fs.writeFile(
    `${emailName}-send-log-${Date.now()}.json`,
    JSON.stringify(sendResult),
    {
      encoding: "utf-8",
    },
  );
}
