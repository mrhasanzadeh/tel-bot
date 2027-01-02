const path = require('path');
const { parseAnimeFilename } = require('../utils/animeFilenameParser');
const { getSubtitleChannelId, normalizeChatId, getAdminUserIds } = require('../utils/channelIds');
const shioriApi = require('./shioriApiClient');
const { syncJobLiveStatusFromDto } = require('./automationStatusService');

const SUB_EXT = /\.(zip|ass)$/i;

const { openOutbox } = require('./subtitleOutbox');

let activeQueue;
const staged = new WeakSet();

function mode() {
    return (process.env.AUTOMATION_TEST_MODE || 'false').trim().toLowerCase();
}

function capture(post, chatId, queue) {
    if (!post || !chatId || chatId !== getSubtitleChannelId()) return false;
    const doc = post.document;
    const fileName = String(doc?.file_name || '').trim();
    if (!doc || !SUB_EXT.test(fileName) || staged.has(post)) return true;

    if (!['true','false'].includes(mode())) throw new Error('Invalid AUTOMATION_TEST_MODE');
    const testMode = mode() === 'true' || /#test\b/i.test(post.caption || '');
    const parsed = parseAnimeFilename(fileName);
    queue.enqueue(testMode, {
        telegram_chat_id: chatId,
        telegram_message_id: post.message_id,
        telegram_file_id: doc.file_id,
        original_file_name: fileName,
        filename_title: parsed?.title ?? null,
        episode_number: parsed?.episode ?? null,
        extracted_meta: {
            file_unique_id: doc.file_unique_id || null,
            file_size: doc.file_size ?? null,
            mime_type: doc.mime_type ?? null,
            extension: path.extname(fileName).toLowerCase(),
        },
    });
    staged.add(post);
    return true;
}

async function routeSubtitleChannel(ctx) {
    return capture(ctx.channelPost || ctx.message, normalizeChatId(ctx.chat?.id), activeQueue);
}

// Telegraf advances its polling offset as soon as getUpdates returns, even
// when middleware fails. Commit the entire batch's subtitles before that point.
function guardPolling(telegram, queue) {
    const call = telegram.callApi.bind(telegram);
    telegram.callApi = async (method, ...args) => {
        const result = await call(method, ...args);
        if (method === 'getUpdates') {
            for (const update of result) {
                const post = update.channel_post || update.message;
                capture(post, normalizeChatId(post?.chat?.id), queue);
            }
        }
        return result;
    };
}

function installSubtitleIntake(bot, directory = path.resolve(__dirname, '../../data/subtitle-outbox', String(bot.botInfo.id))) {
    const queue = openOutbox({
        directory,
        allowLive: () => mode() === 'false',
        send: (test, body) => shioriApi.post(test
            ? '/bot/automation/test-submissions'
            : '/bot/automation/subtitle-submissions', body),
        afterAck: (body, result) => reportResult(bot, body, result),
    });
    activeQueue = queue;
    guardPolling(bot.telegram, queue);
    queue.start();
    return queue;
}

async function reportResult(ctx, body, result) {
    if (result?.job?.test_mode || result?.submission?.test_mode) return;
    const fileName = body.original_file_name;
    if (result.job) {
        await syncJobLiveStatusFromDto(ctx.telegram, result.job);
    } else if (!result.duplicate && (result.needs_review || result.ineligible || result.awaits_admin)) {
        const detail = [
            result?.submission?.filename_title
                ? `عنوان: ${result.submission.filename_title}`
                : null,
            result?.submission?.episode_number != null
                ? `قسمت: ${result.submission.episode_number}`
                : null,
            result?.submission?.match_note
                ? `جزئیات: ${result.submission.match_note}`
                : null,
        ]
            .filter(Boolean)
            .join(' | ');
        await notifyAdmins(
            ctx,
            `اتوماسیون ساب: <b>${escapeHtml(fileName)}</b>\n` +
                `نتیجه: ${escapeHtml(persianIntakeReason(result.reason))}` +
                (detail ? `\n<code>${escapeHtml(detail)}</code>` : '')
        );
    }
}

function persianIntakeReason(reason) {
    const r = String(reason || '');
    if (r === 'anime_or_episode_unresolved') return 'عنوان یا قسمت تشخیص داده نشد';
    if (r === 'automation_disabled') return 'اتوماسیون این انیمه خاموش است';
    if (r === 'automation_paused') return 'اتوماسیون موقتاً متوقف است';
    if (r.includes('ambiguous')) return 'چند انیمه هم‌نام — از داشبورد مشخص کن';
    return r || 'نیاز به بررسی';
}

async function notifyAdmins(ctx, html) {
    const ids = getAdminUserIds();
    for (const id of ids) {
        try {
            await ctx.telegram.sendMessage(id, html, {
                parse_mode: 'HTML',
                disable_web_page_preview: true,
            });
        } catch (err) {
            console.error('Subtitle intake admin notification failed');
        }
    }
}

function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

module.exports = {
    routeSubtitleChannel,
    installSubtitleIntake,
    guardPolling,
};
