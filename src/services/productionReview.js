const api = require("./shioriApiClient");
const { getAdminUserIds, isAdminUserId } = require("../utils/channelIds");
function reviewerIds() {
  const allowed = new Set(
    (process.env.SHIORI_REVIEWER_IDS || "")
      .split(/[,;\s]+/)
      .filter((id) => /^[1-9]\d*$/.test(id)),
  );
  return [
    ...new Set(
      getAdminUserIds()
        .map(String)
        .filter((id) => allowed.has(id)),
    ),
  ];
}
function isReviewer(id) {
  return isAdminUserId(id) && reviewerIds().includes(String(id));
}
const messages = {
  approve:
    "تأیید شد. انتشار در صف ورکر است و اعلان پس از تأیید پست ارسال می‌شود.",
  reject: "پیش‌نمایش رد شد. پستی ارسال نمی‌شود.",
  manual: "انتشار دستی ثبت شد. پست و اعلان تکرار نمی‌شود.",
};

function keyboard(item) {
  const button = (action, text) => ({
    text,
    callback_data: "review:" + action + ":" + item.review,
  });
  return {
    inline_keyboard: [
      [{ text: "مشاهدهٔ پست در کانال تست", url: item.preview }],
      [button("approve", "تأیید انتشار و اعلان"), button("reject", "رد")],
      [button("manual", "قبلاً دستی منتشر شده")],
    ],
  };
}

async function deliverReviews(bot) {
  if (!process.env.SHIORI_REVIEW_SECRET) return;
  for (const actor of reviewerIds()) {
    try {
      const result = await api.review({ action: "inbox", actor });
      for (const item of result?.items || []) {
        const text = [
          item.title + " · E" + item.episode,
          "مقصد انتشار " + item.channel,
          "پس از تأیید، قسمت در مینی‌اپ ثبت و پست در کانال اصلی منتشر می‌شود. سپس اعلان ارسال می‌شود.",
        ].join("\n");
        const options = { reply_markup: keyboard(item) };
        try {
          await bot.telegram.copyMessage(
            actor,
            item.source,
            item.message,
            options,
          );
        } catch (error) {
          if (![400, 403].includes(error.response?.error_code)) throw error;
          await bot.telegram.sendMessage(actor, text, options);
        }
        await api.review({
          action: "received",
          actor,
          review: item.review,
          id: item.id,
        });
      }
    } catch {
      console.warn(
        "Private review delivery failed. Check API and admin configuration.",
      );
    }
  }
}
async function handleReview(ctx) {
  const [, action, review] = ctx.match;
  if (
    ctx.chat?.type !== "private" ||
    !isReviewer(ctx.from?.id) ||
    String(ctx.chat.id) !== String(ctx.from.id)
  )
    return ctx.answerCbQuery("مجوز تأیید انتشار نداری.", { show_alert: true });
  try {
    const result = await api.review({
      actor: String(ctx.from.id),
      action,
      review,
    });
    if (!result?.ok) throw Error("NOT_PENDING");
  } catch {
    return ctx.answerCbQuery(
      "این تصمیم ثبت نشد. وضعیت جاب را در پنل بررسی کن.",
      { show_alert: true },
    );
  }
  await ctx.answerCbQuery(messages[action]).catch(() => {});
  if (!ctx.callbackQuery.message.text) {
    await ctx
      .editMessageReplyMarkup({
        inline_keyboard:
          ctx.callbackQuery.message.reply_markup.inline_keyboard.slice(0, 1),
      })
      .catch(() => {});
    return;
  }
  await ctx
    .editMessageText(
      ctx.callbackQuery.message.text + "\n\n" + messages[action],
      {
        reply_markup: {
          inline_keyboard:
            ctx.callbackQuery.message.reply_markup.inline_keyboard.slice(0, 1),
        },
      },
    )
    .catch(() => {});
}
module.exports = {
  reviewerIds,
  isReviewer,
  deliverReviews,
  handleReview,
  keyboard,
};
