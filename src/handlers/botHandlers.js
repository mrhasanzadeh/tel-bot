const membershipService = require('../services/membershipService');
const { attributeVerifiedJoins } = require('../services/membershipAttributionService');
const sponsorCampaignService = require('../services/sponsorCampaignService');
const fileHandlerService = require('../services/fileHandlerService');
const { route: routeChannelFile } = require('../services/channelIntake');
const { buildChannelStatusReport } = require('../services/channelDiagnostics');
const { buildSecurityReport, ensurePollingMode } = require('../services/botSecurity');
const {
    isMonitoredChannelChat,
    getArchiveChannelId,
    getPrivateChannelId,
    getSubtitleChannelId,
    getAdminUserId,
    isAdminUserId,
    normalizeChatId
} = require('../utils/channelIds');
const { e } = require('../utils/premiumEmoji');
const {
    createJoinButtons,
    createMembershipMessage,
    createWelcomeChannelList
} = require('../utils/membershipUi');
const botReply = require('../utils/botReply');
const { isDownloadChat, routeDownloadChat } = require('../utils/downloadChat');
const scheduleService = require('../services/scheduleService');
const archiveMirrorService = require('../services/archiveMirrorService');
const {
    handleBindChannelPost,
    handleBindPickCallback,
    handleBindRetryCallback,
    handleBindCancelCallback,
    handleChannelDraftCallback,
    handleChannelDraftPublishTo,
    handleClearChannelDrafts,
    handleFlushChannelDrafts,
    offerAdminForwardActions,
    handleAdminForwardAction,
    handleAdminPendingSearchQuery
} = require('../services/channelDraftService');
const {
    handleChannelPostCommand,
    handleChannelPostForward,
    handleChannelPostText,
    handleChannelPostPublish,
    handleChannelPostCancel
} = require('../services/channelPostService');
const {
    handleCustomPostCommand,
    handleCustomPostPhoto,
    handleCustomPostText,
    handleCustomPostDestination,
    handleCustomPostLabelDefault,
    handleCustomPostPublish,
    handleCustomPostCancel
} = require('../services/customChannelPostService');

// Store pending links for non-member users
const pendingLinks = new Map();

// Store active pack send operations per user for cancellation
const activePackSends = new Map();

/**
 * Start pack send without blocking the update handler (so /cancel can run in parallel).
 * @param {import('telegraf').Context} ctx
 * @param {string} packSlug
 * @param {string} userId
 */
function startPackSend(ctx, packSlug, userId) {
    const existing = activePackSends.get(userId);
    if (existing) {
        existing.cancelled = true;
    }

    const token = { cancelled: false };
    activePackSends.set(userId, token);

    fileHandlerService
        .sendPackToUser(ctx, packSlug, token)
        .catch((error) => {
            console.error('❌ Error in background pack send:', error);
            botReply.reply(ctx, 'متأسفانه خطایی رخ داد. لطفاً دوباره تلاش کنید.').catch(() => {});
        })
        .finally(() => {
            if (activePackSends.get(userId) === token) {
                activePackSends.delete(userId);
            }
        });
}

/**
 * @param {string} userId
 * @returns {boolean} Whether a pack send was marked for cancellation
 */
function requestPackCancel(userId) {
    const token = activePackSends.get(userId);
    if (!token || token.cancelled) return false;
    token.cancelled = true;
    return true;
}

/**
 * @param {import('telegraf').Context} ctx
 * @param {string} userId
 */
async function handlePackCancelRequest(ctx, userId) {
    if (String(ctx.from.id) !== userId) {
        if (ctx.callbackQuery) {
            await ctx.answerCbQuery('این دکمه برای شما نیست.', { show_alert: true });
        }
        return;
    }

    if (requestPackCancel(userId)) {
        if (ctx.callbackQuery) {
            await ctx.answerCbQuery('در حال توقف ارسال پک...');
            try {
                await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
            } catch {
                // message may already be edited or deleted
            }
        } else {
            await botReply.reply(ctx, `${e('stop')} در حال توقف ارسال پک...`);
        }
        return;
    }

    if (ctx.callbackQuery) {
        await ctx.answerCbQuery('ارسال فعالی برای متوقف کردن وجود ندارد.', { show_alert: true });
    } else {
        await botReply.reply(ctx, `${e('info')} ارسال فعالی برای متوقف کردن وجود ندارد.`);
    }
}

function parseRequest(input) {
    if (!input) return null;

    const text = String(input).trim();
    if (!text) return null;

    // Full direct link: https://t.me/<bot>?start=pack_<slug>
    const packStartMatch = text.match(/[?&]start=(pack_[^\s]+)/i);
    if (packStartMatch && packStartMatch[1]) {
        return parseRequest(packStartMatch[1]);
    }

    // pack_<slug>
    if (text.startsWith('pack_')) {
        const slug = text.slice('pack_'.length).trim();
        if (!slug) return null;
        return { kind: 'pack', value: slug };
    }

    const fileKey = extractFileKey(text);
    if (!fileKey) return null;
    return { kind: 'file', value: fileKey };
}

function extractFileKey(input) {
    if (!input) return '';

    const text = String(input).trim();
    if (!text) return '';

    // /start get_<key>
    if (text.startsWith('get_')) {
        return text.slice('get_'.length).trim();
    }

    // Full direct link: https://t.me/<bot>?start=get_<key>
    const startMatch = text.match(/[?&]start=(get_[^\s]+)/i);
    if (startMatch && startMatch[1]) {
        return extractFileKey(startMatch[1]);
    }

    // Any token containing get_<key>
    const tokenMatch = text.match(/get_([^\s]+)/i);
    if (tokenMatch && tokenMatch[1]) {
        return tokenMatch[1].trim();
    }

    // Otherwise assume user pasted the key itself
    return text;
}

/**
 * Setup bot event handlers
 * @param {Object} bot - Telegraf bot instance
 * @returns {void}
 */
function setupHandlers(bot) {
    // channel_post (broadcast) and message (supergroup) file uploads
    bot.use(async (ctx, next) => {
        const chat = ctx.chat;
        if (chat && (ctx.channelPost || ctx.message)) {
            const chatType = chat.type;
            if (chatType === 'channel' || chatType === 'supergroup') {
                const chatId = normalizeChatId(chat.id);
                const archiveId = getArchiveChannelId();
                const privateId = getPrivateChannelId();
                const subtitleId = getSubtitleChannelId();
                const post = ctx.channelPost || ctx.message;
                const hasFile = Boolean(
                    post?.document || post?.video || post?.audio
                );
                console.log(
                    `👀 Channel update chat=${chatId} title="${chat.title || ''}" ` +
                        `type=${chatType} file=${hasFile} ` +
                        `doc=${Boolean(post?.document)} ` +
                        `matchArchive=${archiveId === chatId} matchPrivate=${privateId === chatId} ` +
                        `matchSubtitle=${Boolean(subtitleId) && subtitleId === chatId}`
                );
            }
        }

        try {
            const handled = await routeChannelFile(ctx, fileHandlerService);
            if (handled) return;
        } catch (error) {
            console.error('❌ Error routing channel file post:', error);
            if (error.response) {
                console.error('Telegram API:', error.response.description || error.response);
            }
        }
        return next();
    });

    bot.use(async (ctx, next) => {
        if (ctx.chat?.type !== 'private') return next();

        const adminId = getAdminUserId();
        if (adminId && isAdminUserId(ctx.from?.id)) return next();

        const callbackData = ctx.callbackQuery?.data ?? '';
        if (callbackData.startsWith('check_membership_')) return next();

        const channels = await sponsorCampaignService.getRequiredChannels();
        if (!sponsorCampaignService.isGateEnabled(channels)) return next();

        const userId = String(ctx.from?.id ?? '');
        if (!userId) return next();

        const messageText = ctx.message?.text ?? '';
        if (messageText.startsWith('/start')) return next();

        const { isAllMember, memberships } = await membershipService.isMember(userId);
        if (isAllMember) {
            await attributeVerifiedJoins(userId, memberships);
            return next();
        }

        if (ctx.callbackQuery) {
            await ctx.answerCbQuery('ابتدا در کانال‌های اسپانسر عضو شوید.', { show_alert: true });
            return;
        }

        await botReply.reply(ctx, createMembershipMessage(memberships), {
            reply_markup: createJoinButtons(userId, memberships)
        });
    });

    // Handle deleted messages
    bot.on('message_delete', async (ctx) => {
        try {
            const chatId = ctx.chat.id;
            
            if (chatId && chatId.toString() === getPrivateChannelId()) {
                const messageIds = ctx.update?.message_delete?.message_ids || [];
                
                if (messageIds.length > 0) {
                    await fileHandlerService.handleDeletedMessages(ctx, messageIds);
                }
            }
        } catch (error) {
            console.error('❌ Error handling message deletion:', error);
        }
    });

    // Handle edited channel posts (private + archive file replace)
    const handleEditedChannelUpdate = async (ctx) => {
        try {
            const handled = await fileHandlerService.handleEditedChannelIntake(ctx);
            if (handled) {
                console.log('✅ Processed edited channel file update');
            }
        } catch (error) {
            console.error('❌ Error handling edited channel post:', error);
        }
    };

    bot.on('edited_channel_post', handleEditedChannelUpdate);
    bot.on('edited_message', handleEditedChannelUpdate);

    bot.command('checkchannels', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        if (!isAdminUserId(ctx.from?.id)) {
            await botReply.reply(ctx, `${e('error')} این دستور فقط برای ادمین است.`);
            return;
        }
        try {
            const report = await buildChannelStatusReport(bot);
            await ctx.reply(report);
        } catch (error) {
            console.error('checkchannels error:', error);
            await ctx.reply('خطا در بررسی کانال‌ها.');
        }
    });

    bot.command('link_catalog', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        if (!isAdminUserId(ctx.from?.id)) {
            await botReply.reply(ctx, `${e('error')} این دستور فقط برای ادمین است.`);
            return;
        }
        const parts = String(ctx.message?.text ?? '')
            .trim()
            .split(/\s+/);
        const scheduleSlug = parts[1] || '';
        const catalogSlug = parts[2] || '';
        try {
            await scheduleService.handleLinkCatalog(ctx, scheduleSlug, catalogSlug);
        } catch (error) {
            console.error('link_catalog error:', error);
            await botReply.reply(ctx, `${e('error')} خطا: ${error.message}`);
        }
    });

    bot.command('bind_channel_post', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        try {
            await handleBindChannelPost(ctx);
        } catch (error) {
            console.error('bind_channel_post error:', error);
            await botReply.reply(ctx, `${e('error')} خطا: ${error.message}`);
        }
    });

    bot.command('clear_channel_drafts', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        try {
            await handleClearChannelDrafts(ctx);
        } catch (error) {
            console.error('clear_channel_drafts error:', error);
            await botReply.reply(ctx, `${e('error')} خطا: ${error.message}`);
        }
    });

    bot.command('flush_channel_drafts', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        try {
            await handleFlushChannelDrafts(bot, ctx);
        } catch (error) {
            console.error('flush_channel_drafts error:', error);
            await botReply.reply(ctx, `${e('error')} خطا: ${error.message}`);
        }
    });

    bot.command('channel_post', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        try {
            await handleChannelPostCommand(ctx);
        } catch (error) {
            console.error('channel_post error:', error);
            await botReply.reply(ctx, `${e('error')} خطا: ${error.message}`);
        }
    });

    bot.command('custom_post', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        try {
            await handleCustomPostCommand(ctx);
        } catch (error) {
            console.error('custom_post error:', error);
            await botReply.reply(ctx, `${e('error')} خطا: ${error.message}`);
        }
    });

    bot.action('cpost_send', async (ctx) => {
        await handleChannelPostPublish(ctx);
    });

    bot.action('cpost_cancel', async (ctx) => {
        await handleChannelPostCancel(ctx);
    });

    bot.action(/^cpost2_dest_(.+)$/, async (ctx) => {
        try {
            await handleCustomPostDestination(ctx);
        } catch (error) {
            console.error('custom_post dest error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });

    bot.action('cpost2_label_default', async (ctx) => {
        try {
            await handleCustomPostLabelDefault(ctx);
        } catch (error) {
            console.error('custom_post label error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });

    bot.action(/^cpost2_pub_(\d+)$/, async (ctx) => {
        try {
            await handleCustomPostPublish(ctx);
        } catch (error) {
            console.error('custom_post publish error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });

    bot.action('cpost2_cancel', async (ctx) => {
        await handleCustomPostCancel(ctx);
    });

    // bp:{bindId}:{animeUuid} — pick anime for channel template bind
    bot.action(/^bp:([a-f0-9]{8}):([0-9a-f-]{36})$/i, async (ctx) => {
        try {
            await handleBindPickCallback(ctx, ctx.match[1], ctx.match[2]);
        } catch (error) {
            console.error('bind_pick error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });
    bot.action(/^br:([a-f0-9]{8})$/i, async (ctx) => {
        try {
            await handleBindRetryCallback(ctx, ctx.match[1]);
        } catch (error) {
            console.error('bind_retry error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });
    bot.action(/^bc:([a-f0-9]{8})$/i, async (ctx) => {
        try {
            await handleBindCancelCallback(ctx, ctx.match[1]);
        } catch (error) {
            console.error('bind_cancel error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });

    // Admin forward action menu: af:bind|search|cid|close:<id> or af:clearq|flushq
    bot.action(/^af:(bind|search|cid|close):([a-f0-9]{8})$/i, async (ctx) => {
        try {
            await handleAdminForwardAction(ctx, String(ctx.match[1]).toLowerCase(), ctx.match[2]);
        } catch (error) {
            console.error('admin_forward_action error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });
    bot.action(/^af:(clearq|flushq)$/i, async (ctx) => {
        try {
            await handleAdminForwardAction(ctx, String(ctx.match[1]).toLowerCase());
        } catch (error) {
            console.error('admin_forward_queue_action error:', error);
            await ctx.answerCbQuery('خطا', { show_alert: true }).catch(() => {});
        }
    });

    bot.action(/^review:(approve|reject|manual):([0-9a-f-]{36})$/, require('../services/productionReview').handleReview);
    bot.action(/^chdraft_ok_([0-9a-f-]{36})$/i, async (ctx) => {
        await handleChannelDraftCallback(ctx, ctx.match[1], 'publish');
    });
    bot.action(/^chdraft_ch_([0-9a-f-]{36})_(\d+)$/i, async (ctx) => {
        await handleChannelDraftPublishTo(
            ctx,
            ctx.match[1],
            Number.parseInt(ctx.match[2], 10)
        );
    });
    bot.action(/^chdraft_no_([0-9a-f-]{36})$/i, async (ctx) => {
        await handleChannelDraftCallback(ctx, ctx.match[1], 'reject');
    });

    bot.command('mirroring', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        if (!isAdminUserId(ctx.from?.id)) {
            await botReply.reply(ctx, `${e('error')} این دستور فقط برای ادمین است.`);
            return;
        }

        const parts = String(ctx.message?.text ?? '')
            .trim()
            .split(/\s+/);
        const action = (parts[1] || 'status').toLowerCase();

        const statusWord = (enabled) => (enabled ? 'فعال' : 'غیرفعال');

        try {
            if (action === 'on' || action === 'enable') {
                await archiveMirrorService.setEnabled(true);
                await botReply.reply(
                    ctx,
                    `${e('success')} <b>کپی خودکار فعال شد</b>\n\n` +
                        `${e('download')} فایل‌های جدید کانال <b>آرشیو</b> دوباره به کانال <b>لینک</b> کپی می‌شوند.\n` +
                        `${e('check')} برای بررسی وضعیت: <code>/mirroring status</code>`
                );
                return;
            }

            if (action === 'off' || action === 'disable') {
                await archiveMirrorService.setEnabled(false);
                await botReply.reply(
                    ctx,
                    `${e('stop')} <b>کپی خودکار غیرفعال شد</b>\n\n` +
                        `${e('info')} پست‌های کانال آرشیو دیگر کپی نمی‌شوند.\n` +
                        `${e('check')} پست <b>مستقیم</b> در کانال لینک همچنان ثبت می‌شود.`
                );
                return;
            }

            if (action === 'reset') {
                await archiveMirrorService.resetToEnvDefault();
                const status = await archiveMirrorService.getStatus();
                await botReply.reply(
                    ctx,
                    `${e('success')} <b>تنظیم ادمین بازنشانی شد</b>\n\n` +
                        `${e('clipboard')} وضعیت فعلی: <b>${statusWord(status.enabled)}</b> (از .env)\n` +
                        `${e('info')} پیش‌فرض .env: <b>${statusWord(status.envDefault)}</b>`
                );
                return;
            }

            if (action !== 'status') {
                await botReply.reply(
                    ctx,
                    `${e('clipboard')} <b>راهنمای mirroring</b>\n\n` +
                        `<code>/mirroring status</code> — ${e('search')} وضعیت فعلی\n` +
                        `<code>/mirroring on</code> — ${e('success')} فعال‌سازی کپی\n` +
                        `<code>/mirroring off</code> — ${e('stop')} غیرفعال‌سازی کپی\n` +
                        `<code>/mirroring reset</code> — ${e('cool')} بازگشت به .env`
                );
                return;
            }

            const status = await archiveMirrorService.getStatus();
            const sourceLabel =
                status.source === 'admin'
                    ? `${e('bot')} تنظیم ادمین`
                    : `${e('clipboard')} فایل .env`;

            await botReply.reply(
                ctx,
                `${e('download')} <b>کپی آرشیو → کانال لینک</b>\n\n` +
                    `${e('info')} وضعیت: <b>${statusWord(status.enabled)}</b>\n` +
                    `منبع فعلی: ${sourceLabel}\n` +
                    `${e('timer')} پیش‌فرض .env: <b>${statusWord(status.envDefault)}</b>\n\n` +
                    `${e('megaphone')} <code>/mirroring off</code> · <code>/mirroring on</code>`
            );
        } catch (error) {
            console.error('mirroring command error:', error);
            await botReply.reply(ctx, `${e('error')} خطا در تغییر وضعیت mirroring.`);
        }
    });

    bot.command('security', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        if (!isAdminUserId(ctx.from?.id)) {
            await botReply.reply(ctx, `${e('error')} این دستور فقط برای ادمین است.`);
            return;
        }
        try {
            const report = await buildSecurityReport(bot);
            await ctx.reply(report);
        } catch (error) {
            console.error('security error:', error);
            await ctx.reply('خطا در بررسی امنیت بات.');
        }
    });

    bot.command('clearchwebhook', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        if (!isAdminUserId(ctx.from?.id)) {
            await botReply.reply(ctx, `${e('error')} این دستور فقط برای ادمین است.`);
            return;
        }
        try {
            const result = await ensurePollingMode(bot);
            if (result.hadWebhook) {
                await ctx.reply(
                    `${e('warning')} webhook حذف شد.\nURL قبلی:\n${result.previousUrl}\n\n` +
                        'اگر دوباره برگشت، توکن را در @BotFather revoke کنید.'
                );
            } else {
                await ctx.reply(`${e('success')} webhook تنظیم نشده — polling فعال است.`);
            }
        } catch (error) {
            console.error('clearchwebhook error:', error);
            await ctx.reply('خطا در حذف webhook.');
        }
    });

    bot.command('chatid', async (ctx) => {
        if (ctx.chat?.type !== 'private') return;
        if (!isAdminUserId(ctx.from?.id)) {
            await botReply.reply(ctx, `${e('error')} این دستور فقط برای ادمین است.`);
            return;
        }
        const replied = ctx.message.reply_to_message;
        const origin = replied?.forward_origin;
        const legacyChat = replied?.forward_from_chat;

        if (origin?.type === 'channel' && origin.chat) {
            await ctx.reply(
                `کانال مبدأ:\nشناسه: ${origin.chat.id}\nعنوان: ${origin.chat.title || '-'}\n\n` +
                    `در .env:\nLINKS_CHANNEL_ID=${origin.chat.id}`
            );
            return;
        }

        if (legacyChat?.id) {
            await ctx.reply(
                `کانال مبدأ:\nشناسه: ${legacyChat.id}\nعنوان: ${legacyChat.title || '-'}\n\n` +
                    `در .env:\nLINKS_CHANNEL_ID=${legacyChat.id}`
            );
            return;
        }

        await ctx.reply(
            'یک پیام (مثلاً همان فایل) را از کانال آرشیو به این چت فوروارد کنید، روی همان پیام Reply بزنید و دوباره /chatid را بفرستید.'
        );
    });

    // Handle /start command
    bot.command('start', async (ctx) => {
        if (!(await routeDownloadChat(ctx))) return;
        try {
            console.log('🚀 Handling start command');
            const userId = String(ctx.from.id);
            const startPayload = ctx.message.text.split(' ')[1];

            // Allow cancelling active pack sends
            if (startPayload && String(startPayload).trim().toLowerCase() === 'cancel') {
                await handlePackCancelRequest(ctx, userId);
                return;
            }

            // Check if user is a member of all channels
            const { isAllMember, memberships, channels } = await membershipService.isMember(userId);
            console.log(`👤 User ${userId} membership status: ${isAllMember}`);

            const req = parseRequest(startPayload);
            if (req) {
                console.log(`📥 Processing request kind=${req.kind} value=${req.value}`);

                if (isAllMember) {
                    if (req.kind === 'pack') {
                        startPackSend(ctx, req.value, userId);
                    } else {
                        await fileHandlerService.sendFileToUser(ctx, req.value);
                    }
                } else {
                    // Store the request for later
                    pendingLinks.set(userId, req);
                    console.log(`📝 Stored pending request for user ${userId}`);

                    await botReply.reply(
                        ctx,
                        createMembershipMessage(memberships),
                        { reply_markup: createJoinButtons(userId, memberships) }
                    );
                }
            } else {
                if (isAllMember) {
                    await botReply.reply(
                        ctx,
                        `${e('bot')} به ربات شیوری خوش آمدید.\n\n${e('search')} کانال‌های ما:\n${createWelcomeChannelList(channels)}`,
                        { disable_web_page_preview: true }
                    );
                } else {
                    await botReply.reply(
                        ctx,
                        createMembershipMessage(memberships),
                        { reply_markup: createJoinButtons(userId, memberships) }
                    );
                }
            }
        } catch (error) {
            console.error('❌ Error handling start command:', error);
            await botReply.reply(ctx, 'متأسفانه خطایی رخ داد. لطفاً دوباره تلاش کنید.');
        }
    });

    // Handle membership check callback
    bot.action(/check_membership_(.+)/, async (ctx) => {
        if (!isDownloadChat(ctx)) return ctx.answerCbQuery();
        const actorId = String(ctx.from.id);
        const callbackUserId = String(ctx.match[1]);

        if (callbackUserId !== actorId) {
            await ctx.answerCbQuery('این دکمه برای شما نیست.', { show_alert: true });
            return;
        }

        const { isAllMember, memberships } = await membershipService.isMember(actorId);

        if (isAllMember) {
            await attributeVerifiedJoins(actorId, memberships);
            await ctx.answerCbQuery();
            await botReply.editMessageText(
                ctx,
                `${e('success')} شما در همه کانال‌ها عضو هستید. حالا می‌توانید فایل‌ها را دریافت کنید.`
            );
            const pendingLink = pendingLinks.get(actorId);
            if (pendingLink) {
                if (typeof pendingLink === 'object' && pendingLink.kind === 'pack') {
                    startPackSend(ctx, pendingLink.value, actorId);
                } else if (typeof pendingLink === 'object' && pendingLink.kind === 'file') {
                    await fileHandlerService.sendFileToUser(ctx, pendingLink.value);
                } else if (typeof pendingLink === 'string') {
                    await fileHandlerService.sendFileToUser(ctx, pendingLink);
                }
                pendingLinks.delete(actorId);
            }
        } else {
            await ctx.answerCbQuery();
            const message = createMembershipMessage(memberships);
            await botReply.editMessageText(ctx, message, { reply_markup: createJoinButtons(actorId, memberships) });
        }
    });

    // Schedule release approval (admin only)
    bot.action(/^sched_a_(\d+)$/, async (ctx) => {
        await scheduleService.handleApproval(ctx, Number(ctx.match[1]), 'approve');
    });
    bot.action(/^sched_c_(\d+)$/, async (ctx) => {
        await scheduleService.handleApproval(ctx, Number(ctx.match[1]), 'complete');
    });
    bot.action(/^sched_r_(\d+)$/, async (ctx) => {
        await scheduleService.handleApproval(ctx, Number(ctx.match[1]), 'reject');
    });
    bot.action(/^sched_rep_(\d+)$/, async (ctx) => {
        await scheduleService.handleRepublish(ctx, Number(ctx.match[1]));
    });

    bot.action(/^areg_syn_y_(.+)$/, async (ctx) => {
        await scheduleService.handleAnimeRegSynopsisChoice(ctx, true);
    });
    bot.action(/^areg_syn_n_(.+)$/, async (ctx) => {
        await scheduleService.handleAnimeRegSynopsisChoice(ctx, false);
    });
    bot.action(/^areg_sub_ep_(.+)$/, async (ctx) => {
        await scheduleService.handleAnimeRegSubtitleModeChoice(ctx, 'per_episode');
    });
    bot.action(/^areg_sub_pk_(.+)$/, async (ctx) => {
        await scheduleService.handleAnimeRegSubtitleModeChoice(ctx, 'pack_only');
    });
    bot.action(/^areg_kar_y_(.+)$/, async (ctx) => {
        await scheduleService.handleAnimeRegKaraokeChoice(ctx, true);
    });
    bot.action(/^areg_kar_n_(.+)$/, async (ctx) => {
        await scheduleService.handleAnimeRegKaraokeChoice(ctx, false);
    });

    // Cancel active pack send via inline button or /cancel
    bot.action(/cancel_pack_(.+)/, async (ctx) => {
        await handlePackCancelRequest(ctx, String(ctx.match[1]));
    });

    bot.command('cancel', async (ctx) => {
        await handlePackCancelRequest(ctx, String(ctx.from.id));
    });

    // Admin: photo+caption (DM or channel forward) → bind menu; else schedule cover
    bot.on(['photo', 'document'], async (ctx) => {
        try {
            if (isMonitoredChannelChat(ctx)) return;
            if (!isAdminUserId(ctx.from?.id)) return;
            if (ctx.chat?.type === 'private') {
                const handledCustomPhoto = await handleCustomPostPhoto(ctx);
                if (handledCustomPhoto) return;

                const handledChannelPost = await handleChannelPostForward(ctx);
                if (handledChannelPost) return;

                const offered = await offerAdminForwardActions(ctx);
                if (offered) return;
            }
            if (scheduleService.isEnabled()) {
                await scheduleService.handleAdminCoverPhoto(ctx);
            }
        } catch (error) {
            console.error('❌ Schedule cover photo / admin forward handler:', error);
        }
    });

    // Admin: forward channel posts (text-only) for /channel_post target capture
    bot.on('message', async (ctx, next) => {
        try {
            if (ctx.chat?.type !== 'private') return next();
            if (!isAdminUserId(ctx.from?.id)) return next();
            if (ctx.message?.photo || ctx.message?.document) return next();

            const handledChannelPost = await handleChannelPostForward(ctx);
            if (handledChannelPost) return;
        } catch (error) {
            console.error('channel_post forward handler:', error);
        }
        return next();
    });

    // Handle file requests (private chats only — not archive/supergroup channels)
    bot.on('text', async (ctx) => {
        if (!(await routeDownloadChat(ctx))) return;
        try {
            if (isMonitoredChannelChat(ctx)) return;

            const rawText = String(ctx.message?.text ?? '').trim();
            // Let bot.command handlers own slash commands (and avoid schedule DB when API-only).
            if (rawText.startsWith('/')) return;

            if (isAdminUserId(ctx.from.id)) {
                const handledCustomPostText = await handleCustomPostText(ctx);
                if (handledCustomPostText) return;

                const handledChannelPostText = await handleChannelPostText(ctx);
                if (handledChannelPostText) return;

                const handledSearch = await handleAdminPendingSearchQuery(ctx);
                if (handledSearch) return;

                const handledReg = await scheduleService.handleAdminAnimeRegistration(ctx);
                if (handledReg) return;

                const handledPack = await scheduleService.handleAdminPackInfo(ctx);
                if (handledPack) return;
            }

            const userId = String(ctx.from.id);
            const { isAllMember, memberships, channels } = await membershipService.isMember(userId);

            const req = parseRequest(ctx.message.text);
            if (!req) {
                await botReply.reply(ctx, `${e('warning')} کلید/پک معتبر نیست.`);
                return;
            }

            if (!isAllMember) {
                // Store the link for later use
                pendingLinks.set(userId, req);
                
                // Send membership status and join buttons
                const message = createMembershipMessage(memberships);
                await botReply.reply(ctx, message, { reply_markup: createJoinButtons(userId, memberships) });
                return;
            }

            // User is a member
            if (req.kind === 'pack') {
                startPackSend(ctx, req.value, userId);
            } else {
                await fileHandlerService.sendFileToUser(ctx, req.value);
            }
        } catch (error) {
            console.error('❌ Error handling file request:', error);
            await botReply.reply(ctx, 'متأسفانه خطایی رخ داد. لطفاً دوباره تلاش کنید.');
        }
    });
}

module.exports = {
    setupHandlers,
    pendingLinks
};
