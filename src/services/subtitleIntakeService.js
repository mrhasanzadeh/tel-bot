const path = require('path');
const { parseAnimeFilename } = require('../utils/animeFilenameParser');
const { getSubtitleChannelId, normalizeChatId } = require('../utils/channelIds');
const shioriApi = require('./shioriApiClient');
const { getAdminUserIds } = require('../utils/channelIds');
const { syncJobLiveStatusFromDto } = require('./automationStatusService');

const SUB_EXT = /\.(zip|ass)$/i;

/**
 * Handle translator subtitle uploads on SUBTITLE_CHANNEL_ID.
 * @param {import('telegraf').Context} ctx
 * @returns {Promise<boolean>} true if this chat was the subtitle channel (handled or ignored)
 */
async function routeSubtitleChannel(ctx) {
    const subtitleId = getSubtitleChannelId();
    if (!subtitleId) return false;

    const post = ctx.channelPost || ctx.message;
    const chatId = normalizeChatId(ctx.chat?.id);
    if (!post || chatId !== subtitleId) return false;

    console.log(
        `📥 Subtitle channel hit chat=${chatId} msg=${post.message_id} ` +
            `hasDocument=${Boolean(post.document)}`
    );

    const doc = post.document;
    if (!doc) {
        console.log(`⏭️ Subtitle channel non-document ignored msg=${post.message_id}`);
        return true;
    }

    const fileName = String(doc.file_name || '').trim();
    if (!SUB_EXT.test(fileName)) {
        console.log(`⏭️ Subtitle channel unsupported file: ${fileName || '(no name)'}`);
        return true;
    }

    const mode = (process.env.AUTOMATION_TEST_MODE || 'false').trim().toLowerCase();
    if (!['true', 'false'].includes(mode)) {
        console.error('Invalid AUTOMATION_TEST_MODE, intake suspended');
        return true;
    }
    const testMode = mode === 'true' || /#test\b/i.test(post.caption || '');
    const parsed = parseAnimeFilename(fileName);
    if (!testMode && (!parsed || parsed.kind !== 'subtitle')) {
        console.warn(`⚠️ Subtitle filename unparsed: ${fileName}`);
        await notifyAdmins(
            ctx,
            `ساب با نام نامعتبر در کانال مترجم:\n<code>${escapeHtml(fileName)}</code>`
        );
        // still record as ambiguous via API with episode null
    }

    try {
        const endpoint = testMode ? '/bot/automation/test-submissions' : '/bot/automation/subtitle-submissions';
        const result = await shioriApi.post(endpoint, {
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

        console.log(
            `📝 Subtitle intake: ${fileName} → ` +
                `dup=${Boolean(result?.duplicate)} ` +
                `job=${result?.job?.id || 'none'} ` +
                `state=${result?.job?.state || result?.reason || result?.status || 'ok'}`
        );

        // A test response must stay dashboard-only even after a mode change.
        if (testMode || result?.job?.test_mode || result?.submission?.test_mode) return true;
        if (result?.job) {
            // New, restarted, or duplicate re-post — one live card (send or edit)
            await syncJobLiveStatusFromDto(ctx.telegram, result.job);
        } else if (result?.duplicate && !result?.job) {
            console.log(
                `📝 Subtitle duplicate without job: ${fileName} — ${result?.reason || 'no job'}`
            );
        } else if (result?.needs_review || result?.ineligible || result?.awaits_admin) {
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
    } catch (err) {
        // Transport errors may contain request credentials.
        console.error('❌ Subtitle intake API error');
        if (testMode) return true;
        await notifyAdmins(
            ctx,
            `خطا در ثبت ساب اتوماسیون:\n<code>${escapeHtml(fileName)}</code>`
        );
    }

    return true;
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
};
