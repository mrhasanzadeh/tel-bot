/**
 * Main module exports for the Telegram bot
 */

require('dotenv').config();
const { Telegraf } = require('telegraf');
const databaseService = require('./services/databaseService');
const membershipService = require('./services/membershipService');
const { setupHandlers } = require('./handlers/botHandlers');
const { logChannelSetup } = require('./services/channelSetup');
const { runStartupSecurityChecks } = require('./services/botSecurity');
const scheduleService = require('./services/scheduleService');
const archiveMirrorService = require('./services/archiveMirrorService');
const { startChannelDraftPreviewPoller } = require('./services/channelDraftService');
const { startTelegramDmPoller } = require('./services/telegramDmOutboxService');
const { installSubtitleIntake } = require('./services/subtitleIntakeService');

// Disable SSL verification for development
if (process.env.NODE_ENV !== 'production' && process.env.ALLOW_INSECURE_TLS === '1') {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

// Validate required environment variables
const requiredEnvVars = [
    'BOT_TOKEN',
    'SHIORI_API_URL',
    'BOT_API_TOKEN',
    'PRIVATE_CHANNEL_ID',
    'PUBLIC_CHANNEL_ID',
    'PUBLIC_CHANNEL_USERNAME',
    'ADDITIONAL_CHANNEL_ID',
    'ADDITIONAL_CHANNEL_USERNAME'
];

const missingEnvVars = requiredEnvVars.filter((varName) => !process.env[varName]);
if (missingEnvVars.length > 0) {
    console.error(`❌ Missing required environment variables: ${missingEnvVars.join(', ')}`);
    throw new Error(`Missing required environment variables: ${missingEnvVars.join(', ')}`);
}

if (!process.env.LINKS_CHANNEL_ID?.trim()) {
    console.warn(
        '⚠️ LINKS_CHANNEL_ID is not set — archive uploads will not be copied to PRIVATE_CHANNEL_ID'
    );
}

const bot = new Telegraf(process.env.BOT_TOKEN);

membershipService.setTelegram(bot);
scheduleService.setTelegram(bot);

if (!process.env.ADMIN_USER_ID?.trim()) {
    console.warn('⚠️ ADMIN_USER_ID is not set — schedule approval flow is disabled');
} else if (process.env.SHIORI_API_URL?.trim()) {
    console.warn(
        '⚠️ Schedule module requires direct Postgres — disabled in API-only mode (SHIORI_API_URL is set)'
    );
}

bot.catch((err, ctx) => {
    console.error(`Error handling update ${ctx.update.update_id}:`, err);
});

async function initializeApi() {
    console.log('🔄 Connecting to Shiori API...');
    await databaseService.connect();
    await archiveMirrorService.init();
    const mirrorStatus = await archiveMirrorService.getStatus();
    console.log(
        `📋 Archive mirror: ${mirrorStatus.enabled ? 'ON' : 'OFF'} (source=${mirrorStatus.source}, env default=${mirrorStatus.envDefault ? 'ON' : 'OFF'})`
    );
    await logChannelSetup(bot);
}

async function start() {
    bot.botInfo = await runStartupSecurityChecks(bot);
    installSubtitleIntake(bot);
    setupHandlers(bot);
    // Archive/settings services also initialize lazily on their first use.
    // An unavailable API must not stop Telegram intake after a restart.
    initializeApi().catch(() => console.warn('API startup checks deferred; subtitle intake remains active'));

    // Telegraf's bot.launch() Promise resolves only when the bot *stops*.
    // Start background jobs before awaiting launch, otherwise they never run.
    startChannelDraftPreviewPoller(bot);
    startTelegramDmPoller();
    console.log('✅ Bot started successfully');

    await bot.launch({
        allowedUpdates: [
            'message',
            'channel_post',
            'edited_channel_post',
            'edited_message',
            'callback_query',
            'message_delete'
        ]
    });
}

start().catch((err) => {
    console.error('❌ Failed to start bot:', err);
    process.exit(1);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

module.exports = {
    bot
};
