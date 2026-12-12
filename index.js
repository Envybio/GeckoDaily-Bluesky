import { postOnce, postBatch, postScheduled } from "./src/postOnce.js";
import { engageOnce } from "./src/engagement.js";
import { startScheduler } from "./src/scheduler.js";
import { deleteAllPosts } from "./src/deleteAllPosts.js";
import { likeExistingPosts } from "./src/likeExisting.js";
import { logger } from "./src/logger.js";

// Daily volume. Posts are spread EVENLY over each UTC day (86400 / 150 = one
// every 576 seconds) and the cap is enforced via data/state.json, so the bot
// can never exceed this number per day.
const DAILY_POST_COUNT = 150;
// Stop each run a little before GitHub's 6h job limit so state is committed
// cleanly; the next run continues on the same time grid.
const MAX_RUN_MS = 5.75 * 60 * 60 * 1000;

const args = process.argv.slice(2);
const dry = args.includes("--dry");

function getFlagValue(name, fallback) {
  const arg = args.find((a) => a.startsWith(`--${name}=`));
  if (!arg) return fallback;
  const val = arg.split("=")[1];
  return val === "forever" ? Infinity : Number(val);
}

// --loop=N repeats the run N times (use "forever" for an unbounded loop).
// --interval=S waits S seconds between repeats (default 5s — Cloudflare AI
// rate limits are generous, but there's no reason to hammer them back-to-back).
const loopCount = getFlagValue("loop", 1);
const intervalSec = getFlagValue("interval", 5);

function printHelp() {
  console.log(`
GeckoDaily Bluesky bot

Usage:
  node index.js --once                        Post one item now
  node index.js --once --dry                  Compose + validate a post but don't publish it
  node index.js --once --dry --loop=10        Preview 10 posts back-to-back, no Bluesky needed
  node index.js --once --loop=50               Post 50 items, fetching the content pool ONCE (efficient batch mode)
  node index.js --daily                        Post ${DAILY_POST_COUNT}/day on an even time grid (see top of index.js)
  node index.js --daily --dry                   Preview what a full daily batch would post, no Bluesky needed
  node index.js --purge-all-posts --dry         Preview EVERY post currently on the account (no deletes)
  node index.js --purge-all-posts --yes-delete-everything
                                                 Actually delete every post on the account. Irreversible.
  node index.js --like-existing                Like every post on the account that isn't liked yet
  node index.js --like-existing --max=500      ...but stop after 500 new likes (use --dry to preview)
  node index.js --engage                      Run one engagement (safe-liking) pass
  node index.js --engage --dry                Show what the engagement pass would search for
  node index.js --schedule                    Run forever, posting/engaging on a fixed cron schedule instead of a loop

Note: --dry mode never contacts Bluesky at all, so you can preview posts
on a loop before you've even set up a Bluesky app password. It still
fetches live content + checks links, so it needs network access.

Config lives in .env — see .env.example.
`);
}

async function main() {
  if (args.includes("--purge-all-posts")) {
    // Deliberately requires a separate explicit flag, not just --purge-all-posts
    // alone, so this can never fire by accident from a mistyped/copy-pasted
    // command. Irreversible — deletes every post on the account.
    if (!args.includes("--yes-delete-everything")) {
      logger.error(
        "Refusing to run: pass BOTH --purge-all-posts --yes-delete-everything to actually delete every post on this account (or add --dry to preview first)."
      );
      process.exitCode = 1;
      return;
    }
    const { total, deleted, failed } = await deleteAllPosts({ dry });
    logger.info(`Purge finished. total=${total} deleted=${deleted} failed=${failed}`);
    return;
  }

  if (args.includes("--like-existing")) {
    const max = getFlagValue("max", Infinity);
    const { scanned, liked, alreadyLiked, failed } = await likeExistingPosts({ dry, max });
    logger.info(`Like-existing finished. scanned=${scanned} liked=${liked} alreadyLiked=${alreadyLiked} failed=${failed}`);
    return;
  }

  if (args.includes("--daily")) {
    const { postedCount, failedCount } = await postScheduled({
      perDay: DAILY_POST_COUNT,
      maxRunMs: MAX_RUN_MS,
      dry,
    });
    logger.info(`Daily run done: ${postedCount} posted, ${failedCount} failed/skipped.`);
    return;
  }

  if (args.includes("--once")) {
    if (loopCount === 1) {
      const result = await postOnce({ dry });
      if (!result.posted) {
        logger.error("Run finished without posting:", result.reason);
        process.exitCode = 1;
      }
      return;
    }
    // loopCount > 1 (or "forever"): use the batch path so the content pool
    // is fetched once and reused, instead of re-fetching it before every post.
    await postBatch({
      count: loopCount === Infinity ? Number.MAX_SAFE_INTEGER : loopCount,
      intervalSec,
      dry,
    });
    return;
  }

  if (args.includes("--engage")) {
    await engageOnce({ dry });
    return;
  }

  if (args.includes("--schedule")) {
    startScheduler();
    return; // keep process alive via cron
  }

  printHelp();
}

main().catch((err) => {
  logger.error("Fatal error:", err);
  process.exitCode = 1;
});

