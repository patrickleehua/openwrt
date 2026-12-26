'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$;
const names = {wan:'有线', cellular:'蜂窝'};

return view.extend(Object.assign({
	load() {
		return Promise.all([C.read('extrasStatus'), C.read('ttlStatus'), C.read('nat6Status'), C.read('dashboardSystem'), C.pollInterval(), Kit.styles()]);
	},
	render([extra, ttl, nat, system, seconds]) {
		const cfg = extra.settings || {};
		const root = Kit.view(html`${Kit.head('高级设置')}${C.advancedTabs('cellular/advanced/exit')}<section class="say" data-say aria-live="polite"></section>
			<section class="panel exit"><div data-draw></div></section>
			<section class="set" style="margin-top:20px;border:0"><div><h2>有线断了走蜂窝</h2><p>只管 IPv4。连续 3 次探测不通就切换，恢复后切回。</p></div><div class="fields">
				${Kit.check('自动切换', cfg.failover, html`data-f="fail"`)}${Kit.field('用哪个地址探测', html`<input data-w data-f="probe" inputmode="decimal" value="${cfg.probe || '1.1.1.1'}" style="width:200px">`)}</div></section>
			<section class="set"><div><h2>改写 TTL</h2><p>局域网设备从蜂窝出去时，统一成同一个值。填 0 跳过那一项。</p></div><div class="fields">
				${Kit.check('启用', ttl.enabled, html`data-f="ttl"`)}
				${Kit.field('IPv4 TTL', html`<input data-w data-f="v4" inputmode="numeric" value="${ttl.ttl || (ttl.enabled ? 0 : 64)}" style="width:110px">`)}${Kit.field('IPv6 跳数', html`<input data-w data-f="v6" inputmode="numeric" value="${ttl.hop_limit || (ttl.enabled ? 0 : 64)}" style="width:110px">`)}
				<div class="field"><span>一起设成</span>${Kit.picks('一起设成', ['64','65','128'].map(n => [n, n]), null, html`data-both`)}</div></div></section>
			<section class="set"><div><h2>IPv6 地址转换</h2><p>也叫 NAT66。有设备用着旧的或内网的 IPv6 地址、上不了 IPv6 网时再开。运营商当前前缀的地址不受影响。</p></div><div class="fields">
				${Kit.check('启用', nat.enabled, html`data-f="nat"`)}<div class="field full"><small data-nat></small></div></div></section>${Kit.savebar}`, {save, undo});
		const f = name => $('[data-f="' + name + '"]', root), both = $('[data-both]', root), drawing = $('[data-draw]', root);
		const read = () => ({fail:[f('fail').checked, f('probe').value.trim()], ttl:[f('ttl').checked, f('v4').value.trim(), f('v6').value.trim()], nat:f('nat').checked});
		const form = Kit.track(root, read);
		let clean = read();
		// A part that could not be read shows defaults; those must not be stored over the real values.
		const loaded = {fail:!!extra.settings, ttl:!ttl.error, nat:!nat.error}, titles = {fail:'自动切换', ttl:'TTL', nat:'IPv6 转换'};
		function arrive() {
			const untouched = !form.changed();
			if (!loaded.fail && extra.settings) { loaded.fail = true; f('fail').checked = !!extra.settings.failover; f('probe').value = extra.settings.probe || '1.1.1.1'; clean.fail = read().fail; }
			if (!loaded.ttl && !ttl.error) { loaded.ttl = true; f('ttl').checked = !!ttl.enabled; f('v4').value = ttl.ttl || (ttl.enabled ? 0 : 64); f('v6').value = ttl.hop_limit || (ttl.enabled ? 0 : 64); clean.ttl = read().ttl; }
			if (!loaded.nat && !nat.error) { loaded.nat = true; f('nat').checked = !!nat.enabled; clean.nat = read().nat; }
			if (untouched) form.reset();
		}

		const links = () => extra.wan?.health || {};
		// Anything that is not the modem is drawn as the wired side.
		const wired = () => Object.entries(links()).find(([name]) => name !== 'cellular')?.[1];
		function show() {
			const wan = extra.wan || {}, active = wan.active, up = wired()?.up, mobile = links().cellular?.up;
			const blocked = ttl.enabled && !ttl.active && /分载/.test(ttl.reason || '');
			const title = blocked ? 'TTL 改写没有生效' : active ? '现在走' + (names[active] || active) + '上网' + (active === 'cellular' ? up ? '，有线也接着' : '，有线没有接上' : mobile ? '，蜂窝随时能顶上' : '，蜂窝没有连上') :
				extra.error || wan.error ? '暂时读不到出口状态' : '现在没有可用的出口';
			const note = blocked ? '防火墙开着流量分载，数据会绕过这条规则。关掉分载后会自动生效。' : extra.error || wan.error ? extra.error || wan.error :
				ttl.enabled && !ttl.active && ttl.reason && ttl.reason !== '已关闭' ? 'TTL 改写还没生效：' + ttl.reason :
				(extra.settings || {}).failover ? '有线和蜂窝谁优先，由网络设置里的跃点数决定。断了会自动切到另一边。' : '自动切换没开，出口断了不会换到另一边。';
			Kit.paint($('[data-say]', root), Kit.say(title, note, blocked ? html`<a class="btn" href="${C.url('network/firewall')}">去防火墙设置</a>` : ''));
			$('[data-nat]', root).textContent = nat.error ? '读不到状态：' + nat.error : nat.active ? '已生效' + (nat.device ? '，在 ' + nat.device + ' 上' : '') : nat.enabled ? '已打开，' + (nat.reason || '等待生效') : '';
			Kit.choose(both, f('v4').value.trim() === f('v6').value.trim() ? f('v4').value.trim() : '');
			drawing.redraw?.();
		}
		// One picture for "where does my traffic leave, and what is changed on the way".
		function draw(W) {
			const small = W < 640, H = small ? 236 : 208, nw = small ? 96 : 168, nh = 56, wan = extra.wan || {};
			const now = read(), active = wan.active, cable = wired();
			const cx = small ? 0 : W * .38 - nw / 2, high = 26, low = H - nh - 22, mid = (high + low) / 2, ex = W - nw - (small ? 0 : 4);
			const people = (system.leases || []).length ? system.leases.length + ' 台设备' : '';
			const node = (x, y, title, note, live) => html`<rect class="ex-node${live ? ' live' : ''}" x="${x}" y="${y}" width="${nw}" height="${nh}" rx="13"/><text class="ex-t${live ? ' ex-on' : ''}" x="${x + nw / 2}" y="${note ? y + 25 : y + 33}">${title}</text><text class="ex-s${live ? ' ex-on' : ''}" x="${x + nw / 2}" y="${y + 43}">${note}</text>`;
			const from = cx + nw, bend = from + (small ? 22 : 60), c = mid + nh / 2;
			const arm = y => { const e = y + nh / 2, s = e > c ? 12 : -12; return 'M' + from + ' ' + c + 'H' + (bend - 12) + 'Q' + bend + ' ' + c + ' ' + bend + ' ' + (c + s) + 'V' + (e - s) + 'Q' + bend + ' ' + e + ' ' + (bend + 12) + ' ' + e + 'H' + (ex - 6); };
			const wiredLive = !!active && active !== 'cellular', mobileLive = active === 'cellular', line = live => live ? 'route' : 'ex-idle';
			const arrow = y => html`<path class="route" d="M${ex - 14} ${y + nh / 2 - 6}l7 6-7 6"/>`;
			const v4 = Number(now.ttl[1]) || 0, v6 = Number(now.ttl[2]) || 0, bad = now.ttl[0] && ttl.enabled && !ttl.active && clean.ttl[0];
			const word = !now.ttl[0] || !v4 && !v6 ? '' : bad ? 'TTL 没生效' : v4 && v6 && v4 !== v6 ? 'TTL ' + v4 + '，IPv6 ' + v6 : v4 ? 'TTL ' + v4 : 'IPv6 跳数 ' + v6;
			const tags = [[word, bad], [now.nat ? 'IPv6 转换' : '']].filter(([t]) => t), wide = t => 22 + [...t].reduce((n, ch) => n + (ch > '\xff' ? 12.5 : 7.4), 0);
			const e = low + nh / 2, centre = (bend + ex) / 2, sum = tags.reduce((n, [t]) => n + wide(t) + 12, -12);
			let x = centre - sum / 2;
			const drawn = tags.map(([t, wrong], i) => {
				const w = wide(t), b = wrong ? ' bad' : '';
				if (small) { const y = e - 34 - i * 30 + (tags.length > 1 ? 4 : 6); return html`<rect class="ex-tag${b}" x="${centre - w / 2}" y="${y}" width="${w}" height="25" rx="7"/><text class="ex-tag-t${b}" x="${centre}" y="${y + 17}">${t}</text>`; }
				const out = html`<rect x="${x - 5}" y="${e - 15}" width="${w + 10}" height="30" fill="var(--cu-surface)"/><rect class="ex-tag${b}" x="${x}" y="${e - 14}" width="${w}" height="28" rx="8"/><text class="ex-tag-t${b}" x="${x + w / 2}" y="${e + 4.5}">${t}</text>`;
				x += w + 12;
				return out;
			});
			return Kit.svg(W, H, html`${small ? '' : html`<path class="route" d="M${nw + 4} ${c}H${cx}"/>${node(4, mid, '局域网', people)}`}
				<path class="${line(wiredLive)}" d="${arm(high)}"/><path class="${line(mobileLive)}" d="${arm(low)}"/>${wiredLive ? arrow(high) : ''}${mobileLive ? arrow(low) : ''}
				${node(cx, mid, 'C8', small ? people : [].concat(system.lan || []).join(' ').split(' ')[0])}${node(ex, high, '有线', wiredLive ? '正在用' : cable?.up ? cable.healthy === false ? '连着但不通' : '备用' : '没有接上', wiredLive)}${node(ex, low, '蜂窝', mobileLive ? '正在用' : links().cellular?.up ? links().cellular.healthy === false ? '连着但不通' : '备用' : '没有连上', mobileLive)}${drawn}`,
				(active ? '数据从局域网经过 C8，走' + (names[active] || active) + '出去' : '现在没有可用的出口') + (tags.length ? '，蜂窝这边有 ' + tags.map(([t]) => t).join('、') : ''));
		}
		both.addEventListener('choose', event => { f('v4').value = f('v6').value = event.detail.value; f('ttl').checked = true; show(); });
		for (const type of ['input', 'change']) root.addEventListener(type, show);

		function undo() {
			[f('fail').checked, f('probe').value] = clean.fail;
			[f('ttl').checked, f('v4').value, f('v6').value] = clean.ttl;
			f('nat').checked = clean.nat;
			form.show();
			show();
		}
		async function save() {
			const next = read(), differs = part => JSON.stringify(next[part]) !== JSON.stringify(clean[part]);
			for (const part of Object.keys(loaded)) if (differs(part) && !loaded[part]) throw new Error(titles[part] + '：' + C.unread);
			if (differs('fail') && !/^(\d{1,3}\.){3}\d{1,3}$/.test(next.fail[1])) throw new Error('探测地址要填 IPv4 地址，例如 1.1.1.1');
			let v4, v6;
			if (differs('ttl')) {
				v4 = Kit.number(f('v4'), 'IPv4 TTL', 0, 255);
				v6 = Kit.number(f('v6'), 'IPv6 跳数', 0, 255);
				if (next.ttl[0] && !v4 && !v6) throw new Error('启用时两个值至少填一个');
			}
			// Three independent services: store what changed one by one, so an error leaves the rest saved.
			try {
				if (differs('fail')) { extra.settings = await C.call('saveFailover', ...next.fail); clean.fail = next.fail; }
				if (differs('ttl')) { ttl = await C.call('setTtl', next.ttl[0], v4, v6); clean.ttl = next.ttl; }
				if (differs('nat')) { nat = await C.call('setNat6', next.nat); clean.nat = next.nat; }
				form.reset();
				Kit.toast('已保存');
			} finally { show(); }
		}
		Kit.chart(drawing, draw);
		show();
		C.every(seconds, root, async () => {
			const [a, b, c, d] = await Promise.all([C.read('extrasStatus'), C.read('ttlStatus'), C.read('nat6Status'), C.read('dashboardSystem')]);
			if (!a.error) extra = a;
			if (!b.error) ttl = b;
			nat = c;
			arrive();
			if (!d.error) system = d;
			show();
		});
		return root;
	}
}, C.nobuttons));
