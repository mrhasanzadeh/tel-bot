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
    post: async (path, body) => {
        assert.equal(body.extracted_meta.file_unique_id, 'stable');
        calls.push(path);
        return { ok:true, submission:{id:'sub',test_mode:true,telegram_chat_id:'1',telegram_message_id:body.telegram_message_id},job: { id: 'test' } };
    },
    get: async path => { calls.push(path); return { items: [{ test_mode: true, draft_id: 'fake' }] }; },
});
const { routeSubtitleChannel, installSubtitleIntake } = require('../src/services/subtitleIntakeService');
const { deliverPendingDashPublishes } = require('../src/services/channelDraftService');
const ctx = { chat: { id: 1 }, telegram: { sendMessage: async () => sends.push('message') },
    channelPost: { message_id: 1, caption: '#test', document: { file_unique_id: 'stable', file_name: 'Title - 02 [Shiori].ass' } } };

test('test intake and forged pending publish never send to Telegram', async t => {
    const fs = require('node:fs');
    const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'bot-mode-'));
    const queue = installSubtitleIntake({telegram:{callApi:async()=>[]}},dir);
    t.after(async()=>{ await queue.close(); fs.rmSync(dir,{recursive:true,force:true}); });
    await queue.drain();
    process.env.AUTOMATION_TEST_MODE = 'false';
    await routeSubtitleChannel(ctx);
    process.env.AUTOMATION_TEST_MODE = 'true';
    ctx.channelPost = {...ctx.channelPost, message_id:2, caption:''};
    await routeSubtitleChannel(ctx);
    await queue.drain();
    await deliverPendingDashPublishes(ctx);
    assert.deepEqual(calls, ['/bot/automation/test-submissions', '/bot/automation/test-submissions',
        '/bot/automation/jobs/pending-publish?limit=5']);
    assert.deepEqual(sends, []);
});

const { routeDownloadChat } = require('../src/utils/downloadChat');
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
