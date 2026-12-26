'use strict';
'require baseclass';

/* Presentation helpers for cellular dashboards. Callers own acquisition, RPC and permissions.
 *
 * Pages are written as html`…` templates. Every interpolated value is escaped unless it is itself the result of
 * html`…`, so text from the modem, the network or an SMS can never become markup. Class names are written without
 * their "cu-" prefix; the prefix is added when a template is turned into nodes. */
class Html {
	constructor(text) { this.text = text; }
	toString() { return this.text; }
}
const escapes = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};
function escape(value) { return String(value).replace(/[&<>"']/g, c => escapes[c]); }
function part(value) {
	if (value == null || value === false || value === true) return '';
	if (value instanceof Html) return value.text;
	return Array.isArray(value) ? value.map(part).join('') : escape(value);
}
function html(strings, ...values) {
	return new Html(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i]) : ''), ''));
}
function prefix(scope) {
	for (const node of scope.querySelectorAll('[class]'))
		node.setAttribute('class', node.getAttribute('class').split(/\s+/).filter(Boolean).map(c => c.startsWith('cu-') ? c : 'cu-' + c).join(' '));
	return scope;
}
function fragment(content) {
	const template = document.createElement('template');
	template.innerHTML = part(content);
	return prefix(template.content);
}
const $ = (selector, scope = document) => scope.querySelector(selector);
const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];
const cls = (node, name, on) => node.classList.toggle('cu-' + name, !!on);
const clamp = (v, low, high) => Math.max(low, Math.min(high, v));
const calm = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const writable = () => !!L.hasViewPermission();
const message = error => error?.message || String(error);

const icon = body => new Html('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>');
const icons = {
	check: icon('<path d="M5 12.500l4.500 4.500L19 7.500"/>'),
	back: icon('<path d="M15 5l-7 7 7 7"/>'),
	close: icon('<path d="M6 6l12 12M18 6L6 18"/>'),
	sound: icon('<path d="M6 15H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h2l4-4v14z"/><path d="M15 9a4 4 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11"/>'),
	mute: icon('<path d="M6 15H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h2l4-4v14z"/><path d="M15 9.500l5 5M20 9.500l-5 5"/>')
};

/* ---------- pages ---------- */
// Resolves once the sheet is usable; views await it in load() so nothing is ever shown unstyled. The attribute tells
// Aurora's client-side router that this sheet is meant to stay, otherwise every later navigation reloads the page.
let sheetReady = null;
function styles() {
	return sheetReady ||= new Promise(resolve => {
		const link = E('link', {rel:'stylesheet', href:L.resource('cellular/ui-kit.css'), 'data-luci-patch':'cellular-ui'});
		link.onload = link.onerror = () => resolve();
		document.head.appendChild(link);
	});
}
// Controls that change something carry data-w; a read-only session sees them, disabled.
function guard(scope) {
	if (writable()) return;
	for (const node of $$('[data-w]', scope)) node.disabled = true;
}
// Repaint only when the markup changed, so focus, selections and open <details> survive polling.
function paint(node, content) {
	const text = part(content);
	if (!node || node.painted === text) return false;
	const open = new Set($$('details[data-keep][open]', node).map(d => d.dataset.keep));
	const focus = node.contains(document.activeElement) ? document.activeElement.dataset?.keep : null;
	node.replaceChildren(fragment(content));
	node.painted = text;
	for (const d of $$('details[data-keep]', node)) if (open.has(d.dataset.keep)) d.open = true;
	if (focus) $$('[data-keep]', node).find(n => n.dataset.keep === focus)?.focus({preventScroll:true});
	guard(node);
	return true;
}
// One button, one asynchronous job: busy while it runs, errors shown to the user.
async function run(button, job, report = error => toast(message(error), true)) {
	if (button?.getAttribute('aria-busy') === 'true') return;
	button?.setAttribute('aria-busy', 'true');
	if (button) button.disabled = true;
	try { return await job(button); }
	catch (error) { report(error); }
	finally {
		if (button) {
			button.removeAttribute('aria-busy');
			button.disabled = button.hasAttribute('data-w') && !writable();
		}
	}
}
// Clicks on [data-do="name"] run actions[name]; the button is busy until a returned promise settles.
function on(node, actions) {
	node.addEventListener('click', event => {
		const button = event.target.closest('[data-do]');
		const action = button && node.contains(button) && actions[button.dataset.do];
		if (!action || button.disabled) return;
		const result = action(button, event);
		if (result?.then) run(button, () => result);
	});
	return node;
}
let page = null;
function view(content, actions = {}) {
	styles();
	const node = document.createElement('div');
	node.className = 'cu';
	node.appendChild(fragment(content));
	if (!writable()) {
		const note = fragment(html`<div class="notice" role="status">这是只读账号，能看不能改</div>`);
		const head = $('.cu-tabs', node) || $('.cu-head', node);
		if (head) head.after(note); else node.prepend(note);
	}
	guard(node);
	segments(node);
	on(node, actions);
	return page = node;
}
const head = (title, aside) => html`<div class="head"><h1>${title}</h1>${aside}</div>`;
const tabs = (label, items, current) => html`<nav class="tabs" aria-label="${label}">${items.map(([href, text]) =>
	html`<a href="${href}"${href === current ? html` aria-current="page"` : ''}>${text}</a>`)}</nav>`;
// Breaks a headline after its commas, never between a number and what it counts.
const clauses = text => String(text).split(/(?<=，)/).map(part => html`<span class="clause">${part}</span>`);
const say = (title, note, aside) => html`<div><h2>${clauses(title)}</h2>${note ? html`<p>${note}</p>` : ''}</div>${aside ? html`<div class="acts">${aside}</div>` : ''}`;

/* ---------- overlays ---------- */
function host() { return page?.isConnected ? page : document.body; }
function toast(text, bad) {
	$('.cu-toast', host())?.remove();
	const node = fragment(html`<div class="toast" role="${bad ? 'alert' : 'status'}">${text}</div>`).firstChild;
	host().appendChild(node);
	window.setTimeout(() => node.remove(), bad ? 7000 : 3200);
}
/* A dialog that belongs to the page. onOk may be asynchronous: the sheet stays open and busy until it settles, a
 * thrown error is shown inside it, and returning false keeps it open. Resolves true once accepted. */
function sheet({title, body, ok = '保存', cancel = '取消', risk, extra, onOk, mount, readonly}) {
	return new Promise(resolve => {
		const node = fragment(html`<dialog class="sheet" aria-labelledby="cu-sheet-title"><form method="dialog" novalidate>
			<header><h2 id="cu-sheet-title" tabindex="-1" autofocus>${title}</h2><button type="button" class="icon-btn" data-close aria-label="关闭">${icons.close}</button></header>
			<div class="body">${body}<p class="err" role="alert"></p></div>
			<footer>${extra ? html`<button type="button" class="btn danger left" data-extra data-w>${extra[0]}</button>` : ''}
			${cancel ? html`<button type="button" class="btn quiet" data-close>${cancel}</button>` : ''}
			<button type="submit" class="btn ${risk ? 'warn' : 'primary'}"${readonly ? '' : html` data-w`}>${ok}</button></footer></form></dialog>`).firstElementChild;
		const submit = $('[type="submit"]', node), error = $('.cu-body > .cu-err', node);
		let accepted = false;
		const close = () => { node.close(); node.remove(); resolve(accepted); };
		const dismiss = () => { if (submit.getAttribute('aria-busy') !== 'true') close(); };
		for (const button of $$('[data-close]', node)) button.onclick = dismiss;
		if (extra) $('[data-extra]', node).onclick = () => { dismiss(); extra[1](); };
		node.addEventListener('click', event => { if (event.target === node) dismiss(); });
		node.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
		$('form', node).addEventListener('submit', event => {
			event.preventDefault();
			error.textContent = '';
			run(submit, async () => {
				if (await onOk?.(node) === false) return;
				accepted = true;
				close();
			}, problem => { error.textContent = message(problem); });
		});
		host().appendChild(node);
		guard(node);
		segments(node);
		mount?.(node);
		node.showModal();
	});
}
// Ask before something that interrupts the network or cannot be undone.
const ask = (title, text, ok, risk, onOk) => sheet({title, body:[].concat(text).map(t => html`<p>${t}</p>`), ok, risk, onOk});

/* ---------- controls ---------- */
// Segmented choice: <div data-seg> holding buttons with data-v. The node's value is the pressed one.
// Pass `free` for choices that only change what is shown, so read-only accounts keep them.
const seg = (label, items, value, attrs, free) => html`<div class="seg" role="group" aria-label="${label}" data-seg ${attrs || ''}>${items.map(([v, text]) =>
	html`<button type="button"${free ? '' : html` data-w`} data-v="${v}" aria-pressed="${v === value ? 'true' : 'false'}">${text}</button>`)}</div>`;
const picks = (label, items, value, attrs) => html`<div class="presets" role="group" aria-label="${label}" data-seg ${attrs || ''}>${items.map(([v, text]) =>
	html`<button type="button" data-w data-v="${v}" aria-pressed="${v === value ? 'true' : 'false'}">${text}</button>`)}</div>`;
function chosen(node) { return $('[aria-pressed="true"]', node)?.dataset.v; }
function choose(node, value) { for (const b of $$('[data-v]', node)) b.setAttribute('aria-pressed', String(b.dataset.v === String(value))); }
function segments(scope) {
	scope.addEventListener('click', event => {
		const button = event.target.closest('[data-seg] > [data-v]');
		if (!button || button.disabled || !scope.contains(button)) return;
		const group = button.parentNode, before = chosen(group);
		if (before === button.dataset.v) return;
		choose(group, button.dataset.v);
		group.dispatchEvent(new CustomEvent('choose', {bubbles:true, detail:{value:button.dataset.v, before}}));
	});
}
const options = (items, value) => items.map(([v, text]) => html`<option value="${v}"${String(v) === String(value) ? html` selected` : ''}>${text}</option>`);
const toggle = (label, checked, attrs) => html`<label class="switch"><input type="checkbox" data-w aria-label="${label}"${checked ? html` checked` : ''} ${attrs || ''}></label>`;
const check = (label, checked, attrs) => html`<label class="switch full"><input type="checkbox" data-w${checked ? html` checked` : ''} ${attrs || ''}>${label}</label>`;
const field = (label, control, hint, full) => html`<label class="field${full ? ' full' : ''}"><span>${label}</span>${control}${hint ? html`<small>${hint}</small>` : ''}</label>`;
const row = (title, note, control) => html`<li><div><b>${title}</b><span class="muted">${note}</span></div>${control}</li>`;
const facts = rows => html`<dl class="kv">${rows.filter(Boolean).map(([k, v]) => html`<div><dt>${k}</dt><dd>${v == null || v === '' ? '—' : v}</dd></div>`)}</dl>`;
const savebar = html`<div class="save" data-save hidden><span>有未保存的修改</span><div><button type="button" class="btn quiet" data-do="undo">撤销</button><button type="button" class="btn primary" data-w data-do="save">保存设置</button></div></div>`;
// Shows the save bar while the form differs from what the router holds. Returns {reset, changed}.
function track(scope, read, note) {
	const bar = $('[data-save]', scope);
	let clean = JSON.stringify(read());
	function changed() { return JSON.stringify(read()) !== clean; }
	function show() {
		bar.hidden = !changed();
		if (note && !bar.hidden) $('span', bar).textContent = note();
	}
	for (const type of ['input', 'change', 'choose']) scope.addEventListener(type, show);
	return {changed, show, reset() { clean = JSON.stringify(read()); show(); }};
}
function number(node, label, low, high, digits) {
	const text = node.value.trim(), value = Number(text);
	if (!text || !Number.isFinite(value) || value < low || value > high || !digits && !Number.isInteger(value)) {
		node.focus();
		throw new Error(label + '要填 ' + low + ' 到 ' + high + ' 的' + (digits ? '数' : '整数'));
	}
	return value;
}

/* ---------- charts ---------- */
const bin = q => q == null ? 0 : [40, 50, 58, 66, 74, 82].filter(edge => q >= edge).length;
const quality = q => 'var(--cu-q' + bin(q) + ')';
const svg = (width, height, body, label) => html`<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${label}">${body}</svg>`;
// Draws now and again whenever the width changes.
function chart(node, draw) {
	let width = 0;
	const render = () => {
		width = node.clientWidth;
		if (!width) return;
		node.replaceChildren(fragment(draw(width, node)));
	};
	new ResizeObserver(() => { if (node.clientWidth !== width) render(); }).observe(node);
	node.redraw = render;
	render();
	return render;
}
// A reading on the 24-step ruler; the needle marks it exactly.
function cells(value, low, high, needle = true) {
	const known = value != null && Number.isFinite(Number(value));
	const at = known ? clamp((value - low) / (high - low), 0, 1) : 0, filled = Math.round(at * 24);
	return html`<div class="cells" aria-hidden="true">${Array.from({length:24}, (_, i) =>
		i < filled ? html`<i style="background:var(--cu-q${Math.min(6, 1 + Math.floor(i / 4))})"></i>` : html`<i></i>`)}${needle && known ? html`<b style="left:${(at * 100).toFixed(1)}%"></b>` : ''}</div>`;
}
function tip(event, content) {
	let node = $('.cu-tip', host());
	if (!event) { if (node) node.hidden = true; return; }
	if (!node) {
		node = fragment(html`<div class="tip"></div>`).firstChild;
		host().appendChild(node);
	}
	node.replaceChildren(fragment(content));
	node.hidden = false;
	const box = node.getBoundingClientRect();
	node.style.left = clamp(event.clientX + 14, 8, innerWidth - box.width - 8) + 'px';
	node.style.top = (event.clientY - box.height - 12 < 8 ? event.clientY + 18 : event.clientY - box.height - 12) + 'px';
}

/* ---------- browser helpers ---------- */
async function copy(text) {
	if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
	// Routers are usually opened over plain HTTP, where the clipboard API does not exist.
	const area = document.createElement('textarea');
	area.value = text;
	area.style.cssText = 'position:fixed;inset-inline-start:-9999px;top:0';
	($('dialog[open]', host()) || host()).appendChild(area);
	area.select();
	try { if (!document.execCommand('copy')) throw new Error('浏览器不允许复制'); }
	finally { area.remove(); }
}
function download(name, value) {
	const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], {type:'application/json'}));
	const link = E('a', {href:url, download:name});
	document.body.appendChild(link);
	link.click();
	link.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

return baseclass.extend({html, fragment, $, $$, cls, clamp, calm, writable, message, icons, styles, paint, run, on, view, head, tabs, clauses, say,
	toast, sheet, ask, seg, picks, chosen, choose, options, toggle, check, field, row, facts, savebar, track, number,
	quality, svg, chart, cells, tip, copy, download});
