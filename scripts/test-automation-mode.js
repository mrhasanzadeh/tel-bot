const assert = require('node:assert/strict');
const test = require('node:test');
const calls = [];
const sends = [];
function mock(path, exports) {
    const id = require.resolve('../src/' + path);
    require.cache[id] = { id, loaded: true, exports };
}
mock('utils/channelIds', { getSubtitleChannelId: () => '1', normalizeChatId: String, getAdminUserIds: () => [99] });
mock('services/automationStatusService', { syncJobLiveStatusFromDto: async () => sends.push('status') });
mock('services/shioriApiClient', {
    post: async path => { calls.push(path); return { job: { id: 'test' } }; },
    get: async path => { calls.push(path); return { items: [{ test_mode: true, draft_id: 'fake' }] }; },
});
const { routeSubtitleChannel } = require('../src/services/subtitleIntakeService');
const { deliverPendingDashPublishes } = require('../src/services/channelDraftService');
const ctx = { chat: { id: 1 }, telegram: { sendMessage: async () => sends.push('message') },
    channelPost: { message_id: 1, caption: '#test', document: { file_name: 'Title - 02 [Shiori].ass' } } };

test('test intake and forged pending publish never send to Telegram', async () => {
    process.env.AUTOMATION_TEST_MODE = 'false';
    await routeSubtitleChannel(ctx);
    process.env.AUTOMATION_TEST_MODE = 'true';
    ctx.channelPost.caption = '';
    await routeSubtitleChannel(ctx);
    await deliverPendingDashPublishes(ctx);
    assert.deepEqual(calls, ['/bot/automation/test-submissions', '/bot/automation/test-submissions',
        '/bot/automation/jobs/pending-publish?limit=5']);
    assert.deepEqual(sends, []);
});
