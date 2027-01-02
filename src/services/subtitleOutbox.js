const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const path = require('node:path');

// One polling bot per volume. A crash before acknowledgement leaves the
// original payload and delivery ID intact for the next process.
function openOutbox({ directory, send, afterAck, now = Date.now, allowLive = () => true }) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(directory, 'subtitles.sqlite'));
    db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS intake (
            id INTEGER PRIMARY KEY,
            chat TEXT NOT NULL, message TEXT NOT NULL,
            test INTEGER NOT NULL, stream TEXT NOT NULL,
            payload TEXT, attempts INTEGER NOT NULL DEFAULT 0,
            due INTEGER NOT NULL, last_status INTEGER,
            UNIQUE(chat, message)
        );
        CREATE INDEX IF NOT EXISTS pending ON intake(due,id) WHERE payload IS NOT NULL;
        CREATE INDEX IF NOT EXISTS revisions ON intake(stream,id) WHERE payload IS NOT NULL;
    `);
    const insert = db.prepare(`INSERT INTO intake(chat,message,test,stream,payload,due)
        VALUES(?,?,?,?,?,?) ON CONFLICT(chat,message) DO NOTHING`);
    // Keep corrected versions behind older pending versions of the same episode.
    const next = db.prepare(`SELECT id,test,payload,attempts FROM intake a
        WHERE a.payload IS NOT NULL AND a.due <= ? AND (a.test=1 OR ?=1) AND NOT EXISTS (
            SELECT 1 FROM intake b WHERE b.stream=a.stream AND b.id<a.id AND b.payload IS NOT NULL
        ) ORDER BY a.due,a.id LIMIT 1`);
    const ack = db.prepare("UPDATE intake SET payload=NULL,stream='',last_status=NULL WHERE id=?");
    const retry = db.prepare('UPDATE intake SET attempts=attempts+1,due=?,last_status=? WHERE id=?');
    let active, timer;

    function enqueue(test, body) {
        const chat = String(body.telegram_chat_id);
        const message = String(body.telegram_message_id);
        const stream = JSON.stringify([chat, test, (body.filename_title || body.original_file_name).toLowerCase(), body.episode_number]);
        const payload = JSON.stringify({
            ...body, extracted_meta: { ...body.extracted_meta, intake_id: randomUUID() },
        });
        return insert.run(chat,message,Number(test),stream,payload,now()).changes === 1;
    }

    async function flush() {
        for (let n = 0; n < 25; n++) {
            const row = next.get(now(), Number(allowLive()));
            if (!row) return;
            const body = JSON.parse(row.payload);
            const test = Boolean(row.test);
            let result;
            try {
                result = await send(test, body);
                if (result?.ok !== true || !result.submission?.id ||
                    String(result.submission.telegram_message_id) !== String(body.telegram_message_id) ||
                    String(result.submission.telegram_chat_id) !== String(body.telegram_chat_id) ||
                    result.submission.test_mode !== test) {
                    throw new Error('Unconfirmed intake');
                }
            } catch (error) {
                const status = Number(error?.status) || 0;
                const delay = Math.min(300000, 2000 * 2 ** Math.min(row.attempts, 8));
                retry.run(now() + delay, status, row.id);
                console.warn(`Subtitle delivery pending row=${row.id} attempt=${row.attempts+1} status=${status}`);
                continue;
            }
            // Acknowledge before optional Telegram UI work. Notification failures
            // must never recreate a job or block the outbox.
            ack.run(row.id);
            if (!test && afterAck) {
                Promise.resolve().then(() => afterAck(body,result))
                    .catch(() => console.warn('Subtitle status notification failed'));
            }
        }
    }

    function drain() {
        if (!active) active = flush().finally(() => { active = undefined; });
        return active;
    }
    function start() {
        if (timer) return;
        const tick = () => drain().catch(() => console.error('Subtitle queue unavailable; retrying'));
        timer = setInterval(tick, 1000);
        timer.unref();
        tick();
    }
    return {
        enqueue, start, drain,
        async close() {
            clearInterval(timer);
            await active;
            db.close();
        },
    };
}

module.exports = { openOutbox };
