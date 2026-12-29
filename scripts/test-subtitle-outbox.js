const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setImmediate: settle } = require('node:timers/promises');
const { openOutbox } = require('../src/services/subtitleOutbox');

const mock = (name, exports) => {
    const id = require.resolve('../src/' + name);
    require.cache[id] = { id, loaded: true, exports };
};
mock('utils/channelIds', { getSubtitleChannelId: () => '42', normalizeChatId: String, getAdminUserIds: () => [] });
mock('services/automationStatusService', { syncJobLiveStatusFromDto: assert.fail });
const { guardPolling, installSubtitleIntake, routeSubtitleChannel } = require('../src/services/subtitleIntakeService');
const body = {
    telegram_chat_id: '42', telegram_message_id: 1, telegram_file_id: 'file',
    original_file_name: 'Series - 02.ass', filename_title: 'Series', episode_number: 2,
    extracted_meta: { file_unique_id: 'stable' },
};
const ack = (test, post) => ({ ok: true, submission: {
    id: 'submission', test_mode: test, telegram_chat_id: post.telegram_chat_id,
    telegram_message_id: String(post.telegram_message_id),
} });
function temp(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-intake-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

test('abrupt process exit during delivery preserves the exact receipt and deduplicates replay', async t => {
    const directory = temp(t);
    const child = spawnSync(process.execPath, ['-e', `
        const {openOutbox} = require('./src/services/subtitleOutbox');
        const queue = openOutbox({directory:process.argv[1], send:async (test, post)=>{
            require('node:fs').writeFileSync(1,JSON.stringify(post));
            process.exit(23);
        }});
        queue.enqueue(true,JSON.parse(process.argv[2]));
        queue.drain();
    `, directory, JSON.stringify(body)], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.equal(child.status, 23, child.stderr);
    const original = JSON.parse(child.stdout);
    assert.ok(original.extracted_meta.intake_id);
    const calls = [];
    const queue = openOutbox({ directory, send: async (mode, payload) => {
        calls.push([mode,payload]);
        return {...ack(mode,payload), duplicate:true};
    } });
    assert.equal(queue.enqueue(false,body), false);
    await Promise.all([queue.drain(),queue.drain()]);
    await queue.close();
    assert.deepEqual(calls,[[true,original]]);
    const again = openOutbox({directory,send:assert.fail});
    assert.equal(again.enqueue(true,body),false);
    await again.drain();
    await again.close();
});

test('automatic polling retries during downtime and resumes the saved deadline after restart', async t => {
    t.mock.timers.enable({apis:['Date','setInterval'],now:1000});
    const directory = temp(t);
    const attempts = [];
    const send = async (mode,payload) => {
        attempts.push(payload.extracted_meta.intake_id);
        if (attempts.length===1) throw Object.assign(new Error('offline'),{status:503});
        if (attempts.length===2) return null;
        if (attempts.length===3) return ack(!mode,payload);
        return ack(mode,payload);
    };
    const first = openOutbox({directory,send});
    first.enqueue(false,body);
    first.start();
    await settle();
    await first.close();
    const second = openOutbox({directory,send});
    second.start();
    for (const [ms,count] of [[1000,1],[1000,2],[4000,3],[8000,4],[10000,4]]) {
        t.mock.timers.tick(ms);
        await settle();
        assert.equal(attempts.length,count);
    }
    assert.equal(new Set(attempts).size,1);
    await second.close();
});

test('retry respects revision order while unrelated episodes proceed',async t=>{
    let time = 0;
    const calls = [];
    const queue = openOutbox({directory:temp(t),now:()=>time,send:async(mode,payload)=>{
        calls.push(payload.telegram_message_id);
        if (calls.length===1) throw Error('timeout');
        return ack(mode,payload);
    }});
    queue.enqueue(false,body);
    queue.enqueue(false,{...body,telegram_message_id:2,telegram_file_id:'corrected'});
    queue.enqueue(false,{...body,telegram_message_id:3,episode_number:3});
    await queue.drain();
    assert.deepEqual(calls,[1,3]);
    time=2000;
    await queue.drain();
    assert.deepEqual(calls,[1,3,1,2]);
    await queue.close();
});

function update(id,caption='') {
    return {update_id:id,channel_post:{chat:{id:42},message_id:id,caption,
        document:{file_id:'file',file_unique_id:'stable',file_name:'Series - 02 [Shiori].ass'}}};
}

test('persist before returning Telegram batch; delivery mode survives config changes',async t=>{
    const directory=temp(t);
    const calls=[];
    process.env.AUTOMATION_TEST_MODE='false';
    process.env.SHIORI_API_URL='https://fixture.invalid';
    process.env.BOT_API_TOKEN='fake';
    t.mock.method(global,'fetch',async(url,opts)=>{
        const payload=JSON.parse(opts.body);
        calls.push({url,payload,timeout:!!opts.signal,redirect:opts.redirect});
        return Response.json(ack(url.endsWith('/test-submissions'),payload));
    });
    const batch=[update(10),{message:update(11,'#test').channel_post}, {message:{chat:{id:7}}}];
    const bot={telegram:{callApi:async()=>batch}};
    const queue=installSubtitleIntake(bot,directory);
    await queue.drain();
    const received=await bot.telegram.callApi('getUpdates',{offset:10});
    assert.equal(received,batch);
    process.env.AUTOMATION_TEST_MODE='true';
    await routeSubtitleChannel({chat:{id:42},channelPost:batch[0].channel_post});
    await queue.close();
    assert.equal(calls.length,0);
    const restarted=installSubtitleIntake({telegram:{callApi:async()=>[]}},directory);
    await restarted.drain();
    assert.deepEqual(calls.map(c=>c.url.split('/').pop()),['test-submissions']);
    process.env.AUTOMATION_TEST_MODE='false';
    await restarted.drain();
    await restarted.close();
    assert.deepEqual(calls.map(c=>c.url.split('/').pop()),['test-submissions','subtitle-submissions']);
    for(const c of calls) {
        assert.equal(c.payload.extracted_meta.file_unique_id,'stable');
        assert.ok(c.payload.extracted_meta.intake_id);
        assert.ok(c.timeout);
        assert.equal(c.redirect,'error');
    }
});

test('disk failure does not return the batch to the polling offset tracker',async()=>{
    const telegram={callApi:async()=>[update(12)]};
    guardPolling(telegram,{enqueue(){throw Error('disk full');}});
    await assert.rejects(telegram.callApi('getUpdates'),/disk full/);
});

test('Telegraf does not confirm a partial batch on storage failure',async()=>{
    const { Telegraf }=require('telegraf');
    const bot=new Telegraf('fixture');
    const offsets=[];
    bot.telegram.callApi=async(method,options)=>{
        assert.equal(method,'getUpdates');
        offsets.push(options.offset);
        return options.limit===1 ? [] : [update(100),update(101)];
    };
    const saved=[];
    guardPolling(bot.telegram,{enqueue(_,post){
        if(post.telegram_message_id===101)throw Error('disk unavailable');
        saved.push(post.telegram_message_id);
    }});
    bot.handleUpdate=async()=>assert.fail('uncommitted batch escaped');
    await assert.rejects(bot.startPolling(['channel_post']),/disk unavailable/);
    assert.deepEqual(saved,[100]);
    assert.deepEqual(offsets,[0,0]);
});
