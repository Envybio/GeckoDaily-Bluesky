import { buildAllPools, verifyLinkLive } from "./contentSource.js";
import { loadState, saveState, markPosted, isNearDuplicate } from "./state.js";
import { selectItem } from "./selectItem.js";
import { composeBody, pickHashtags } from "./composer.js";
import { assemblePost, publishPost, likePost } from "./blueskyClient.js";
import { config } from "./config.js";
import { logger } from "./logger.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Composes + (optionally) publishes ONE post, given already-loaded pools
 * and state. Does NOT build pools, load state, or save state itself —
 * callers own that, so a batch run can reuse the same pools/state across
 * many posts instead of rebuilding everything from scratch every time.
 *
 * Mutates `state` in place (markPosted) so the caller just needs to persist
 * it whenever it wants (every post, every N posts, or once at the end).
 */
async function postOneFromPools(pools, state, { dry = false } = {}) {
  const MAX_ITEM_ATTEMPTS = 6;
  for (let i = 0; i < MAX_ITEM_ATTEMPTS; i++) {
    const item = selectItem(pools, state);
    if (!item) return { posted: false, reason: "no item selectable" };

    // Confirm the page this item links to actually resolves BEFORE we
    // spend anything else on it. Catches stale/garbage links that made it
    // past the domain/path sanity check in contentSource.js (e.g. a path
    // that matches /{slug}/... shape but the specific page was removed).
    // Off by default: every check is a live request to the website (and the
    // old vercel.app host 308-redirects, so it was TWO edge requests per
    // check). Items come from the site's own feed, so the links are already
    // trusted. Set VERIFY_LINKS=true to re-enable.
    const linkLive = process.env.VERIFY_LINKS === "true" ? await verifyLinkLive(item.pageUrl) : true;
    if (!linkLive) {
      logger.warn(`Skipping item ${item.id} — link did not resolve: ${item.pageUrl}`);
      markPosted(state, item.id, ""); // don't keep retrying the same dead link
      continue;
    }

    logger.info(`Attempting item ${item.id} (${item.type}/${item.category}) for ${item.species.slug}`);
    const result = composeBody(item);
    if (!result.ok) {
      logger.warn(`Rejected item ${item.id}: ${result.reason}. Trying another item.`);
      markPosted(state, item.id, "");
      continue;
    }

    if (isNearDuplicate(state, result.text)) {
      logger.warn(`Text for ${item.id} is a near-duplicate of a recent post. Trying another item.`);
      continue;
    }

    const hashtags = pickHashtags(item);
    const { text, facets } = assemblePost({
      body: result.text,
      pageUrl: item.pageUrl,
      pageLabel: item.pageLabel,
      hashtags,
    });

    if (dry) {
      logger.info("[DRY RUN] Would post:\n" + text);
    } else {
      const published = await publishWithRetry({ text, facets });
      logger.info("Posted to Bluesky:\n" + text);
      await likeOwnPost(published);
    }

    markPosted(state, item.id, text);
    return { posted: true, text, item: item.id };
  }
  return { posted: false, reason: "no valid item after retries" };
}

/** Likes the post we just published. Never throws — a failed like must not
 * count as a failed post or abort a batch. */
async function likeOwnPost(published) {
  if (!config.likeOwnPosts || !published?.uri || !published?.cid) return;
  try {
    await likePost({ uri: published.uri, cid: published.cid });
    logger.info(`Liked own post ${published.uri}`);
  } catch (err) {
    logger.warn(`Posted, but failed to like own post ${published.uri}:`, err.message);
  }
}

/** publishPost wrapped with a small retry/backoff so one flaky network
 * call (rate limit, blip, etc.) doesn't take down an entire multi-hundred-
 * post batch run. */
async function publishWithRetry({ text, facets }, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await publishPost({ text, facets });
    } catch (err) {
      if (i === attempts) throw err;
      const backoffMs = 2000 * i;
      logger.warn(`Publish failed (attempt ${i}/${attempts}): ${err.message}. Retrying in ${backoffMs}ms.`);
      await sleep(backoffMs);
    }
  }
}

/**
 * Runs one full posting cycle, building pools + loading/saving state
 * itself. This is the single-post entry point used by `npm run post` /
 * `--once` / `--dry`. For posting many times in one process (e.g. the
 * daily 450-post batch), use `postBatch` instead — it builds the content
 * pool ONCE and reuses it, rather than re-fetching all 6 species' APIs
 * (30 HTTP calls) before every single post.
 */
export async function postOnce({ dry = false } = {}) {
  const state = await loadState();
  const pools = await buildAllPools();

  const totalItems = Object.values(pools).reduce((n, p) => n + p.length, 0);
  logger.info(`Loaded ${totalItems} candidate items across ${Object.keys(pools).length} species.`);
  if (totalItems === 0) {
    logger.error("No content available from any species API — aborting run.");
    return { posted: false, reason: "empty content pool" };
  }

  const result = await postOneFromPools(pools, state, { dry });
  await saveState(state);
  return result;
}

/**
 * Posts `count` times in a single process run, fetching the live content
 * pool only ONCE up front and reusing it for every post — this is the
 * efficient path for a big daily batch (e.g. 450/day) instead of calling
 * postOnce() in a loop, which would rebuild the entire pool every time.
 *
 * State is saved every `saveEvery` posts (not just at the end) so a crash
 * or rate-limit abort partway through a long batch doesn't lose progress
 * on what's already been posted — the next run picks up cleanly.
 */
export async function postBatch({ count, intervalSec = 5, dry = false, saveEvery = 20 } = {}) {
  if (!Number.isFinite(count) || count <= 0) {
    throw new Error("postBatch requires a positive finite count");
  }

  const state = await loadState();
  const pools = await buildAllPools();

  const totalItems = Object.values(pools).reduce((n, p) => n + p.length, 0);
  logger.info(
    `Batch run: posting up to ${count} items (interval ${intervalSec}s) from a pool of ${totalItems} candidates.`
  );
  if (totalItems === 0) {
    logger.error("No content available from any species API — aborting batch run.");
    return { postedCount: 0, failedCount: 0 };
  }

  let postedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < count; i++) {
    logger.info(`--- batch post ${i + 1}/${count} ---`);
    try {
      const result = await postOneFromPools(pools, state, { dry });
      if (result.posted) postedCount++;
      else {
        failedCount++;
        logger.warn(`Batch item ${i + 1} did not post: ${result.reason}`);
      }
    } catch (err) {
      failedCount++;
      logger.error(`Batch item ${i + 1} threw an error, continuing batch:`, err.message);
    }

    if ((i + 1) % saveEvery === 0) await saveState(state);
    if (i < count - 1) await sleep(intervalSec * 1000);
  }

  await saveState(state);
  logger.info(`Batch run complete: ${postedCount} posted, ${failedCount} failed/skipped out of ${count}.`);
  return { postedCount, failedCount };
}

/**
 * Posts on a fixed, evenly spaced schedule: `perDay` posts per UTC day, one
 * at every slot boundary (86400 / perDay seconds apart; 150/day = 576s).
 *
 * Why slots instead of "sleep N seconds after each post":
 *  - No drift: post time + API latency never pushes later slots back.
 *  - Restart-safe: a new workflow run recomputes the next slot from the
 *    wall clock, so the spacing stays even across run hand-offs.
 *  - Hard daily cap: slot numbers are recorded per UTC date in state, so
 *    the bot can never exceed `perDay` even if several runs overlap/retry.
 *  - No bursts: slots that were missed (e.g. runner was queued) are skipped,
 *    never "caught up" with a rapid-fire batch.
 *
 * Exits cleanly once `maxRunMs` has elapsed so the workflow can commit state
 * before GitHub's job time limit; the next scheduled run continues the grid.
 */
export async function postScheduled({ perDay = 150, maxRunMs = Infinity, dry = false } = {}) {
  if (!Number.isInteger(perDay) || perDay <= 0) {
    throw new Error("postScheduled requires a positive integer perDay");
  }
  const DAY_MS = 86_400_000;
  const slotMs = DAY_MS / perDay;
  const startedAt = Date.now();
  const deadline = startedAt + maxRunMs;

  const state = await loadState();
  const pools = await buildAllPools();
  const totalItems = Object.values(pools).reduce((n, p) => n + p.length, 0);
  if (totalItems === 0) {
    logger.error("No content available from any species API — aborting.");
    return { postedCount: 0, failedCount: 0 };
  }
  logger.info(
    `Scheduled run: ${perDay}/day, one post every ${(slotMs / 1000).toFixed(1)}s, pool of ${totalItems} items.`
  );

  let postedCount = 0;
  let failedCount = 0;

  while (true) {
    const now = Date.now();
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    const dayKey = new Date(dayStart).toISOString().slice(0, 10);

    // Per-day record of slot numbers already used (survives restarts).
    if (!state.schedule || state.schedule.day !== dayKey) {
      state.schedule = { day: dayKey, slots: [] };
    }
    const used = new Set(state.schedule.slots);

    // Next slot boundary at or after "now" that hasn't been used today.
    let slot = Math.ceil((now - dayStart) / slotMs - 1e-9);
    while (used.has(slot)) slot++;

    if (slot >= perDay) {
      // Today's grid is finished — sleep until the first slot of tomorrow.
      const wakeAt = dayStart + DAY_MS;
      if (wakeAt >= deadline) break;
      logger.info(`Daily quota of ${perDay} reached for ${dayKey}. Waiting for next UTC day.`);
      await sleep(wakeAt - now);
      continue;
    }

    const slotTime = dayStart + Math.round(slot * slotMs);
    if (slotTime >= deadline) break; // let the next run own this slot

    const waitMs = slotTime - Date.now();
    if (waitMs > 0) await sleep(waitMs);

    // Claim the slot BEFORE posting so a crash can't double-post it.
    state.schedule.slots.push(slot);
    logger.info(`--- slot ${slot + 1}/${perDay} for ${dayKey} ---`);
    try {
      const result = await postOneFromPools(pools, state, { dry });
      if (result.posted) postedCount++;
      else {
        failedCount++;
        logger.warn(`Slot ${slot + 1} did not post: ${result.reason}`);
      }
    } catch (err) {
      failedCount++;
      logger.error(`Slot ${slot + 1} threw an error, continuing:`, err.message);
    }
    // Save after every post: at ~10 min spacing it's cheap, and the workflow
    // commits this file even if the job is cancelled.
    await saveState(state);
  }

  await saveState(state);
  logger.info(`Scheduled run finished: ${postedCount} posted, ${failedCount} failed/skipped.`);
  return { postedCount, failedCount };
}
