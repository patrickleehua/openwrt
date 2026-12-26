'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$, $$ = Kit.$$;
const names = C.carriers;
const LIMIT = 500, RELOAD = 30000;
const states = {queued:'正在排队', sending:'正在发送', sent:'已发送', failed:'发送失败', uncertain:'不确定有没有发出去，先问问对方再重发'};
// Verification and pickup codes: "验证码 482913", "验证码是：482913", "482913（登录验证码）".
function codeOf(text) {
	return /(?:码|code)\D{0,6}?(\d{4,8})(?!\d)/i.exec(text)?.[1] || /(?:^|\D)(\d{4,8})\D{0,8}(?:验证码|校验码|动态码)/.exec(text)?.[1];
}
const stamp = date => Date.parse(date) / 1000 || 0;

return view.extend(Object.assign({
	load() {
		return Promise.all([C.read('status'), C.read('extrasStatus'), C.pollInterval(), Kit.styles()]);
	},
	render([status, extra, seconds]) {
		const canRead = Kit.writable();                 // reading the inbox talks to the SIM, so it needs the write role
		let archive = '', archives = [], rows = [], mailbox = '', slot = status.active, loaded = false, problem = '';
		let peer = null, mode = 'chat', picked = new Set(), revision = 0, lastRead = 0, loading = null, deleting = '';
		let job = extra.sms_job || {}, pending = null;
		const root = Kit.view(html`${Kit.head('短信')}${C.smsTabs('cellular/sms/inbox')}
			<div data-job></div>
			<section class="panel mail"><aside><div class="mail-tools"><select data-w data-source aria-label="短信来源"></select>
			<button type="button" class="btn quiet" data-w data-do="manage">管理</button><button type="button" class="btn" data-w data-do="compose">新短信</button></div>
			<div class="talks" data-talks></div></aside><div class="talk" data-talk></div></section>`,
			{manage() { mode = 'manage'; picked.clear(); open(true); }, compose() { mode = 'new'; open(true); $('.cu-to', root)?.focus({preventScroll:true}); }, back, all, wipe, remove, send,
			talk(button) { peer = button.dataset.peer; mode = 'chat'; open(true); },
			async copy(button) { await Kit.copy(button.dataset.code); $('span', button).textContent = '已复制'; }});
		const box = $('.cu-mail', root), source = $('[data-source]', root), left = $('[data-talks]', root), right = $('[data-talk]', root);

		function talks() {
			const groups = new Map();
			for (const row of rows.slice().sort((a, b) => stamp(a.date) - stamp(b.date) || a.index - b.index)) {
				const who = row.number || '未知号码';
				if (!groups.has(who)) groups.set(who, []);
				groups.get(who).push(row);
			}
			return [...groups].map(([who, list]) => ({who, list, last:list[list.length - 1]})).sort((a, b) => stamp(b.last.date) - stamp(a.last.date));
		}
		const title = who => names[who] || who;
		function open(on) {
			Kit.cls(box, 'open', on);
			draw();
		}
		function back() { mode = 'chat'; open(false); }
		function paintTalks(list) {
			const wide = window.matchMedia('(min-width: 721px)').matches;
			Kit.paint(left, list.length ? list.map(t => html`<button type="button" data-do="talk" data-peer="${t.who}" data-keep="talk-${t.who}"${t.who === peer && mode === 'chat' && wide ? html` aria-current="true"` : ''}><b>${title(t.who)}</b><time>${C.when(stamp(t.last.date), true)}</time><span>${t.last.message}</span></button>`) :
				html`<div class="blank only-m"><b>${problem ? '读不到短信' : loaded ? '还没有短信' : '正在读取短信'}</b><span>${problem || (loaded ? '收到的短信会出现在这里' : '从 SIM 卡读取，要几秒钟')}</span></div>`);
		}
		const composer = hint => archive ? html`<div class="compose"><small style="display:block">这是 C8 留的归档，只能看，不能回复</small></div>` :
			html`<div class="compose"><textarea rows="1" data-w data-keep="draft" maxlength="${LIMIT}" aria-label="短信内容" placeholder="${hint}"></textarea><button type="button" class="btn primary" data-w data-do="send" data-keep="send">发送</button><small>从${C.slots[slot] || '当前 SIM'} 发出，按运营商标准收费</small></div>`;
		const backButton = html`<button type="button" class="icon-btn back" data-do="back" aria-label="返回会话列表">${Kit.icons.back}</button>`;
		// A message sent from here is in the list only after the next read; until then show the job itself.
		function outbox(who) {
			return job.to === who && job.state && job.state !== 'sent' ? html`<div class="bub me"><span>${job.body}</span></div><span class="when me">${states[job.state] || job.state}${job.error ? '：' + job.error : ''}</span>` : '';
		}
		let shown = '';
		function draw() {
			const list = talks(), unsure = job.state && job.state !== 'sent' && !job.to;
			// After a reload the router only remembers how the last message went, not whom it was for.
			Kit.paint($('[data-job]', root), unsure ? html`<div class="notice" role="status">最近发的一条：${states[job.state] || job.state}${job.total > 1 ? '，' + job.total + ' 段发出了 ' + (job.sent || 0) + ' 段' : ''}</div>` : '');
			if (peer && !list.some(t => t.who === peer) && job.to !== peer) peer = null;
			if (!peer && list.length) peer = list[0].who;
			paintTalks(list);
			$('[data-do="manage"]', root).hidden = !!archive || !list.length;
			$('[data-do="compose"]', root).hidden = !!archive;
			const key = mode + '/' + (mode === 'chat' ? peer : '') + '/' + archive, moved = key !== shown;
			const draft = moved ? '' : $('textarea', right)?.value, to = moved ? '' : $('.cu-to', right)?.value;
			const scroll = $('.cu-bubbles', right)?.scrollTop, stuck = !moved && atEnd($('.cu-bubbles', right));
			shown = key;
			const painted = Kit.paint(right, mode === 'manage' ? manager(list) : mode === 'new' ? html`<header>${backButton}<input class="to" data-w data-keep="to" type="tel" placeholder="收件号码" aria-label="收件号码"><button type="button" class="icon-btn drop" data-do="back" aria-label="放弃新短信">${Kit.icons.close}</button></header><div class="bubbles"></div>${composer('写点什么')}` :
				!peer ? html`<div style="grid-row:1/-1" class="blank"><b>${problem ? '读不到短信' : loaded ? '收件箱是空的' : '正在读取短信'}</b><span>${problem || (loaded ? '可以先发一条，或者看看换过的卡留下的归档' : '从 SIM 卡读取，要几秒钟')}</span></div>` : thread(list.find(t => t.who === peer)));
			if (!painted) return;
			if (draft) $('textarea', right).value = draft;
			if (to) $('.cu-to', right).value = to;
			const bubbles = $('.cu-bubbles', right);
			if (bubbles) bubbles.scrollTop = mode === 'chat' && (moved || stuck) ? bubbles.scrollHeight : moved ? 0 : scroll || 0;
			if (mode === 'manage') count();
		}
		const atEnd = node => !!node && node.scrollHeight - node.scrollTop - node.clientHeight < 40;
		function thread(t) {
			return html`<header>${backButton}<h2>${title(peer)}${names[peer] ? html`<small>${peer}</small>` : ''}</h2></header>
				<div class="bubbles" tabindex="0" role="log" aria-label="和 ${title(peer)} 的短信">${(t?.list || []).map(row => {
					const me = row.direction === 'sent', code = !me && codeOf(row.message || '');
					return html`<div class="bub${me ? ' me' : ''}"><span>${row.message}</span>${code ? html`<button type="button" class="code" data-do="copy" data-code="${code}">${code}<span>复制</span></button>` : ''}</div><span class="when${me ? ' me' : ''}">${C.when(stamp(row.date))}${row.total > 1 && !row.assembled ? '，第 ' + row.part + ' 段，共 ' + row.total + ' 段' : ''}</span>`;
				})}${outbox(peer)}</div>${composer('回复')}`;
		}

		/* ---------- deleting ---------- */
		const deletable = () => rows.filter(row => !row.local_only);
		function manager(list) {
			return html`<header>${backButton}<h2>${deleting || '选要删除的短信'}</h2><button type="button" class="btn quiet" data-do="all"${deleting ? html` disabled` : ''}>全选</button></header>
				<div class="bubbles top">${list.map(t => {
					const own = t.list.filter(row => !row.local_only).reverse();
					return own.length ? html`<h3>${C.senderName(t.who)}</h3>${own.map(row => html`<label class="pick"><input type="checkbox" data-w data-token="${row.token}"${picked.has(row.token) ? html` checked` : ''}${deleting ? html` disabled` : ''}><b>${row.message}</b><time>${C.when(stamp(row.date))}</time></label>`)}` : '';
				})}</div>
				<div class="compose" style="align-items:center"><span class="muted" data-count></span><span><button type="button" class="btn quiet" data-do="back">完成</button> <button type="button" class="btn warn" data-w data-do="remove">删除</button></span>
				<small style="display:block">C8 上还留着一份收发记录 <button type="button" class="btn quiet" style="min-height:28px;font-size:12px" data-w data-do="wipe"${mailbox ? '' : html` disabled`}>清空本地记录</button></small></div>`;
		}
		function count() {
			const own = deletable();
			$('[data-count]', right).textContent = picked.size ? '已选 ' + picked.size + ' 条' : '还没有选';
			$('[data-do="remove"]', right).disabled = !picked.size || !!deleting;
			$('[data-do="all"]', right).textContent = own.length && picked.size === own.length ? '取消全选' : '全选';
		}
		right.addEventListener('change', event => {
			const token = event.target.dataset.token;
			if (!token) return;
			if (event.target.checked) picked.add(token); else picked.delete(token);
			count();
		});
		function all() {
			const own = deletable(), on = picked.size !== own.length;
			picked = new Set(on ? own.map(row => row.token) : []);
			for (const input of $$('[data-token]', right)) input.checked = on;
			count();
		}
		function wipe() {
			const target = mailbox;
			Kit.ask('清空本地记录？', '清掉 C8 上留着的收发历史，已发送的短信会一起消失，不能恢复。SIM 卡上的短信不受影响。', '清空', true, async () => {
				if (target !== mailbox) throw new Error('SIM 卡已经换了，请重新操作');
				await C.call('smsClearLocal', target);
				rows = deletable();
				back();
				Kit.toast('已清空');
			});
		}
		function remove() {
			const items = deletable().filter(row => picked.has(row.token)), before = revision;
			if (!items.length) return;
			Kit.ask('删除 ' + items.length + ' 条短信？', '会从 SIM 卡上删掉，不能恢复。', '删除', true, () => {
				if (before !== revision) throw new Error('SIM 卡已经换了，请重新选择');
				erase(items);
			});
		}
		// Bound each RPC on a slow serial link. Overlapping multipart ranges stay together, so compacting the
		// SIM store cannot shift the indices of a later batch.
		function batches(items) {
			const sorted = items.map(item => {
				const parts = item.indices || [item.index];
				return {item, high:Math.max(...parts), low:Math.min(...parts)};
			}).sort((a, b) => b.high - a.high);
			const result = [];
			let chunk = [], lowest = Infinity;
			for (const entry of sorted) {
				if (chunk.length >= 8 && entry.high < lowest) { result.push(chunk); chunk = []; lowest = Infinity; }
				chunk.push({index:entry.item.index, token:entry.item.token});
				lowest = Math.min(lowest, entry.low);
			}
			result.push(chunk);
			return result;
		}
		async function erase(items) {
			const operation = ++revision;
			let done = 0;
			deleting = '正在删除';
			draw();
			try {
				if (loading) await loading;
				for (const targets of batches(items)) {
					if (operation !== revision) throw new Error('SIM 卡已经换了，已停止删除');
					deleting = '正在删除，' + done + ' / ' + items.length;
					draw();
					const reply = await C.call('smsDeleteBatch', targets);
					const gone = new Set(reply.deleted || []);
					rows = rows.filter(row => !gone.has(row.token));
					for (const token of gone) picked.delete(token);
					done += gone.size;
					if (reply.warning) throw new Error('删掉了 ' + done + ' 条。' + reply.warning);
				}
				Kit.toast('已删除 ' + done + ' 条');
			} catch (error) { Kit.toast(Kit.message(error), true); }
			finally {
				deleting = '';
				if (loading) await loading;
				if (mode === 'manage' && !deletable().length) back(); else draw();
				await refresh(true);
			}
		}

		/* ---------- sending ---------- */
		async function send() {
			const field = $('textarea', right), body = field.value, to = (mode === 'new' ? $('.cu-to', right).value : peer).replace(/[\s-]/g, '');
			if (!/^\+?\d{3,15}$/.test(to)) throw new Error('收件号码不对');
			if (!body.trim()) throw new Error('先写内容再发送');
			if (Array.from(body).length > LIMIT) throw new Error('短信最多 ' + LIMIT + ' 个字');
			if (['queued','sending'].includes(job.state)) throw new Error('上一条还在发送，等它发完');
			// The same request id is reused after an unclear failure, so a retry can never send twice.
			if (!pending || pending.to !== to || pending.body !== body)
				pending = {to, body, id:Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('')};
			const request = pending;
			const reply = await C.call('smsSend', to, body, request.id);
			pending = null;
			field.value = '';
			setJob({...reply.job, to, body});
			peer = mode === 'new' ? to : peer;
			mode = 'chat';
			open(true);
			C.soon(root, () => ['queued','sending'].includes(job.state), async () => setJob((await C.call('extrasStatus')).sms_job));
		}
		function setJob(next) {
			if (!next?.state) return;
			const same = next.id && next.id === job.id, finished = next.state === 'sent' && job.state !== 'sent' && same;
			job = same ? {...job, ...next} : next.to ? next : {...next, to:job.to && !job.id ? job.to : next.number};
			if (!archive) draw();
			if (finished) refresh(true);
		}

		/* ---------- reading ---------- */
		function paintSources() {
			const options = [['', C.slots[slot] || '当前 SIM'], ...archives.map(a => [a.mailbox, (C.slots[a.slot] || a.slot) + ' 的归档，' + a.count + ' 条'])];
			Kit.paint(source, Kit.options(options, archive));
			source.value = archive;
		}
		async function readArchives() {
			if (!canRead) return;
			archives = (await C.call('smsArchives', '')).archives || [];
			paintSources();
		}
		source.addEventListener('change', async () => {
			archive = source.value;
			const request = ++revision;
			rows = [];
			loaded = false;
			problem = '';
			peer = pending = null;
			mode = 'chat';
			open(false);
			if (!archive) return refresh(true);
			try {
				const reply = await C.call('smsArchives', archive);
				if (request !== revision) return;
				rows = reply.messages || [];
				loaded = true;
			} catch (error) { if (request === revision) problem = Kit.message(error); }
			draw();
		});
		async function refresh(force) {
			if (!canRead || archive || deleting) return;
			if (loading) { if (!force) return; await loading; }
			if (!force && Date.now() - lastRead < RELOAD) return;
			const request = revision;
			lastRead = Date.now();
			loading = (async () => {
				try {
					const reply = await C.call('smsList');
					if (request !== revision) return;
					if (mailbox && mailbox !== reply.mailbox) { picked.clear(); peer = pending = null; }
					mailbox = reply.mailbox || '';
					rows = reply.messages || [];
					loaded = true;
					problem = '';
					const known = new Set(rows.map(row => row.token));
					for (const token of picked) if (!known.has(token)) picked.delete(token);
				} catch (error) {
					if (request === revision && !loaded) problem = Kit.message(error) + '，会自动重试';
				}
			})();
			try { await loading; } finally { loading = null; }
			if (request === revision) draw();
		}

		if (!canRead) problem = '读收件箱要管理员账号';
		paintSources();
		draw();
		readArchives().catch(() => {});
		refresh(true);
		C.every(seconds, root, async () => {
			const next = await C.read('status');
			if (!next.error && next.active && next.active !== slot) {
				slot = next.active;
				if (!archive) {
					revision++;
					rows = [];
					loaded = false;
					mailbox = '';
					peer = pending = null;
					picked.clear();
					mode = 'chat';
					open(false);
				}
				paintSources();
				readArchives().catch(() => {});
				lastRead = 0;
			}
			await refresh();
			if (job.state && job.state !== 'sent') setJob((await C.read('extrasStatus')).sms_job);
		});
		return root;
	}
}, C.nobuttons));
