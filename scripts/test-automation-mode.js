const assert = require('node:assert/strict');
const test = require('node:test');
const calls = [];
const sends = [];
let response = { job: { id: 'test' } };
function mock(path, exports) {
    const id = require.resolve('../src/' + path);
    require.cache[id] = { id, loaded: true, exports };
}
mock('utils/channelIds', { getPublishChannelChoices: () => [], getSubtitleChannelId: () => '1', normalizeChatId: String, getAdminUserIds: () => [99] });
mock('services/automationStatusService', { syncJobLiveStatusFromDto: async () => sends.push('status') });
mock('services/shioriApiClient', {
    post: async (path, body) => {
        if (path.endsWith('/publish')) { calls.push(path); return {queued:true,channel_id:'-1001'}; }
        assert.equal(body.extracted_meta.file_unique_id, 'stable');
        calls.push(path);
        if (response instanceof Error) throw response;
        return {ok:true,...response,submission:{ id:'sub',test_mode:path.endsWith('/test-submissions'),
            telegram_chat_id:'1',telegram_message_id:body.telegram_message_id,...response.submission }};
    },
    get: async path => { calls.push(path); return { items: [{ test_mode: true, draft_id: 'fake' }] }; },
});
const { routeSubtitleChannel, installSubtitleIntake } = require('../src/services/subtitleIntakeService');
const { deliverPendingDashPublishes, publishDraftViaBot } = require('../src/services/channelDraftService');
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
    assert.deepEqual(calls, ['/bot/automation/test-submissions', '/bot/automation/test-submissions']);
    await assert.rejects(publishDraftViaBot(ctx.telegram,'draft','-1001'), /تست/);
    assert.equal(calls.length, 2);
    process.env.AUTOMATION_TEST_MODE='false';
    assert.equal((await publishDraftViaBot(ctx.telegram,'draft','-1001')).queued,true);
    assert.equal(calls.at(-1),'/bot/channel-drafts/draft/publish');
    assert.deepEqual(sends, []);
});

const { routeDownloadChat } = require('../src/utils/downloadChat');
test('real intake respects test flags and keeps transport errors private', async t => {
    process.env.AUTOMATION_TEST_MODE = 'false';
    const notify = t.mock.fn(async () => {});
    const errors = t.mock.method(console, 'warn', () => {});
    const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'bot-mode-'));
    const queue = installSubtitleIntake({telegram:{callApi:async()=>[],sendMessage:notify}},dir);
    t.after(async()=>{ await queue.close(); require('node:fs').rmSync(dir,{recursive:true,force:true}); });
    await queue.drain();
    const start=calls.length;
    async function send(id,value){
        response=value;
        await routeSubtitleChannel({...ctx, channelPost:{...ctx.channelPost,message_id:id,caption:'',
          document:{...ctx.channelPost.document,file_name:'Title - 0'+id+' [Shiori].ass'}}});
        await queue.drain();
    }
    await send(3,{job:{id:'mock',test_mode:true}});
    await send(4,{submission:{test_mode:true},needs_review:true});
    assert.equal(notify.mock.callCount(),0);
    assert.deepEqual(sends,[]);
    await send(5,{job:{id:'mock',test_mode:false}});
    assert.deepEqual(sends,['status']);
    await send(6,new Error('private-marker'));
    assert.deepEqual(calls.slice(start), Array(4).fill('/bot/automation/subtitle-submissions'));
    assert.equal(notify.mock.callCount(),0);
    assert.ok(errors.mock.callCount()>=1);
    for(const call of errors.mock.calls) assert.doesNotMatch(call.arguments.join(' '), /private-marker/);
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
