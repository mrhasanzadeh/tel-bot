const test = require("node:test");
const assert = require("node:assert/strict");
process.env.SHIORI_REVIEW_SECRET = "test".repeat(8);
const ids = require("../src/utils/channelIds");
ids.getAdminUserIds = () => ["123"];
ids.isAdminUserId = (id) => String(id) === "123";
const api = require("../src/services/shioriApiClient");
const {
  deliverReviews,
  handleReview,
} = require("../src/services/productionReview");
test("private admin copy, receipt, restricted decisions and fallback", async () => {
  const item = {
    id: "job",
    review: "r",
    source: "-100111",
    message: 4,
    preview: "https://t.me/c/111/4",
  };
  const calls = [];
  api.review = async (b) => {
    calls.push(b.action);
    return { ok: true, items: [item] };
  };
  const telegram = {
    copyMessage: async (id, channel, post, opts) => {
      assert.deepEqual([id, channel, post], ["123", "-100111", 4]);
      assert.equal(
        opts.reply_markup.inline_keyboard[2][0].callback_data,
        "review:manual:r",
      );
      calls.push("copy");
    },
  };
  await deliverReviews({ telegram });
  const ctx = {
    match: ["", "approve", "r"],
    from: { id: 123 },
    chat: { id: 123, type: "group" },
    answerCbQuery: async () => {},
    editMessageReplyMarkup: async () => {},
    callbackQuery: { message: { reply_markup: { inline_keyboard: [] } } },
  };
  await handleReview(ctx);
  ctx.chat.type = "private";
  await handleReview(ctx);
  telegram.copyMessage = async () => {
    throw { response: { error_code: 400 } };
  };
  telegram.sendMessage = async () => calls.push("fallback");
  await deliverReviews({ telegram });
  assert.deepEqual(calls, [
    "inbox",
    "copy",
    "received",
    "approve",
    "inbox",
    "fallback",
    "received",
  ]);
});
