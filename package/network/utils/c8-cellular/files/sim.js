'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$;
const WAIT = 180;                  // cellular.py gives a new card this long to get an address
const chip = html`<svg class="chip-art" viewBox="0 0 46 36" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="1" y="1" width="44" height="34" rx="7"/><path d="M1 12.500h14v11H1M45 12.500H31v11h14M15 12.500c0-5 3-7 3-11.500M31 12.500c0-5-3-7-3-11.500M15 23.500c0 5 3 7 3 11.500M31 23.500c0 5-3 7-3 11.500"/></svg>`;
const pdps = {ipv4v6:'IPv4 / IPv6', ip:'只用 IPv4', ipv6:'只用 IPv6'};
const auths = [['inherit','跟随接口设置'],['none','不认证'],['pap','PAP'],['chap','CHAP'],['both','PAP / CHAP']];

return view.extend(Object.assign({
	load() {
		return Promise.all([C.read('settings'), C.status(), C.read('extrasStatus'), C.pollInterval(), Kit.styles()]);
	},
	render([settings, status, extra, seconds]) {
		let waiting = null;                      // {slot, from, started} while a card change is being verified
		const ids = () => Object.keys(C.slots).slice(0, (settings.internal_count ?? 0) + 1);
		const active = () => status.active || settings.slot;
		const present = slot => status.slot_states?.[slot]?.sim;

		function headline() {
			const cur = active(), other = ids().find(slot => slot !== cur && present(slot) === 'READY');
			if (settings.error || status.error && !status.observed) return Kit.say('暂时读不到 SIM 卡状态', settings.error || status.error);
			if (waiting) return Kit.say('正在换到' + C.slots[waiting.slot], (status.active === waiting.slot && status.sim === 'SIM PIN' ? '这张卡要先输 PIN。' : '') + '等它拿到 IP 地址才算成功。拿不到就自动换回' + C.slots[waiting.from] + '，原来的设置不变。');
			if (C.held(extra)) {
				const {title, note} = C.holdText(extra);
				return Kit.say(title, note + '暂停期间不能换卡，也不能改正在用的卡。', C.raise);
			}
			const state = C.modemState(status);
			if (state) return Kit.say(state === 'off' ? '模组已关闭，SIM 卡没有在用' : state === 'scan' ? '模组正在扫描小区，扫完再看卡的状态' : '模组没有响应，读不到卡的状态', '',
				html`<a class="btn" href="${C.url('cellular/advanced/modem')}">去看模组</a>`);
			const redial = html`<button type="button" class="btn" data-w data-do="redial">重新拨号</button>`;
			if (status.sim === 'SIM PIN') return Kit.say(C.slots[cur] + ' 要输 PIN 才能用', '解锁后会自动拨号。');
			if (status.sim === 'SIM PUK') return Kit.say(C.slots[cur] + ' 被锁住了，要用 PUK 解开', 'PIN 输错次数太多。向运营商要 PUK 码，把卡放进手机里解锁。');
			if (status.sim === 'NOT INSERTED') return Kit.say(C.slots[cur] + ' 没有插卡', other ? '可以改用' + C.slots[other] + '。' : '插好卡后等一会儿就会识别。', redial);
			const name = [C.operator(status.operator), C.rat(C.servingSignal(status).technology)].filter(Boolean).join(' ');
			const first = settings.slot === cur ? '开机时也先用这张。' : '开机时先用' + C.slots[settings.slot] + '。';
			if (!status.up) return Kit.say(status.pending ? '正在用' + C.slots[cur] + ' 拨号' : C.slots[cur] + ' 没有连上网', [name, first].filter(Boolean).join('，'), redial);
			return Kit.say('正在用' + C.slots[cur] + (settings.slot !== cur ? '，是自动换过来的' : other ? '，' + C.slots[other] + ' ' + lately(other) : ''),
				[name, '已连接 ' + (C.duration(status.uptime) || '')].filter(Boolean).join('，') + '。' + first, redial);
		}
		function lately(slot) {
			const seen = status.slot_states[slot].observed, age = Date.now() / 1000 - seen;
			return (age < 3600 ? '刚才' : C.when(seen, true).replace(/^\d\d:\d\d$/, '今天')) + '还能用';
		}
		function card(slot) {
			const on = slot === active(), sim = on ? status.sim : present(slot), profile = settings.profiles?.[slot] || {};
			const locked = !!waiting, held = !!C.held(extra), pin = on && sim === 'SIM PIN';
			const empty = sim === 'NOT INSERTED';
			if (empty && !on) return html`<article class="simc empty">${chip}<h3>${C.slots[slot]}</h3><p>未插卡</p></article>`;
			const usage = extra.usage?.by_slot?.[slot], seen = status.slot_states?.[slot]?.observed;
			const word = on ? [C.operator(status.operator), C.simStates[sim] || sim].filter(Boolean).join('，') :
				sim ? (C.simStates[sim] || sim) + '，' + C.when(seen) + ' 用过' : '还没用过';
			const live = on && !waiting && !pin && !empty;
			return html`<article class="simc${live ? ' on' : ''}">${on && !waiting ? html`<span class="tag live-tag">${live && status.up ? '正在用' : '当前卡槽'}</span>` : ''}${chip}<h3>${C.slots[slot]}</h3><p>${word}</p>
				${pin ? html`<form class="pin-form" data-pin><label for="c8-pin">输入这张卡的 PIN</label><div><input id="c8-pin" data-w type="password" inputmode="numeric" maxlength="8" autocomplete="off"><button type="submit" class="btn primary" data-w>解锁</button></div><small>输错会消耗剩余次数，次数用完要找运营商要 PUK</small></form>` :
				html`<dl><div><dt>APN</dt><dd>${profile.apn || '自动'}</dd></div><div><dt>地址</dt><dd>${pdps[profile.pdp] || pdps.ipv4v6}</dd></div>
				<div><dt>本期流量</dt><dd>${usage ? C.bytes(usage.rx + usage.tx) : '0'}</dd></div></dl>
				<div class="acts">${on ? '' : html`<button type="button" class="btn" data-w data-do="use" data-slot="${slot}" data-keep="use-${slot}"${locked || held ? html` disabled` : ''}>改用这张卡</button>`}
				${on && settings.slot !== slot && !settings.error ? html`<button type="button" class="btn" data-w data-do="prefer" data-keep="prefer"${locked || held ? html` disabled` : ''}>开机先用这张</button>` : ''}
				<button type="button" class="btn${on ? '' : ' quiet'}" data-w data-do="dial" data-slot="${slot}" data-keep="dial-${slot}"${locked || held && on ? html` disabled` : ''}>拨号设置</button></div>`}</article>`;
		}

		const root = Kit.view(html`${Kit.head('SIM 卡')}<section class="say" data-say aria-live="polite"></section><div data-wait></div>
			<div class="simcs" data-cards></div>
			<ul class="rows">${Kit.row('掉线时自动换卡', '连续 3 次检查都连不上，就按卡槽顺序试下一张，拿不到地址再换回来', Kit.toggle('掉线时自动换卡', settings.auto_switch, html`data-auto`))}
			${Kit.row('内置卡数量', '按机器里实际焊接或安装的数量选', html`<select class="sel" data-w data-count aria-label="内置卡数量">${Kit.options([[0,'没有'],[1,'1 张'],[2,'2 张']], settings.internal_count ?? 0)}</select>`)}
			${Kit.row('卡号信息', 'IMEI、IMSI、ICCID，办业务或排查问题时用', html`<button type="button" class="btn" data-w data-do="ids">查看</button>`)}</ul>`, {redial, use, dial, prefer, ids:showIds});
		const auto = $('[data-auto]', root), count = $('[data-count]', root);

		function show() {
			Kit.paint($('[data-say]', root), headline());
			const typing = $('#c8-pin', root)?.value;
			if (Kit.paint($('[data-cards]', root), ids().map(card)) && typing && $('#c8-pin', root)) $('#c8-pin', root).value = typing;
			const spent = waiting && Math.min(WAIT, Math.round((Date.now() - waiting.started) / 1000));
			Kit.paint($('[data-wait]', root), waiting ? html`<section class="panel waitbar">${Kit.cells(spent, 0, WAIT)}<p><span>已用 ${spent} 秒</span><span>最多 3 分钟</span></p></section>` : '');
			auto.disabled = count.disabled = !Kit.writable() || !!waiting || !!settings.error;
		}
		async function refresh() {
			const [nextStatus, nextSettings, nextExtra] = await Promise.all([C.status(), C.read('settings'), C.read('extrasStatus')]);
			status = nextStatus.error ? {...status, stale:true} : nextStatus;
			if (!nextSettings.error) settings = nextSettings;
			if (!nextExtra.error) extra = nextExtra;
			if (waiting) {
				// The new card is only stored once it got an address, so the saved slot tells how the change ended.
				if (settings.slot === waiting.slot && status.active === waiting.slot && status.up) finish('已换到' + C.slots[waiting.slot]);
				else {
					if (status.active === waiting.slot) waiting.seen = true;
					const back = waiting.seen && waiting.from !== waiting.slot && status.active === waiting.from, late = Date.now() - waiting.started > (WAIT + 20) * 1000;
					if (back || late) finish(C.slots[waiting.slot] + ' 没有连上，' + (status.active === waiting.from ? '已换回' + C.slots[waiting.from] : '也没能换回' + C.slots[waiting.from] + '。去看看模组，或者重新拨号'), true);
				}
			}
			show();
		}
		function finish(text, bad) {
			waiting = null;
			Kit.toast(text, bad);
		}
		function begin(slot) {
			waiting = {slot, from:active(), started:Date.now()};
			show();
			const node = root;
			const timer = window.setInterval(() => { if (waiting && node.isConnected) show(); else window.clearInterval(timer); }, 1000);
		}
		function profileOf(slot) {
			const profile = settings.profiles?.[slot] || {};
			return [profile.apn || '', profile.pdp || 'ipv4v6'];
		}
		function use(button) {
			const slot = button.dataset.slot;
			Kit.ask('改用' + C.slots[slot] + '？', ['会断网，通常几十秒。新卡 3 分钟内拿不到地址，就换回' + C.slots[active()] + '。', '换成功后，开机也先用这张。'], '改用', false, async () => {
				settings = await current();
				const reply = await C.call('save', slot, ...profileOf(slot), settings.internal_count, settings.auto_switch, -1, -1);
				if (reply.pending) begin(slot); else { Kit.toast('已保存'); await refresh(); }
			});
		}
		// The card may have changed since the last poll, and saving for the wrong one would drop the link.
		async function current() {
			const [fresh, now] = await Promise.all([C.call('settings'), C.call('status')]);
			status = now;
			return fresh;
		}
		async function policy() {
			const fresh = await current();
			const wanted = Number(count.value), keep = Object.keys(C.slots).indexOf(active()) <= wanted;
			if (!keep) throw new Error('正在用的' + C.slots[active()] + '不在这个数量里，先换到别的卡');
			settings = fresh;
			// The backend always stores a preferred card too. After a failover that is not the card in use, and
			// naming the old one would drop the link to try it again.
			const slot = active(), store = async () => {
				const switching = auto.checked, reply = await C.call('save', slot, ...profileOf(slot), wanted, switching, -1, -1);
				if (reply.pending) return begin(slot);
				settings = {...fresh, slot, internal_count:wanted, auto_switch:switching};
				show();
				Kit.toast('已保存');
			};
			if (slot === fresh.slot) return store();
			if (!await Kit.ask('开机也先用' + C.slots[slot] + '？', '现在用的是自动换过来的' + C.slots[slot] + '。保存这项设置时，开机先用的卡会一起改成它。', '保存', false, store)) reset();
		}
		function reset() {
			auto.checked = !!settings.auto_switch;
			count.value = settings.internal_count ?? 0;
		}
		async function prefer() {
			const fresh = await current(), slot = active();
			settings = fresh;
			const reply = await C.call('save', slot, ...profileOf(slot), fresh.internal_count, fresh.auto_switch, -1, -1);
			if (reply.pending) return begin(slot);
			Kit.toast('开机会先用' + C.slots[slot]);
			await refresh();
		}
		for (const node of [auto, count]) node.addEventListener('change', async () => {
			auto.disabled = count.disabled = true;
			try { await policy(); }
			catch (error) {
				Kit.toast(Kit.message(error), true);
				reset();
			}
			auto.disabled = count.disabled = !Kit.writable();
		});
		function dial(button) {
			if (settings.error) { Kit.toast(C.unread, true); return; }
			const slot = button.dataset.slot, profile = settings.profiles?.[slot] || {}, on = slot === active();
			Kit.sheet({title:C.slots[slot] + ' 的拨号设置', body:html`${Kit.field('APN', html`<input data-w data-apn maxlength="100" autocapitalize="off" spellcheck="false" placeholder="自动" value="${profile.apn || ''}">`, '一般留空就行，物联网卡或专网卡按运营商给的填')}
				<div class="field"><span>地址类型</span><div>${Kit.seg('地址类型', Object.entries(pdps), profile.pdp || 'ipv4v6', html`data-pdp`)}</div></div>
				${Kit.field('认证', html`<select data-w data-auth>${Kit.options(auths, profile.auth || 'inherit')}</select>`)}
				<div class="pair" data-cred hidden>${Kit.field('用户名', html`<input data-w data-user autocomplete="off" maxlength="128" placeholder="留空则保留">`)}${Kit.field('密码', html`<input data-w data-pass type="password" autocomplete="new-password" maxlength="128" placeholder="留空则保留">`)}</div>
				${on ? html`<p>这张卡正在用，改了会重新拨号。连不上就恢复原来的设置。</p>` : ''}`,
			mount(node) {
				const auth = $('[data-auth]', node), sync = () => { $('[data-cred]', node).hidden = ['inherit','none'].includes(auth.value); };
				auth.onchange = sync;
				sync();
			},
			async onOk(node) {
				const apn = $('[data-apn]', node).value.trim(), auth = $('[data-auth]', node).value, secret = !['inherit','none'].includes(auth);
				if (!/^[A-Za-z0-9._-]{0,100}$/.test(apn)) throw new Error('APN 只能用字母、数字、点、下划线和连字符');
				const reply = await C.call('saveProfile', slot, apn, Kit.chosen($('[data-pdp]', node)), auth, secret ? $('[data-user]', node).value : '', secret ? $('[data-pass]', node).value : '');
				Kit.toast(reply.pending ? '正在用新设置拨号，连不上会恢复原来的' : '已保存');
				window.setTimeout(refresh, 500);
			}});
		}
		function redial() {
			Kit.ask('重新拨号？', '会断网几十秒。如果你正通过蜂窝远程打开这个页面，也会一起断开。', '重新拨号', false, () => C.redial(root, refresh));
		}
		async function showIds() {
			const info = await C.call('modemIdentity');
			Kit.sheet({title:'卡号信息', ok:'好了', cancel:'', readonly:true, body:html`${Kit.facts([['IMEI', info.imei],['IMSI', info.imsi],['ICCID', info.iccid]])}<p>只在打开时从模组读取，不会保存。截图发给别人前先遮一下。</p>`});
		}
		root.addEventListener('submit', event => {
			if (!event.target.matches('[data-pin]')) return;
			event.preventDefault();
			const input = $('#c8-pin', root), pin = input.value;
			Kit.run($('[type="submit"]', event.target), async () => {
				if (!/^\d{4,8}$/.test(pin)) throw new Error('PIN 是 4 到 8 位数字');
				input.value = '';
				await C.call('pin', pin);
				Kit.toast('PIN 已提交，正在拨号');
				await refresh();
			});
		});
		show();
		C.every(seconds, root, refresh);
		return root;
	}
}, C.nobuttons));
