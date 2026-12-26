'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$;
const MIB = 1048576, GIB = 1073741824, DAY = 86400000;
const midnight = text => { const [y, m, d] = text.split('-').map(Number); return new Date(y, m - 1, d); };
const key = date => date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
const stat = (label, bytes) => { const [n, unit] = C.size(bytes); return html`<div><dt>${label}</dt><dd>${n}<small>${unit}</small></dd></div>`; };

return view.extend(Object.assign({
	load() { return Promise.all([C.read('extrasStatus'), C.pollInterval(), Kit.styles()]); },
	render([extra, seconds]) {
		const root = Kit.view(html`${Kit.head('流量')}${C.trafficTabs('cellular/traffic/usage')}<div data-top aria-live="polite"></div><section class="panel budget" data-budget></section>
			<section style="margin-top:36px" data-daily><div class="sec-title"><h2>最近 30 天</h2></div><div data-draw data-days></div>
			<div class="legend"><span><i class="sw" style="background:var(--cu-q5)"></i>下载</span><span><i class="sw" style="background:var(--cu-up)"></i>上传</span></div>
			<details class="more" style="margin-top:12px"><summary>逐日明细</summary><table class="daytable"><thead><tr><th>日期</th><th>下载</th><th>上传</th><th>合计</th></tr></thead><tbody data-table></tbody></table></details></section>
			<div class="two" data-more></div>`);
		let days = [];

		function show() {
			const usage = extra.usage || {}, plan = extra.traffic_plan || {}, problem = usage.error || extra.error;
			const known = !!usage.cycle_start && !problem;
			for (const part of ['budget','daily','more']) $('[data-' + part + ']', root).hidden = !known;
			if (!known) { Kit.paint($('[data-top]', root), html`<section class="say">${Kit.say(problem ? '暂时读不到流量' : '正在等第一次统计', problem || '每 15 秒统计一次，稍等一下。')}</section>`); return; }
			const count = pair => usage.mode === 'rx' ? pair.rx : usage.mode === 'tx' ? pair.tx : pair.rx + pair.tx;
			const used = usage.used ?? usage.rx + usage.tx, quota = (usage.quota_mib || 0) * MIB, today = usage.daily_used ?? count(usage.today || {rx:0, tx:0});
			const start = midnight(usage.cycle_start), end = midnight(usage.cycle_end), now = Date.now();
			const length = (end - start) / DAY, gone = Kit.clamp((now - start) / DAY, 1 / 24, length), left = usage.days_left ?? Math.ceil((end - now) / DAY);
			// A cycle that has barely begun says nothing about the rest of it.
			const pace = gone >= 1 ? used / gone * length : null;
			const mode = usage.mode === 'rx' ? '只算下载。' : usage.mode === 'tx' ? '只算上传。' : '';
			const title = !quota ? '本期用了 ' + C.bytes(used) : used >= quota ? '本期 ' + C.bytes(quota) + ' 已经用完' : pace == null ? '用了 ' + C.bytes(used) + '，这一期刚开始' :
				'用了 ' + C.bytes(used) + '，照这样到期末约 ' + C.bytes(pace) + (pace <= quota ? '，够用' : '，会超');
			Kit.paint($('[data-top]', root), C.held(extra) ? html`<section class="say">${(({title, note}) => Kit.say(title, note + '想现在就用，可以提高额度，或者关掉用完暂停。', C.raise))(C.holdText(extra))}</section>` :
				html`<section class="verdict"><div><h2>${Kit.clauses(title)}</h2><p>${plan.name ? plan.name + '，' : ''}还有 ${left} 天重新计。${mode}${quota ? '' : html`没有设额度，<a href="${C.url('cellular/traffic/plan')}">去设置</a>`}</p></div>
				<dl class="stats">${stat('今天', today)}${quota ? stat('还剩', Math.max(0, quota - used)) : ''}${gone >= 1 ? stat('每天平均', used / gone) : ''}</dl></section>`);
			Kit.paint($('[data-budget]', root), budget(used, quota, pace, gone / length, usage));
			$('[data-budget]', root).hidden = !quota;

			const totals = usage.recent_days || usage.daily || {};
			days = Array.from({length:30}, (_, i) => {
				const date = new Date(midnight(usage.date));
				date.setDate(date.getDate() - 29 + i);
				const id = key(date), pair = totals[id] || {rx:0, tx:0};
				return {id, date, rx:pair.rx, tx:pair.tx, sum:pair.rx + pair.tx, old:id < usage.cycle_start, first:id === usage.cycle_start};
			});
			$('[data-days]', root).redraw?.();
			Kit.paint($('[data-table]', root), days.slice().reverse().filter(d => totals[d.id]).map(d => html`<tr><td>${d.id === usage.date ? '今天' : C.day(d.id)}</td><td>${C.bytes(d.rx)}</td><td>${C.bytes(d.tx)}</td><td>${C.bytes(d.sum)}</td></tr>`));

			const cycles = Object.entries(usage.cycles || {}).sort(([a], [b]) => b.localeCompare(a)).map(([id, pair]) => [id, usage.cycle_used?.[id] ?? count(pair)]);
			// Records go back 95 days, so the oldest cycle is usually cut off.
			if (cycles.length > 2) cycles.pop();
			const top = Math.max(quota, used, ...cycles.map(([, n]) => n), 1), since = id => Number(id.slice(8)) === 1 ? Number(id.slice(5, 7)) + ' 月' : C.day(id) + '起';
			const bar = (name, value, of, current) => html`<li${current ? html` class="cur"` : ''}><span>${name}</span><span class="bar"><i style="width:${(100 * value / of).toFixed(1)}%"></i></span><output>${C.bytes(value)}</output></li>`;
			const slots = Object.entries(usage.by_slot || {}).map(([slot, pair]) => [C.slots[slot] || '没分清', pair.rx + pair.tx]), whole = Math.max(1, slots.reduce((n, [, v]) => n + v, 0));
			Kit.paint($('[data-more]', root), html`<section><div class="sec-title"><h2>每一期</h2></div><ul class="months">${bar('本期', used, top, true)}${cycles.map(([id, value]) => bar(since(id), value, top))}</ul></section>
				<section><div class="sec-title"><h2>哪张卡用的</h2><a href="${C.url('cellular/sim')}">SIM 卡</a></div><ul class="months">${slots.length ? slots.map(([name, value]) => bar(name, value, whole)) : html`<li class="muted">还没有记录</li>`}</ul></section>`);
		}
		// Colour is how far the quota went, the needle how far the cycle went.
		function budget(used, quota, pace, time, usage) {
			if (!quota) return '';
			const share = v => Kit.clamp(v / quota, 0, 1), at = (time * 100).toFixed(1), step = 1 / 24;
			const filled = share(used), planned = Math.max(filled, share(pace ?? 0));
			const cell = i => { const f = 100 * Kit.clamp((filled - i * step) / step, 0, 1), g = 100 * Kit.clamp((planned - i * step) / step, 0, 1); return html`<i style="background:linear-gradient(90deg, var(--cu-q5) ${f.toFixed(1)}%, var(--cu-q2) ${f.toFixed(1)}% ${g.toFixed(1)}%, var(--cu-q0) ${g.toFixed(1)}%)"></i>`; };
			const percent = v => Math.round(100 * v) + '%';
			return html`<div class="ruler" role="img" aria-label="${C.bytes(quota)} 用了 ${percent(used / quota)}，这一期过了 ${percent(time)}"><span class="flag" style="left:${at}%">今天</span><div class="cells">${Array.from({length:24}, (_, i) => cell(i))}<b style="left:${at}%"></b></div></div>
				<div class="ends"><span>${C.day(usage.cycle_start)}</span><span>${C.bytes(quota)}，${C.day(usage.cycle_end)}重新计</span></div>
				<div class="legend"><span><i class="sw" style="background:var(--cu-q5)"></i>用了 ${percent(used / quota)}</span>${pace > used && used < quota ? html`<span><i class="sw" style="background:var(--cu-q2)"></i>照这样到期末 ${percent(pace / quota)}</span>` : ''}<span><i class="sw" style="width:3px;height:14px;background:var(--cu-needle)"></i>日子过了 ${percent(time)}</span></div>`;
		}
		function draw(W) {
			if (!days.length) return '';
			const small = W < 640, H = small ? 172 : 200, base = H - 26, top = 26, cw = W / 30;
			const max = Math.max(...days.map(d => d.sum), 1) * 1.06, h = v => v / max * (base - top);
			// The reference line sits on the largest round number that fits.
			const unit = max >= GIB ? GIB : MIB, n = max / unit, pow = 10 ** Math.floor(Math.log10(n)), round = [5, 2, 1].find(k => k * pow <= n) * pow * unit;
			const marks = days.map((d, i) => [d, i]).filter(([d, i]) => i < 28 && (d.date.getDate() === 1 || d.date.getDate() % 5 === 0 && d.date.getDate() < 30));
			return Kit.svg(W, H, html`<line x1="0" x2="${W}" y1="${base - h(round)}" y2="${base - h(round)}" stroke="var(--cu-hairline)"/>
				${days.map((d, i) => {
					const x = i * cw + (small ? 1 : 3), w = cw - (small ? 2 : 6), up = d.tx ? Math.max(1.5, h(d.tx)) : 0, down = h(d.rx);
					return html`<rect x="${x.toFixed(1)}" y="${(base - down).toFixed(1)}" width="${w.toFixed(1)}" height="${down.toFixed(1)}" fill="${d.old ? 'var(--cu-q2)' : 'var(--cu-q5)'}"/><rect x="${x.toFixed(1)}" y="${(base - down - up - 1.5).toFixed(1)}" width="${w.toFixed(1)}" height="${up.toFixed(1)}" rx="1" fill="var(--cu-up)"${d.old ? html` opacity=".55"` : ''}/>
					${d.first && i ? html`<line x1="${i * cw}" x2="${i * cw}" y1="${top - 12}" y2="${base}" stroke="var(--cu-text-muted)" stroke-dasharray="3 4"/><text class="axis" x="${i * cw + (i > 22 ? -6 : 6)}" y="${top - 4}"${i > 22 ? html` text-anchor="end"` : ''}>本期开始</text>` : ''}`;
				})}<rect x="0" y="${base - h(round) - 19}" width="${8 + 6.6 * C.bytes(round).length}" height="18" rx="4" fill="var(--cu-bg)"/><text class="axis" x="4" y="${base - h(round) - 6}">${C.bytes(round)}</text>
				${marks.map(([d, i]) => html`<text class="axis" x="${((i + .5) * cw).toFixed(1)}" y="${H - 6}" text-anchor="middle">${d.date.getDate()}${small ? '' : ' 日'}</text>`)}
				<line x1="0" x2="${W}" y1="${base + .5}" y2="${base + .5}" stroke="var(--cu-hairline)"/><text class="axis" x="${W}" y="${H - 6}" text-anchor="end" style="fill:var(--cu-text);font-weight:600">今天</text>`, '最近 30 天每天的蜂窝流量，今天 ' + C.bytes(days[29].sum));
		}
		const plot = $('[data-days]', root);
		plot.addEventListener('pointermove', event => {
			const box = plot.getBoundingClientRect(), d = days[Kit.clamp(Math.floor((event.clientX - box.left) / box.width * 30), 0, 29)];
			if (d) Kit.tip(event, html`<b>${C.day(d.id)}，${C.bytes(d.sum)}</b>下载 ${C.bytes(d.rx)}，上传 ${C.bytes(d.tx)}`);
		});
		plot.addEventListener('pointerleave', () => Kit.tip());
		Kit.chart(plot, draw);
		show();
		C.every(seconds, root, async () => { extra = await C.call('extrasStatus'); show(); });
		return root;
	}
}, C.nobuttons));
