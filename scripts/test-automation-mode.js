const assert = require('node:assert/strict');
const test = require('node:test');
const calls = [];
const sends = [];
let response = { job: { id: 'test' } };
function mock(path, exports) {
    const id = require.resolve('../src/' + path);
    require.cache[id] = { id, loaded: true, exports };
}
mock('utils/channelIds', { getSubtitleChannelId: () => '1', normalizeChatId: String, getAdminUserIds: () => [99] });
mock('services/automationStatusService', { syncJobLiveStatusFromDto: async () => sends.push('status') });
mock('services/shioriApiClient', {
    post: async (path, body) => {
        assert.equal(body.extracted_meta.file_unique_id, 'stable');
        calls.push(path);
        if (response instanceof Error) throw response;
        return response;
    },
    get: async path => { calls.push(path); return { items: [{ test_mode: true, draft_id: 'fake' }] }; },
});
const { routeSubtitleChannel } = require('../src/services/subtitleIntakeService');
const { deliverPendingDashPublishes } = require('../src/services/channelDraftService');
const ctx = { chat: { id: 1 }, telegram: { sendMessage: async () => sends.push('message') },
    channelPost: { message_id: 1, caption: '#test', document: { file_unique_id: 'stable', file_name: 'Title - 02 [Shiori].ass' } } };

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

const { routeDownloadChat } = require('../src/utils/downloadChat');
test('real intake respects test flags and keeps transport errors private', async t => {
    process.env.AUTOMATION_TEST_MODE = 'false';
    const post = { ...ctx, channelPost: { ...ctx.channelPost, caption: '' } };
    const errors = t.mock.method(console, 'error', () => {});
    const notify = t.mock.fn(async () => {});
    post.telegram = { sendMessage: notify };
    const start = calls.length;
    response = { job: { id: 'mock', test_mode: true } };
    await routeSubtitleChannel(post);
    response = { submission: { test_mode: true }, needs_review: true };
    await routeSubtitleChannel(post);
    assert.equal(notify.mock.callCount(), 0);
    assert.deepEqual(sends, []);
    response = { job: { id: 'mock', test_mode: false } };
    await routeSubtitleChannel(post);
    assert.deepEqual(sends, ['status']);
    response = new Error('private-marker');
    await routeSubtitleChannel(post);
    assert.deepEqual(calls.slice(start), Array(4).fill('/bot/automation/subtitle-submissions'));
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(errors.mock.callCount(), 1);
    for (const fn of [errors, notify]) {
        assert.doesNotMatch(fn.mock.calls[0].arguments.join(' '), /private-marker/);
    }
});

test('private downloads proceed, other chats never receive files or keys', async () => {
    const sent = [];
    const c = { from: { id: 45 }, botInfo: { username: 'SampleBot' },
        message: { text: '/start get_privateKey' },
        telegram: { sendMessage: async (...args) => sent.push(args) } };
    for (const type of ['group', 'channel', 'supergroup', 'private']) {
        assert.equal(await routeDownloadChat({ ...c, chat: { id: -1, type } }), false);
    }
    c.chat = { id: 45, type: 'private' };
    assert.equal(await routeDownloadChat(c), true);
    assert.equal(sent.length, 0);
    c.chat = { id: -100, type: 'supergroup', is_direct_messages: true };
    c.message.direct_messages_topic = { topic_id: 72 };
    assert.equal(await routeDownloadChat(c), false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], -100);
    assert.equal(sent[0][2].direct_messages_topic_id, 72);
    assert.equal(JSON.stringify(sent).includes('privateKey'), false);
    c.message.text = 'ordinary correspondence';
    assert.equal(await routeDownloadChat(c), false);
    assert.equal(sent.length, 1);
    c.message.text = 'pack_example';
    let attempts = 0;
    c.telegram.sendMessage = async () => { attempts++; throw Error('400'); };
    assert.equal(await routeDownloadChat(c), false);
    assert.equal(attempts, 1);
});
