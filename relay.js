/*
 * The relay that carries small messages between devices: Watch together
 * (js/together.js) and the phone remote (js/phone-remote.js, and the phone's
 * page, which loads its own copy of this file: remote-page/relay.js).
 *
 * It is Prestige's own (relay/, a Cloudflare Worker). A WebSocket on
 * /<topic>/ws listens, and sends too: {id, to, text} is answered with
 * {"event":"sent", id, status}. POST /<topic> also sends.
 *
 * Why a line changes its connection: home lines in Iran freeze a connection to
 * workers.dev after the device has sent some 6 to 30 small packets on it
 * (measured 2026-12-23; receiving is not counted, and a new connection always
 * opens, in about half a second). Nothing is closed then: what is sent simply
 * never arrives. So each connection sends BUDGET messages at most, the next one
 * is open before the old one is let go, and a message the relay does not confirm
 * is sent again on a new one (the relay knows it by its id, and takes it once).
 */
(function (A) {
    'use strict';

    var HOST = 'prestige-relay.itsmanuel1381.workers.dev';
    var BUDGET = 4;            // messages and pings sent on one connection
    var PACKET = 1000;         // a longer message counts once more for each of these
    var PING_MS = 45000;       // the relay answers "ping": so a dead connection is noticed
    var OPEN_MS = 8000;        // for a connection to open
    var ANSWER_MS = 3000;      // for the relay to confirm; also how long an old connection still listens
    var GIVE_UP_MS = 12000;    // for a message, with everything tried
    var LINGER_MS = 400;       // a line that is closed still takes a last word

    var me = ('0000000000' + Math.floor(Math.random() * 1e16).toString(36)).slice(-10);   // this device, until the app is closed
    var count = 0;
    var lines = {};            // topic → the line that listens on it

    /** Pure: the address of a topic. A relay on this computer (wrangler dev) has no https. */
    function address(host, kind, topic) {
        var plain = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
        return (kind === 'ws' ? (plain ? 'ws://' : 'wss://') : (plain ? 'http://' : 'https://')) + host + '/' + topic + (kind === 'ws' ? '/ws' : '');
    }

    /** Pure: the other direction of a phone remote's topic. */
    function pair(topic) {
        return topic.replace(/-(cmd|tv)$/, function (end) { return end === '-cmd' ? '-tv' : '-cmd'; });
    }

    /** Looks like a WebSocket (readyState, onopen, onmessage, onclose, close), and is as many of them as it takes. */
    function openLine(topic, pingMs) {
        var line = { readyState: 0, onopen: null, onmessage: null, onclose: null };
        var now = null, next = null;       // the connection in use, and the one that is opening
        var jobs = [], seen = [], retry = null, linger = null, closing = false;

        function tell(what, ev) { if (!closing && line[what]) { line[what](ev); } }

        function drop(c) {
            if (c.gone) { return; }
            c.gone = true;
            clearTimeout(c.opening);
            clearTimeout(c.beat);
            clearTimeout(c.asked);
            c.sock.onmessage = c.sock.onerror = c.sock.onclose = null;
            try { c.sock.close(); } catch (e) { /* closed already */ }
            // What it did not get confirmed goes on another one.
            jobs.forEach(function (j) { if (j.on === c) { clearTimeout(j.timer); j.on = null; } });
        }

        function dial() {
            if (next || line.readyState === 3) { return; }
            clearTimeout(retry);
            var c = { used: 0, gone: false };
            c.sock = new WebSocket(address(A.relay.host, 'ws', topic) + '?d=' + me);
            next = c;
            c.opening = setTimeout(function () { lost(c); }, OPEN_MS);
            c.sock.onmessage = function (ev) { heard(c, ev); };
            c.sock.onerror = c.sock.onclose = function () { lost(c); };
        }

        /** A connection that is closed or says nothing any more. */
        function lost(c) {
            if (c.gone) { return; }
            drop(c);
            if (c === next) {
                next = null;
                // The one in use may still hear; without one, the line is down.
                if (now) { retry = setTimeout(dial, ANSWER_MS); } else { end(); }
            } else if (c === now) {
                now = null;
                dial();
            }
        }

        function heard(c, ev) {
            var m;
            try { m = JSON.parse(ev.data); } catch (e) { return; }
            if (m.event === 'open') { if (c === next) { use(c, ev); } return; }
            if (m.event === 'sent') { jobs.filter(function (j) { return j.id === m.id; }).forEach(function (j) { finish(j, m.status); }); return; }
            if (m.event === 'keepalive') { clearTimeout(c.asked); }
            if (m.event === 'message' && m.id) {
                // The old connection and the new one both hear for a moment.
                if (seen.indexOf(m.id) >= 0) { return; }
                seen.push(m.id);
                if (seen.length > 60) { seen.shift(); }
            }
            tell('onmessage', ev);
        }

        function use(c, ev) {
            var old = now, first = line.readyState === 0;
            clearTimeout(c.opening);
            now = c;
            next = null;
            if (first) { line.readyState = 1; }
            if (old) {
                clearTimeout(old.beat);
                clearTimeout(old.asked);
                setTimeout(function () { drop(old); flush(); }, ANSWER_MS);
            }
            beat(c);
            if (first) { tell('onopen'); }
            // "open" is news only after a gap: something may have been missed. A change without one is nobody's business.
            if (!old) { tell('onmessage', ev); }
            flush();
        }

        function beat(c) {
            c.beat = setTimeout(function () {
                if (c.used < BUDGET) {
                    c.used += 1;
                    try { c.sock.send('ping'); } catch (e) { /* closing */ }
                    clearTimeout(c.asked);
                    c.asked = setTimeout(function () { lost(c); }, ANSWER_MS);
                }
                if (c.used >= BUDGET) { dial(); }
                beat(c);
            }, pingMs || PING_MS);
        }

        function flush() {
            jobs.forEach(function (j) {
                var c = now;
                if (j.on || !c || c.used >= BUDGET) { return; }
                c.used += 1 + Math.floor(j.text.length / PACKET);
                j.on = c;
                j.tries += 1;
                j.timer = setTimeout(function () {
                    j.on = null;
                    if (c === now) { lost(c); } else { flush(); }
                }, ANSWER_MS * j.tries);
                try { c.sock.send(JSON.stringify({ id: j.id, to: j.to, text: j.text })); } catch (e) { /* closing: the timer sends it again */ }
            });
            if (now && now.used >= BUDGET) { dial(); }
        }

        function finish(j, status) {
            clearTimeout(j.timer);
            clearTimeout(j.limit);
            jobs.splice(jobs.indexOf(j), 1);
            j.done(status);
            if (closing) { fade(); }
        }

        function fade() {
            clearTimeout(linger);
            linger = setTimeout(function () { if (!jobs.length) { end(); } }, LINGER_MS);
        }

        function end() {
            if (line.readyState === 3) { return; }
            line.readyState = 3;
            clearTimeout(retry);
            if (now) { drop(now); }
            if (next) { drop(next); }
            if (lines[topic] === line) { delete lines[topic]; }
            jobs.slice().forEach(function (j) { finish(j, 0); });
            clearTimeout(linger);
            tell('onclose');
        }

        /** Promise of the relay's answer: 200, another HTTP status, or 0 (none). */
        line.post = function (to, text) {
            return new Promise(function (done) {
                count += 1;
                var j = { id: me + '.' + count, to: to, text: text, on: null, tries: 0, done: done };
                j.limit = setTimeout(function () { finish(j, 0); }, GIVE_UP_MS);
                jobs.push(j);
                flush();
            });
        };

        /** Hears nothing more; what is being sent still goes out. */
        line.close = function () {
            if (line.readyState > 1) { return; }
            closing = true;
            line.readyState = 2;
            fade();
        };

        dial();
        lines[topic] = line;
        return line;
    }

    A.relay = {
        host: HOST,
        address: address,
        pair: pair,

        /**
         * Promise of the relay's answer: 200, another HTTP status, or 0 (none). It goes over the line that listens on
         * the topic, or on its other direction; without one, by POST (no headers of our own: so there is no preflight).
         */
        post: function (topic, text) {
            var line = lines[topic] || lines[pair(topic)];
            if (line) { return line.post(topic, text); }
            return fetch(address(A.relay.host, 'http', topic), { method: 'POST', body: text, credentials: 'omit' })
                .then(function (r) { return r.ok ? 200 : r.status; }, function () { return 0; });
        },

        /**
         * A line on the topic; used like a WebSocket. Its messages: {"event":"open"} (also after a gap in which something
         * may have been missed), "message", "keepalive". Throws where there are no WebSockets. pingMs: how soon a dead
         * connection must be noticed.
         */
        listen: openLine
    };
}(window.Prestige));
