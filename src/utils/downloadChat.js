// Download membership, pending requests and deletion timers belong to one user.
function isDownloadChat(ctx) {
    return ctx.chat?.type === 'private' && ctx.from?.id != null &&
        String(ctx.chat.id) === String(ctx.from.id) && !ctx.chat.is_direct_messages &&
        !ctx.message?.direct_messages_topic && !ctx.callbackQuery?.message?.direct_messages_topic;
}

async function routeDownloadChat(ctx) {
    if (isDownloadChat(ctx)) return true;
    const msg = ctx.message;
    const topic = msg?.direct_messages_topic?.topic_id;
    const username = ctx.botInfo?.username;
    // Never echo the user's key or respond to ordinary channel correspondence.
    if (!Number.isSafeInteger(topic) || topic <= 0 || !ctx.chat?.id ||
        !/^[a-z0-9_]+$/i.test(username || '') ||
        !/^(?:\/start(?:@\w+)?\s+|https?:\/\/t\.me\/\w+\?start=)?(?:get|pack)_[a-z0-9_-]+$/i.test(msg.text?.trim() || '')) return false;
    try {
        await ctx.telegram.sendMessage(ctx.chat.id,
            'برای دریافت فایل، لینک یا کلید را در گفت‌وگوی خصوصی ربات بفرستید.', {
                direct_messages_topic_id: topic,
                reply_markup: { inline_keyboard: [[{
                    text: 'گفت‌وگو با ربات', url: 'https://t.me/' + username,
                }]] },
            });
    } catch (error) {
        // A failed topic reply must not trigger another send to the parent chat.
        console.warn('Download handoff failed', error?.response?.error_code || 'unavailable');
    }
    return false;
}

module.exports = { isDownloadChat, routeDownloadChat };
