import "dotenv/config";
import { chatsStore } from "../db/chats.store.js";

async function main() {
  const clerkId = "user_37qIO1lWnbFHGRVDOEbHWEgixwq";
  const start = Date.now();
  try {
    const summaries = await chatsStore.getChatSummaries(clerkId);
    console.log("getChatSummaries OK in", Date.now() - start, "ms");
    console.log("count:", summaries.length);
    for (const s of summaries as Array<Record<string, unknown>>) {
      console.log(
        " -",
        (s as { _id: string })._id,
        "| name:",
        JSON.stringify(s.name),
        "| lastMessage:",
        JSON.stringify(s.lastMessage),
      );
    }
  } catch (err) {
    console.error("getChatSummaries FAILED after", Date.now() - start, "ms:");
    console.error(err);
    process.exit(1);
  }
}

main();
