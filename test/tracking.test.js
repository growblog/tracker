const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/tracking.js'), 'utf8');

function createTarget() {
	const handlers = {};
	return {
		handlers,
		addEventListener(event, fn) {
			(handlers[event] = handlers[event] || []).push(fn);
		},
		fire(event, payload) {
			(handlers[event] || []).forEach((fn) => fn(payload || {}));
		},
	};
}

function element(tagName, props = {}, children = []) {
	const node = { tagName, parentNode: null, ...props };
	children.forEach((child) => { child.parentNode = node; });
	return node;
}

/** Runs the tracker in a fake browser with a controllable clock. */
function loadTracker() {
	let now = 1_000_000;
	const imageRequests = [];
	const beacons = [];

	class FakeDate extends Date {
		constructor(...args) { super(...(args.length ? args : [now])); }
		static now() { return now; }
	}

	class FakeXhr {
		open() {}
		setRequestHeader() {}
		send() {
			this.readyState = 4;
			this.status = 200;
			this.responseText = JSON.stringify({ id: 'visit-123456789', tc: 1 });
			this.onreadystatechange();
		}
	}
	FakeXhr.DONE = 4;

	const win = createTarget();
	const doc = createTarget();
	const scriptEl = { getAttribute: (name) => (name === 'src' ? 'https://t.growblog.io/min.js' : 'blog-1') };
	Object.assign(doc, {
		readyState: 'loading',
		visibilityState: 'visible',
		hasFocus: () => true,
		referrer: '',
		documentElement: { scrollTop: 0, scrollHeight: 1000 },
		head: { querySelector: () => null },
		querySelector: (selector) => (selector.includes('t.growblog.io') ? scriptEl : null),
	});
	const location = { origin: 'https://blog.example', href: 'https://blog.example/post/', protocol: 'https:' };
	Object.assign(win, { location, innerHeight: 800, scrollY: 0 });
	win.top = { document: doc };

	const context = vm.createContext({
		window: win,
		document: doc,
		location,
		navigator: {
			language: 'en',
			userAgent: 'test',
			sendBeacon: (url, data) => { beacons.push({ url, data: JSON.parse(data) }); return true; },
		},
		XMLHttpRequest: FakeXhr,
		Image: class { set src(url) { imageRequests.push(url); } },
		Date: FakeDate,
		JSON,
		Math,
		parseInt,
		encodeURIComponent,
		console,
	});
	vm.runInContext(SOURCE, context);
	doc.fire('DOMContentLoaded');

	return {
		win,
		doc,
		beacons,
		imageRequests,
		advance(seconds) { now += seconds * 1000; },
		setVisibility(state) {
			doc.visibilityState = state;
			doc.fire('visibilitychange');
		},
		clickRequests: () => imageRequests.filter((url) => url.includes('/v2/clicks/')),
	};
}

test('counts only the time the page was active', () => {
	const t = loadTracker();
	t.advance(30);
	t.win.fire('blur'); // reader switches to another window
	t.advance(3600); // an hour away, page still open
	t.setVisibility('hidden');
	t.win.fire('pagehide');

	const times = t.beacons.map((b) => b.data.A);
	assert.ok(times.length > 0, 'exit heartbeats are sent');
	assert.deepEqual([...new Set(times)], [30]);
});

test('adds up separate active spans', () => {
	const t = loadTracker();
	t.advance(10);
	t.setVisibility('hidden');
	t.advance(500);
	t.setVisibility('visible');
	t.win.fire('focus'); // second enter event must not restart the span
	t.advance(20);
	t.win.fire('pagehide');

	assert.equal(t.beacons.at(-1).data.A, 30);
});

test('a click on a child of a link counts once, with the link URL', () => {
	const t = loadTracker();
	const strong = element('STRONG', { innerText: 'Read more' });
	element('A', { href: 'https://other.example/', innerText: 'Read more' }, [strong]);

	t.doc.fire('click', { target: strong });

	const clicks = t.clickRequests();
	assert.equal(clicks.length, 1);
	assert.match(clicks[0], /l=https%3A%2F%2Fother\.example%2F/);
	assert.match(clicks[0], /a=Read%20more/);
});

test('a click on an image inside a link counts once, with link and image', () => {
	const t = loadTracker();
	const img = element('IMG', { currentSrc: 'https://blog.example/cover.png' });
	element('A', { href: 'https://shop.example/', innerText: '' }, [img]);

	t.doc.fire('click', { target: img });

	const clicks = t.clickRequests();
	assert.equal(clicks.length, 1);
	assert.match(clicks[0], /l=https%3A%2F%2Fshop\.example%2F/);
	assert.match(clicks[0], /i=https%3A%2F%2Fblog\.example%2Fcover\.png/);
});

test('ignores clicks outside links and images', () => {
	const t = loadTracker();
	t.doc.fire('click', { target: element('P', { innerText: 'Plain text' }) });
	assert.equal(t.clickRequests().length, 0);
});
